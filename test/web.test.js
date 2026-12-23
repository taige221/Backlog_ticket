import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile, readdir, symlink, truncate } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createWebApp, trustedRequest } from '../src/web-server.js';
import { saveJson, exampleConfig } from '../src/config.js';
import MarkdownIt from 'markdown-it/browser';
import { createBodyRenderer } from '../web/render-body.js';

test('票面渲染标题、编号、表格和只读检查项，代码示例与附件名保持字面内容', () => {
  const render = createBodyRenderer(MarkdownIt), files = [{ name: 'a&b.png' }];
  const source = '## 現状\n\n1. 第一步\n2. 第二步\n\n|字段|值|\n|---|---|\n|状态|`DRAFT`|\n\n- [x] QA\n\n![图][a&b.png]\n\n`![图][a&b.png]`\n\n<em>文字</em>';
  const html = render(source, 'markdown', files);
  for (const token of ['<h2>現状</h2>', '<ol>', '<li>第二步</li>', '<table>', '<code>DRAFT</code>', 'type="checkbox" disabled checked', '&lt;em&gt;']) assert(html.includes(token), token);
  assert.equal(html.match(/data-file-index=/g).length, 1);
  assert(html.includes('<code>![图][a&amp;b.png]</code>'));
  const wiki = '* 現状\n+ 一\n+ 二\n\n#image(a&b.png)\n\n{code}\n* 見出し\n#image(a&b.png)\n{/code}';
  const rendered = render(wiki, 'backlog', files);
  assert.match(rendered, /<h1>現状<\/h1>[\s\S]*<ol>[\s\S]*<li>二<\/li>/);
  assert.equal(rendered.match(/data-file-index=/g).length, 1);
  assert(rendered.includes('<code>* 見出し\n#image(a&amp;b.png)'));
  assert(!render(wiki, 'backlog', files, [{ name: 'a&b.png' }]).includes('data-file-index'));
  assert(!render('![远程图片](https://example.test/photo.png)', 'markdown').includes('<img'));
});

test('Backlog 仅解析支持的记法，不吞掉关联票、字段或字面量', () => {
  const render = createBodyRenderer(MarkdownIt);
  const ref = '[関連チケット]: https://example.test/view/DEMO-42';
  const wiki = [ref, '* 現状', '__VIEWSTATE__ と __EVENTTARGET__', '1. 番号', '## literal',
    '+ 開く', '+ 保存', '- [x] QA', '|項目|値|h', '|__ID__|<em>名前</em>|', '{code:js}', '#image(a.png)', '{/code}'].join('\n');
  for (const source of [ref, wiki]) {
    const html = render(source, 'backlog');
    assert(html.includes('[関連チケット]: '));
    assert(html.includes('https://example.test/view/DEMO-42'));
  }
  const html = render(wiki, 'backlog', [{name: 'a.png'}]);
  for (const part of ['<h1>現状</h1>', '__VIEWSTATE__ と __EVENTTARGET__', '1. 番号', '## literal',
    '<ol>', 'type="checkbox" disabled checked', '<table>', '__ID__', '&lt;em&gt;名前&lt;/em&gt;', '<code>#image(a.png)']) assert(html.includes(part), part);
  assert.doesNotMatch(html, /data-file-index|<strong>|<em>/);
  assert.match(render('__ID__', 'markdown'), /<strong>ID<\/strong>/);
});

test('本地截图保留转义后的说明及文件名，原始引用和连续编号可核对', () => {
  const render = createBodyRenderer(MarkdownIt);
  const raw = '1. 打开\n2. 选择\n\n![操作前 <QA> & "说明"][a.png]\n\n3. 导出';
  const html = render(raw, 'markdown', [{ name: 'a.png' }]);
  assert.match(html, /data-file-index="0"/);
  assert.match(html, /操作前 &lt;QA&gt; &amp; &quot;说明&quot;/);
  assert.match(html, /a\.png/);
  assert.match(html, /<ol start="3">/);
  assert.doesNotMatch(html, /<QA>/);
});

const json = data => ({ ok: true, status: 200, json: async () => data });
const backendTicket = {
  issueKey: 'DEMO-84', summary: '按申请子类型筛选候选手续',
  description: '候选请求缺少所选子类型。后端 MR 已提交，先按类型筛选再按员工去重。前端需要配合上线。\n![image][source.png]\n#image(other.png)\n`#image(example.png)`',
  status: { name: '处理中' }, updated: '2026-11-17T05:36:11Z',
  createdUser: { name: 'PRIVATE_USER' },
};
async function fixture(t, { issueTypes, issueSource, modelDescription, ...overrides } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ticket-web-test-')), filename = path.join(root, 'config.json');
  const c = { ...exampleConfig, model: { ...exampleConfig.model, name: 'test-model' }, backlog: { origin: 'https://fixture.backlog.com', project: 'DEMO' } };
  await saveJson(filename, c);
  const seen = [];
  const app = await createWebApp({ filename, env: { OPENAI_API_KEY: 'MODEL_PRIVATE', BACKLOG_API_KEY: 'BACKLOG_PRIVATE' }, folder: async () => root,
    fetchImpl: async (url, options) => {
      const route = new URL(url).pathname; seen.push({ route, ...options });
      if (route.endsWith('/models')) return json({ data: [{ id: 'test-model' }, { id: 'other-model' }] });
      if (route.endsWith('/issueTypes')) return json(issueTypes ?? [{ id: 18, name: 'Task', templateDescription: '## 現状\n\n## 期待' }, { id: 19, name: 'Bug', templateDescription: '## 現状\n\n## 期待' }]);
      if (route.endsWith('/projects')) return json([{ projectKey: 'DEMO', name: '测试项目' }, { projectKey: 'OTHER', name: '另一项目' }]);
      if (route.endsWith('/priorities')) return json([{ id: 8, name: 'Normal' }]);
      if (route.endsWith('/categories')) return json([{ id: 31, name: 'frontend' }, { id: 42, name: 'backend' }]);
      if (route.endsWith('/users')) return json([{ id: 63, name: 'QA', mailAddress: 'private@example.test' }, { id: 64, name: 'Dev' }]);
      if (route.endsWith('/attachment')) {
        seen.at(-1).bytes = Buffer.from(await options.body.get('file').arrayBuffer());
        return json({ id: 9 });
      }
      const foundIssue = { id: 51, projectId: 3, issueKey: 'DEMO-51', summary: '手机布局问题', description: '官网已创建的内容', updated: '2026-11-07T00:00:00Z' };
      if (route.endsWith('/issues') && options.method === 'GET') return json([foundIssue]);
      if (issueSource && route.includes('/issues/DEMO-77')) return issueSource(route);
      if (route.endsWith('/issues/DEMO-51')) return json(foundIssue);
      if (route.endsWith('/issues/DEMO-84')) return json(backendTicket);
      if (route.includes('/issues/')) return { ok: false, status: 404 };
      if (route.endsWith('/issues')) return json({ id: 51, issueKey: 'DEMO-51' });
      if (route.endsWith('/responses')) {
        const body = JSON.parse(options.body), request = JSON.parse(body.input[0].content[0].text);
        return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: request.previousDraft ? '修改后标题' : request.report, description: modelDescription ?? '## 現状\n\n用户报告待确认\n\n## 期待\n\n显示正常', unknowns: ['待研发确认'] }) }] }] });
      }
      return json({ id: 3, projectKey: route.split('/').at(-1), name: '测试项目', textFormattingRule: 'markdown' });
    }, ...overrides });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { ...app, root, filename, seen, get: route => app.dispatch('GET', `/api/${route}`), post: (route, body = {}) => app.dispatch('POST', `/api/${route}`, body) };
}

test('旧稿格式不明时只在打开当前项目草稿时核对，离线及其他项目保留原文', async t => {
  let calls = 0, offline = false;
  const app = await fixture(t, { fetchImpl: async url => {
    calls++;
    assert.equal(new URL(url).pathname, '/api/v2/projects/DEMO');
    if (offline) throw new Error('offline');
    return json({ id: 3, projectKey: 'DEMO', textFormattingRule: 'backlog' });
  } });
  await mkdir(path.join(app.root, 'drafts'));
  const description = '* 現状\n+ 開く\n+ 保存\n\n* 期待\n表示する';
  const target = { origin: 'https://fixture.backlog.com', project: 'DEMO' };
  const old = { version: 1, summary: '旧稿', description, attachments: [], unknowns: [], target };
  for (const [id, overrides] of Object.entries({ old: {}, other: { target: { ...target, project: 'OTHER' } }, known: { textFormattingRule: 'markdown' } })) {
    await saveJson(path.join(app.root, 'drafts', id + '.json'), { ...old, ...overrides });
  }
  assert.equal((await app.get('state')).drafts.length, 3);
  assert.equal((await app.get('drafts/known')).draft.textFormattingRule, 'markdown');
  assert.equal((await app.get('drafts/other')).draft.textFormattingRule, 'plain');
  assert.equal(calls, 0);
  const { draft } = await app.get('drafts/old');
  assert.equal(draft.textFormattingRule, 'backlog');
  const html = createBodyRenderer(MarkdownIt)(draft.description, draft.textFormattingRule);
  assert.match(html, /<h1>現状<\/h1>[\s\S]*<ol>/);
  offline = true;
  const fallback = (await app.get('drafts/old')).draft;
  assert.equal(fallback.textFormattingRule, 'plain');
  assert.equal(fallback.description, description);
  assert.equal(calls, 2);
});

test('Backlog 关联票引用从草稿到确认框可见，复制与提交文本逐字一致', async t => {
  const app = await fixture(t, { fetchImpl: async () => json({ id: 3, projectKey: 'DEMO', textFormattingRule: 'backlog' }) });
  const description = '[関連チケット]: https://example.test/view/DEMO-42\r\n\r\n__VIEWSTATE__';
  await mkdir(path.join(app.root, 'drafts'));
  await saveJson(path.join(app.root, 'drafts', 'reference.json'), {
    version: 1, summary: '关联票', textFormattingRule: 'backlog', description, attachments: [], unknowns: [],
  });
  const render = createBodyRenderer(MarkdownIt);
  const { draft } = await app.get('drafts/reference');
  const preview = await app.post('create/preview', { id: 'reference' });
  for (const view of [draft, preview]) {
    assert.equal(view.description, description);
    const html = render(view.description, view.textFormattingRule);
    assert.match(html, /\[関連チケット\]: <a href="https:\/\/example.test\/view\/DEMO-42"/);
    assert.match(html, /__VIEWSTATE__/);
  }
  assert.equal((await app.post('draft/copy', { id: 'reference' })).description, preview.description);
});

test('旧稿同名附件在复核、编辑、预览与创建时保留各自名称和内容', async t => {
  const app = await fixture(t);
  const header = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const files = [];
  for (const folder of ['first', 'second']) {
    await mkdir(path.join(app.root, folder));
    const file = path.join(app.root, folder, 'screen.png');
    await writeFile(file, Buffer.concat([header, Buffer.from(folder)]));
    files.push(file);
  }
  await mkdir(path.join(app.root, 'drafts'));
  const old = { version: 1, summary: '【要件検討/設計/UI/Frontend/Backend】显示', description: '## 現状\n证据', attachments: files, unknowns: ['本机核对'] };
  await saveJson(path.join(app.root, 'drafts', 'legacy.json'), old);
  const { draft } = await app.get('drafts/legacy');
  assert.deepEqual(draft.attachments.map(file => file.name), ['screen.png', 'screen-2.png']);
  assert.equal(draft.screenshotReview.reason, null);

  const { duplicateOf } = await app.post('upload', { name: 'other.png', image: true, data: (await readFile(files[1])).toString('base64'),
    compareDraftId: 'legacy', compareIndices: [0, 1] });
  assert.equal(duplicateOf, 'screen-2.png');
  const preview = await app.post('create/preview', { id: 'legacy' });
  assert.equal(draft.textFormattingRule, 'markdown');
  assert.equal(preview.textFormattingRule, 'markdown');
  const photo = await app.get('draft-image/legacy/1');
  assert.equal(photo.digest, preview.attachments[1].digest);
  assert.equal(photo.url, 'data:image/png;base64,' + (await readFile(files[1])).toString('base64'));
  await assert.rejects(app.get('draft-image/legacy/2'), /没有这张图片/);
  assert.equal(preview.summary, '显示');
  assert.deepEqual(preview.attachments.map(file => file.name), ['screen.png', 'screen-2.png']);
  assert.notEqual(preview.attachments[0].digest, preview.attachments[1].digest);
  assert.equal(preview.description, '## 現状\n证据\n\n![image][screen.png]\n\n![image][screen-2.png]');
  const edit = await app.post('draft/edit', { id: 'legacy', summary: draft.summary, description: preview.description, files: [{ index: 1 }] });
  assert.deepEqual(edit.draft.attachments, [{ name: 'screen-2.png' }]);
  assert(!edit.draft.description.includes('[screen.png]'));
  assert(edit.draft.description.includes('[screen-2.png]'));

  await writeFile(files[1], Buffer.concat([header, Buffer.from('changed')]));
  await assert.rejects(app.post('create', { id: 'legacy', fingerprint: preview.fingerprint }), /重新预览/);
  assert(!app.seen.some(item => item.method === 'POST'));
  const latest = await app.post('create/preview', { id: 'legacy' });
  await app.post('create', { id: 'legacy', fingerprint: latest.fingerprint });
  const posted = app.seen.find(item => item.route.endsWith('/issues')).body;
  assert.equal(posted.get('description'), latest.description);
  assert.equal(posted.get('summary'), latest.summary);
  const parts = app.seen.filter(item => item.route.endsWith('/attachment'));
  for (const [i, part] of parts.entries()) {
    assert.equal(part.body.get('file').name, latest.attachments[i].name);
    assert.deepEqual(part.bytes, await readFile(files[i]));
  }
  assert.deepEqual(JSON.parse(await readFile(path.join(app.root, 'drafts', 'legacy.json'), 'utf8')), old);
});

test('旧截图按段落原位匹配，逐处核对重名后复制与提交预览一致', async t => {
  const app = await fixture(t);
  const image = i => Buffer.from([137,80,78,71,13,10,26,10,i]);
  await mkdir(path.join(app.root, 'drafts'));
  const files = [];
  for (const [i, name] of ['Screen.png', 'screen.png'].entries()) {
    const dir = path.join(app.root, String(i));
    await mkdir(dir);
    files.push(path.join(dir, name));
    await writeFile(files[i], image(i));
  }
  const sourceRef = '![原票][missing.png]', url = 'https://fixture.backlog.com/view/DEMO-84';
  const old = { version: 1, summary: '【Frontend】修正导出', category: 'backend', textFormattingRule: 'backlog', unknowns: [],
    references: { issue: { key: 'DEMO-84', url, summary: '关联票', description: sourceRef } },
    attachments: files, description: ['## 現状', '![当前][Screen.png]', sourceRef, '## 期待', '![目标][screen.png]'].join('\n') };
  await saveJson(path.join(app.root, 'drafts', 'case.json'), old);
  const selected = (await app.get('drafts/case')).draft;
  assert.equal(selected.imageBindings, undefined);
  assert.equal(selected.description, old.description.replace('[目标][screen.png]', '[目标][screen-2.png]'));
  const p = await app.post('create/preview', { id: 'case' });
  assert.match(p.titleWarning, /backend.*Frontend/); assert.equal(selected.titleWarning, p.titleWarning);
  assert.equal(p.description, selected.description.replace(sourceRef, `（截图见原票 ${url}）`));
  assert.equal((await app.post('draft/copy', { id: 'case' })).description, p.description);
  const next = (await app.post('draft/edit', { id: 'case', summary: '修改', description: selected.description })).draft;
  assert.equal(next.description, selected.description);
  // Both source files now have the exact same basename and two distinct occurrences.
  const same = path.join(app.root, '0', 'screen.png');
  await rename(files[0], same);
  const ambiguous = { ...old, textFormattingRule: 'markdown', attachments: [same, files[1]],
    description: old.description.replace('Screen.png', 'screen.png') + '\n`#image(screen.png)`' };
  await saveJson(path.join(app.root, 'drafts', 'ambiguous.json'), ambiguous);
  const { draft: pending } = await app.get('drafts/ambiguous');
  assert.deepEqual(pending.imageBindings.map(({ line, section, candidates }) => [line, section, candidates]), [
    [2, '## 現状', [0, 1]], [5, '## 期待', [0, 1]],
  ]);
  for (const i of [0, 1]) assert.equal((await app.get('image-option/ambiguous/' + i)).url, 'data:image/png;base64,' + image(i).toString('base64'));
  for (const route of ['create/preview', 'create', 'draft/copy']) await assert.rejects(app.post(route, { id: 'ambiguous' }), /逐处核对/);
  for (const choices of [[0], [1, -1], [0, 1, 0]]) await assert.rejects(app.post('draft/resolve-images', { id: 'ambiguous', choices }), /核对/);
  const choices = [1, 0];
  const copyOnly = await app.post('draft/copy', { id: 'ambiguous', choices });
  const { draft: fixed } = await app.post('draft/resolve-images', { id: 'ambiguous', choices });
  assert.equal(fixed.revisionOf, 'ambiguous'); assert.equal(fixed.imageBindings, undefined);
  const final = await app.post('create/preview', { id: fixed.id });
  assert.equal(final.description, '## 現状\n![当前][screen-2.png]\n（截图见原票 ' + url + '）\n## 期待\n![目标][screen.png]\n`#image(screen.png)`');
  assert.equal(copyOnly.description, final.description);
  await app.post('create', { id: fixed.id, fingerprint: final.fingerprint });
  assert.equal(app.seen.find(call => call.route.endsWith('/issues')).body.get('description'), final.description);
  assert.equal((await app.post('draft/copy', { id: fixed.id })).description, final.description);
  assert.deepEqual(JSON.parse(await readFile(path.join(app.root, 'drafts', 'ambiguous.json'))), ambiguous);
});

test('离线复制采用旧稿记法并说明，当前项目可读时使用项目的正文记法', async t => {
  const app = await fixture(t), file = path.join(app.root, 'image.png');
  await writeFile(file, Buffer.from([137,80,78,71,13,10,26,10]));
  await mkdir(path.join(app.root, 'drafts'));
  await saveJson(path.join(app.root, 'drafts', 'offline.json'), { version: 1, summary: '标题', unknowns: [],
    description: '* 現状\n#image(image.png)', attachments: [file], textFormattingRule: 'backlog' });
  const online = await app.post('draft/copy', { id: 'offline' });
  assert.equal(online.description, '* 現状\n![image][image.png]'); assert.equal(online.warning, undefined);
  await writeFile(app.filename, '{}');
  const offline = await app.post('draft/copy', { id: 'offline' });
  assert.match(offline.warning, /本地草稿格式/); assert.equal(offline.description, '* 現状\n#image(image.png)');
});

test('原票的截图名不能被本地截图自动分配的别名占用', async t => {
  const app = await fixture(t);
  const files = [];
  for (const [i, name] of ['Screen.png', 'screen.png'].entries()) {
    const dir = path.join(app.root, String(i));
    await mkdir(dir);
    files.push(path.join(dir, name));
    await writeFile(files[i], Buffer.from([137,80,78,71,13,10,26,10,i]));
  }
  const url = 'https://fixture.backlog.com/view/DEMO-84';
  const issue = { key: 'DEMO-84', summary: '原票', url, description: '#image(screen-2.png)' };
  const description = '## 现状\n![A][Screen.png]\n![B][screen.png]\n## 原票对照\n![对照][screen-2.png]';
  await mkdir(path.join(app.root, 'drafts'));
  await saveJson(path.join(app.root, 'drafts', 'legacy.json'), { version: 1, summary: '对照', description, unknowns: [], attachments: files, references: { issue } });
  const { draft } = await app.get('drafts/legacy');
  const { draft: edited } = await app.post('draft/edit', { id: draft.id, summary: '核对', description: draft.description });
  for (const id of [draft.id, edited.id]) {
    const p = await app.post('create/preview', { id });
    const name = p.attachments[1].name;
    assert.equal(name, 'screen-3.png');
    assert.equal(p.description, '## 现状\n![A][Screen.png]\n![B][' + name + ']\n## 原票对照\n（截图见原票 ' + url + '）');
    assert.equal((await app.post('draft/copy', { id })).description, p.description);
  }
  const preview = await app.post('create/preview', { id: edited.id });
  await app.post('create', { id: edited.id, fingerprint: preview.fingerprint });
  assert.equal(app.seen.find(req => req.route.endsWith('/issues')).body.get('description'), preview.description);
  assert.deepEqual(app.seen.filter(req => req.route.endsWith('/attachment')).map(req => req.body.get('file').name), ['Screen.png', 'screen-3.png']);
});

test('同名截图丢失后可移除失效项，保留的截图仍在选定段落', async t => {
  const app = await fixture(t);
  const files = ['missing', 'kept', 'other'].map(dir => path.join(app.root, dir, 'screen.png'));
  for (const file of files.slice(1)) {
    await mkdir(path.dirname(file));
    await writeFile(file, Buffer.from([137,80,78,71,13,10,26,10]));
  }
  await mkdir(path.join(app.root, 'drafts'));
  const old = { version: 1, summary: '修正', unknowns: [], attachments: files, description: '## 现状\n![原图][screen.png]\n## 期待\n![期望][screen.png]' };
  await saveJson(path.join(app.root, 'drafts', 'repair.json'), old);
  const edit = { id: 'repair', summary: '修正', description: '## 现状\n移除缺失截图。\n## 期待\n![期望][screen.png]' };
  await assert.rejects(app.post('draft/edit', { ...edit, files: [{ index: 1 }, { index: 2 }] }), /核对/);
  const mapped = (await app.post('draft/resolve-images', { id: 'repair', choices: [1, 2] })).draft;
  const two = (await app.post('draft/edit', { id: mapped.id, summary: mapped.summary, description: mapped.description, files: [{ index: 1 }, { index: 2 }] })).draft;
  assert.equal((await app.post('create/preview', { id: two.id })).description, '## 现状\n![原图][screen-2.png]\n## 期待\n![期望][screen-3.png]');
  const { draft } = await app.post('draft/edit', { ...edit, files: [{ index: 1 }] });
  assert.equal(draft.description, edit.description.replace('[期望][screen.png]', '[期望][screen-2.png]'));
  assert.deepEqual(draft.attachments, [{ name: 'screen-2.png' }]);
  assert.equal((await app.post('create/preview', { id: draft.id })).description, draft.description);
  assert.deepEqual(JSON.parse(await readFile(path.join(app.root, 'drafts', 'repair.json'))), old);
});

test('丢失普通附件时单独提供已保存正文，提交预览仍检查附件', async t => {
  const app = await fixture(t), description = '## 现状\r\n保留原文。';
  await mkdir(path.join(app.root, 'drafts'));
  await saveJson(path.join(app.root, 'drafts', 'lost.json'), { version: 1, summary: '保留', description, unknowns: [], attachments: [path.join(app.root, 'lost.txt')] });
  const copy = await app.post('draft/copy', { id: 'lost' });
  assert.equal(copy.savedDescription, description); assert.equal(copy.description, undefined);
  assert.match(copy.warning, /附件/);
  await assert.rejects(app.post('create/preview', { id: 'lost' }), { code: 'ENOENT' });
});

test('离线旧稿按正文中的图片记法判断格式，忽略列表和代码示例', async t => {
  const app = await fixture(t), file = path.join(app.root, 'demo.png');
  await writeFile(app.filename, '{}'); await mkdir(path.join(app.root, 'drafts'));
  await writeFile(file, Buffer.from([137,80,78,71,13,10,26,10]));
  const inputs = [
    ['## 现状\n* 步骤\n![实际][demo.png]', '![实际][demo.png]'],
    ['## 现状\n* 步骤\n`#image(example.png)`', '![image][demo.png]'],
    ['* 現状\n#image(demo.png)', '#image(demo.png)'],
  ];
  for (const [i, [description, tag]] of inputs.entries()) {
    const id = 'offline-' + i;
    await saveJson(path.join(app.root, 'drafts', id + '.json'), { version: 1, summary: id, description, unknowns: [], attachments: [file] });
    const copy = await app.post('draft/copy', { id });
    assert(copy.description.includes(tag));
    if (description.includes(tag)) assert.equal(copy.description, description);
  }
});

const sourceOrigin = 'https://fixture.backlog.com';

test('切换站点后拒绝旧页面的关联工单、评论、附件和生成请求，不访问新站点同号工单', async t => {
  const app = await fixture(t);
  const input = 'DEMO-77';
  for (const stale of ['https://other.backlog.com', undefined]) {
    for (const extra of [{}, { kind: 'comments' }, { kind: 'comment', id: 42 }, { kind: 'attachment', id: 5 }]) {
      await assert.rejects(app.post('reference', { input, sourceOrigin: stale, ...extra }), { status: 409 });
    }
    await assert.rejects(app.post('draft', { relatedIssue: input, sourceOrigin: stale, uploadIds: [] }), { status: 409 });
  }
  assert.deepEqual(app.seen, []);
});

test('关联票截图改用原票链接，修改草稿只在明确选择时重发资料快照', async t => {
  const app = await fixture(t);
  const url = 'https://fixture.backlog.com/view/DEMO-84';
  const material = 'GET /api/forms/target-procedures/{procedureId}\ntypeKbn 是独立 query 参数。缺失或类型不匹配时返回 400。';
  const { draft } = await app.post('draft', { sourceOrigin, relatedIssue: url, referenceMaterial: material, uploadIds: [] });
  assert.match(draft.summary, /前端配合/);
  assert.deepEqual(draft.sources, {
    issue: { key: 'DEMO-84', url, summary: backendTicket.summary, truncated: undefined }, materialLength: material.length,
  });
  const modelInput = () => {
    const call = app.seen.filter(item => item.route.endsWith('/responses')).at(-1);
    return JSON.parse(JSON.parse(call.body).input[0].content[0].text);
  };
  const initial = modelInput();
  const [issueText] = backendTicket.description.split('\n');
  const sourceLink = `（截图见原票 ${url}）`;
  assert.deepEqual(initial.references, {
    issue: { key: 'DEMO-84', url, summary: backendTicket.summary, description: `${issueText}\n${sourceLink}\n${sourceLink}\n\`#image(example.png)\``, status: backendTicket.status.name, updated: backendTicket.updated },
    material,
  });
  assert(!JSON.stringify(draft.sources).includes(material));
  assert(!JSON.stringify(initial).includes('PRIVATE_USER'));

  const { draft: reopened } = await app.get(`drafts/${draft.id}`);
  const { draft: revised } = await app.post('revise', { id: reopened.id, instruction: '只改标题' });
  assert.deepEqual(revised.sources, draft.sources);
  assert.equal(modelInput().references, undefined);

  const { draft: checked } = await app.post('revise', { id: revised.id, instruction: '补充切换类型时的验收', reuseReferences: true });
  assert.deepEqual(checked.sources, draft.sources);
  assert.deepEqual(modelInput().references, initial.references);
  assert.equal(app.seen.filter(item => item.route.endsWith('/issues/DEMO-84')).length, 1);
  assert(!app.seen.some(item => item.route.endsWith('/issues') && item.method === 'POST'));
});

test('指定评论和勾选的原票附件是独立资料，不保存图片、不上传、不向模型暴露未选附件', async t => {
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);
  const content = '默认按时间排序';
  const app = await fixture(t, { issueSource(route) {
    if (route.endsWith('/comments/42')) return json({ id: 42, issueId: 77, projectId: 3, content: '改用新图 ![image][图.png]',
      createdUser: { name: 'private' }, changeLog: [{ field: 'attachment', attachmentInfo: { id: 8 } }] });
    if (route.endsWith('/attachments/8')) return new Response(image);
    if (route.endsWith('/attachments/9')) return new Response(content);
    return json({ ...backendTicket, issueKey: 'DEMO-77', projectId: 3, id: 77,
      attachments: [{ id: 8, name: '图.png', size: image.length }, { id: 9, name: '规则.md', size: Buffer.byteLength(content) },
        { id: 10, name: 'private.txt', size: 3 }] });
  } });
  const input = 'DEMO-77';
  const preview = await app.post('reference', { sourceOrigin, input });
  assert.equal(preview.attachments.length, 3);
  const sourceAttachments = [];
  for (const { name, id } of preview.attachments.slice(0, 2)) {
    const read = await app.post('reference', { sourceOrigin, input, kind: 'attachment', id });
    sourceAttachments.push({ key: input, id, name, digest: read.digest });
  }
  const relatedIssue = 'https://fixture.backlog.com/view/DEMO-77#comment-42';
  const { draft } = await app.post('draft', { sourceOrigin, relatedIssue, sourceAttachments, uploadIds: [] });
  assert.deepEqual(draft.attachments, []);
  assert.deepEqual(draft.sources.issue.commentIds, [42]);
  const sent = () => JSON.parse(app.seen.filter(item => item.route.endsWith('/responses')).at(-1).body).input[0].content;
  const refs = JSON.parse(sent()[0].text).references;
  assert.deepEqual(refs.sourceImages, [{ id: 8, name: '图.png', url: relatedIssue }]);
  assert.ok(refs.material.includes(content) && refs.material.includes('改用新图') && refs.material.includes(relatedIssue));
  assert.doesNotMatch(JSON.stringify(refs), /private|PRIVATE_USER|!\[image\]/);
  assert.equal(sent()[1].image_url, 'data:image/png;base64,' + image.toString('base64'));
  assert.ok(!app.seen.some(item => item.route.endsWith('/attachments/10') || item.route.endsWith('/attachment')));
  await app.post('revise', { id: draft.id, instruction: '按原资料修订', reuseReferences: true });
  assert.equal(sent().length, 1);
  assert.equal(JSON.parse(sent()[0].text).references.material, refs.material);
  assert.equal(JSON.parse(sent()[0].text).references.sourceImages, undefined);
  image[9]++;
  await assert.rejects(app.post('draft', { sourceOrigin, relatedIssue, uploadIds: [], sourceAttachments }), /附件已变更/);
  assert.equal(app.seen.filter(item => item.route.endsWith('/responses')).length, 2);
});

test('仅选同名附件时分别验证上传评论、保留 ID 与出处，不复用未选评论正文', async t => {
  const input = 'DEMO-77', name = 'doc.txt';
  const attachments = [11, 12].map(id => ({ id, name, size: 3 }));
  const app = await fixture(t, { issueSource(route) {
    if (route.includes('/comments/')) {
      const id = Number(route.split('/').at(-1));
      return json({ id, issueId: 77, projectId: 3, content: '隐藏的评论正文' + id,
        changeLog: [{ field: 'attachment', attachmentInfo: { id: id - 290 } }] });
    }
    if (route.includes('/attachments/')) return new Response(route.endsWith('/11') ? 'old' : 'new');
    return json({ ...backendTicket, issueKey: input, projectId: 3, id: 77, attachments });
  } });
  const sourceAttachments = await Promise.all(attachments.map(async ({ id }) => {
    const { digest } = await app.post('reference', { sourceOrigin, input, kind: 'attachment', id });
    return { key: input, id, name, digest, commentId: id + 290 };
  }));
  const request = { sourceOrigin, relatedIssue: input, sourceComments: [], uploadIds: [], sourceAttachments };
  await assert.rejects(app.post('draft', { ...request, sourceAttachments: [{ ...sourceAttachments[0], commentId: 302 }] }),
    /附件与评论不匹配/);
  const { draft } = await app.post('draft', request);
  const calls = app.seen.filter(item => item.route.endsWith('/responses'));
  assert.equal(calls.length, 1);
  const refs = JSON.parse(JSON.parse(calls[0].body).input[0].content[0].text).references;
  assert.match(refs.material, /doc\.txt（附件 ID 11，https:\/\/fixture.backlog.com\/view\/DEMO-77#comment-301）\nold/);
  assert.match(refs.material, /doc\.txt（附件 ID 12，https:\/\/fixture.backlog.com\/view\/DEMO-77#comment-302）\nnew/);
  assert.equal(draft.sources.issue.commentIds, undefined);
  assert.deepEqual(draft.sources.sourceFiles.map(({ id, commentId }) => [id, commentId]), [[11, 301], [12, 302]]);
  const saved = await readFile(path.join(app.root, 'drafts', draft.id + '.json'), 'utf8');
  assert.doesNotMatch(JSON.stringify(refs) + saved, /隐藏的评论正文/);
});

test('纯附件评论没有内联标记时，草稿、复制和提交预览都回指评论，不上传原票图片', async t => {
  const input = 'DEMO-77', name = 'source.png', id = 11;
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const app = await fixture(t, { modelDescription: '## 現状\n\n![image][source.png]\n\n## 期待\n\n#image(source.png)',
    issueSource(route) {
      if (route.endsWith('/comments/301')) return json({ id: 301, issueId: 77, projectId: 3, content: null,
        changeLog: [{ field: 'attachment', attachmentInfo: { id } }] });
      if (route.endsWith('/attachments/11')) return new Response(image);
      return json({ ...backendTicket, description: '没有图片标记', issueKey: input, projectId: 3, id: 77,
        attachments: [{ id, name, size: image.length }] });
    } });
  const { digest } = await app.post('reference', { sourceOrigin, input, kind: 'attachment', id });
  const { draft } = await app.post('draft', { sourceOrigin, relatedIssue: input + '#comment-301', uploadIds: [],
    sourceAttachments: [{ key: input, id, name, digest }] });
  const link = '（截图见原票 ' + sourceOrigin + '/view/' + input + '#comment-301）';
  assert.equal(draft.description, '## 現状\n\n' + link + '\n\n## 期待\n\n' + link);
  assert.equal((await app.post('draft/copy', { id: draft.id })).description, draft.description);
  const preview = await app.post('create/preview', { id: draft.id });
  assert.equal(preview.description, draft.description);
  assert.deepEqual(preview.attachments, []);
  assert.doesNotMatch(await readFile(path.join(app.root, 'drafts', draft.id + '.json'), 'utf8'), /data:image|iVBORw0K/);
});

test('已预览评论在生成前发生同长度改写、时间或附件变化时拦截，刷新后才发送', async t => {
  const input = 'DEMO-77', id = 301;
  const row = { id, issueId: 77, projectId: 3, content: '暂不上线', updated: '2026-12-01T12:00:00Z' };
  const app = await fixture(t, { issueSource(route) {
    if (route.endsWith('/comments/301')) return json(row);
    if (route.endsWith('/comments')) return json([row]);
    return json({ ...backendTicket, issueKey: input, projectId: 3, id: 77 });
  } });
  const read = () => app.post('reference', { input, sourceOrigin, kind: 'comment', id });
  const page = await app.post('reference', { input, sourceOrigin, kind: 'comments' });
  const submit = digest => app.post('draft', { sourceOrigin, relatedIssue: input + '#comment-' + id, uploadIds: [],
    sourceComments: [{ key: input, id, digest }] });
  let { digest } = page.comments[0];
  assert.equal(digest, (await read()).digest);
  for (const change of [{ content: '今日上线' }, { updated: '2026-12-02T12:00:00Z' },
    { changeLog: [{ field: 'attachment', attachmentInfo: { id: 88 } }] }]) {
    Object.assign(row, change);
    await assert.rejects(submit(digest), /DEMO-77#comment-301 已变更.*刷新关联资料/);
    digest = (await read()).digest;
  }
  assert.equal(app.seen.filter(item => item.route.endsWith('/responses')).length, 0);
  await submit(digest);
  const calls = app.seen.filter(item => item.route.endsWith('/responses'));
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /今日上线/);
  assert.doesNotMatch(calls[0].body, /暂不上线|digest/);
});

test('批量关联后只展示来源摘要，生成使用全部正文，修订时可重用原始快照', async t => {
  const app = await fixture(t);
  const relatedIssue = 'demo-51，https://fixture.backlog.com/view/DEMO-51\n[DEMO-84](https://fixture.backlog.com/view/DEMO-84) 【設計】旧标题';
  const { draft } = await app.post('draft', { sourceOrigin, relatedIssue, referenceMaterial: '接口补充', uploadIds: [] });
  const latest = () => JSON.parse(JSON.parse(app.seen.filter(item => item.route.endsWith('/responses')).at(-1).body).input[0].content[0].text);
  assert.deepEqual(draft.sources.issues.map(i => i.key), ['DEMO-51', 'DEMO-84']);
  assert.ok(draft.sources.issues.every(i => !Object.hasOwn(i, 'description')));
  const initial = latest();
  assert.match(initial.report, /前端配合/);
  assert.equal(initial.references.material, '接口补充');
  assert.equal(initial.references.issues[0].description, '官网已创建的内容');
  assert.equal(initial.references.issues[1].summary, backendTicket.summary);
  assert.match(initial.references.issues[1].description, /截图见原票 https:\/\/fixture.backlog.com\/view\/DEMO-84/);
  assert.doesNotMatch(JSON.stringify(initial), /旧标题|PRIVATE_USER|source\.png/);
  const { draft: reopened } = await app.get('drafts/' + draft.id);
  assert.deepEqual(reopened.sources, draft.sources);
  const { draft: revised } = await app.post('revise', { id: reopened.id, instruction: '只改标题' });
  assert.equal(latest().references, undefined);
  await app.post('revise', { id: revised.id, instruction: '按关联票核对', reuseReferences: true });
  assert.deepEqual(latest().references, initial.references);
  assert.equal(app.seen.filter(item => item.route.includes('/issues/')).length, 2);
});

test('批量关联先校验整批，任意一张读取失败不调用模型也不创建残缺草稿', async t => {
  const app = await fixture(t);
  await assert.rejects(app.post('draft', { sourceOrigin, relatedIssue: 'DEMO-84\n[DEMO-51](https://other.test/view/DEMO-51)', uploadIds: [] }), /已配置的 Backlog/);
  assert.equal(app.seen.length, 0);
  await assert.rejects(app.post('draft', { sourceOrigin, relatedIssue: 'DEMO-84\nDEMO-999', uploadIds: [] }), /DEMO-999.*HTTP 404/);
  assert(!app.seen.some(item => item.route.endsWith('/responses')));
  assert.deepEqual((await app.get('state')).drafts, []);
});

test('关联票无法读取时停止生成，且工单链接只允许配置站点', async t => {
  const app = await fixture(t);
  await assert.rejects(app.post('draft', { sourceOrigin, relatedIssue: 'https://other.test/view/DEMO-84', uploadIds: [] }), /已配置的 Backlog 站点/);
  assert.equal(app.seen.length, 0);
  await assert.rejects(app.post('draft', { sourceOrigin, relatedIssue: 'demo-999', uploadIds: [] }), /HTTP 404/);
  assert(app.seen.some(item => item.route.endsWith('/issues/DEMO-999')));
  assert(!app.seen.some(item => item.route.endsWith('/responses')));
  assert.deepEqual((await app.get('state')).drafts, []);
});

test('local HTTP authorization rejects foreign origins, DNS rebinding, bad or Unicode tokens', () => {
  const host = '127.0.0.1:1234', token = 'a'.repeat(64);
  const request = headers => ({ headers: { host, 'x-ticket-token': token, ...headers } });
  assert(trustedRequest(request({}), host, token));
  assert(trustedRequest(request({ origin: `http://${host}` }), host, token));
  for (const headers of [{ host: 'evil.test:1234' }, { origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }, { 'x-ticket-token': 'wrong' }, { 'x-ticket-token': '中'.repeat(64) }, { 'x-ticket-token': undefined }]) assert.equal(trustedRequest(request(headers), host, token), false);
  assert(trustedRequest(request({ 'x-ticket-token': undefined }), host, token, false));
});

test('state is credential-free and project/model/type selections persist', async t => {
  const app = await fixture(t);
  const initial = await app.get('state');
  assert(initial.config.apiKeyConfigured && initial.config.backlogKeyConfigured);
  assert(!JSON.stringify(initial).includes('PRIVATE'));
  await app.post('model', { model: 'other-model' });
  await app.post('project', { project: 'OTHER' });
  await app.post('type', { type: 'Bug' });
  const state = await app.get('state');
  assert.equal(state.config.model, 'other-model'); assert.equal(state.config.project, 'OTHER'); assert.equal(state.config.issueType, 'Bug');
  await assert.rejects(app.post('project', { project: 'BAD' }), /可访问/);
  await assert.rejects(app.post('type', { type: 'Imaginary' }), /不属于/);
  const saved = JSON.parse(await readFile(app.filename, 'utf8'));
  assert.equal(saved.backlog.projectTypes['https://fixture.backlog.com'].OTHER, 'Bug');
});

test('web draft/revision/create preserves named attachments and locks every revision with one receipt', async t => {
  const app = await fixture(t);
  const { upload } = await app.post('upload', { name: '证据.txt', data: Buffer.from('fixture attachment').toString('base64'), image: false });
  const { draft } = await app.post('draft', { request: '手机布局问题', uploadIds: [upload.id] });
  assert.equal(draft.summary, '手机布局问题'); assert.deepEqual(draft.attachments, [{ name: '证据.txt' }]);
  assert.equal(draft.submission, null);
  assert(!app.seen.some(item => item.route.endsWith('/issues')));
  const next = (await app.post('revise', { id: draft.id, instruction: '缩短标题' })).draft;
  assert.equal(next.rootId, draft.rootId); assert.equal(next.revisionOf, draft.id); assert.equal(next.summary, '修改后标题');
  assert.deepEqual(next.target, draft.target); assert.deepEqual(next.attachments, draft.attachments);
  const created = await app.post('create', { id: next.id });
  assert.equal(created.issue.issueKey, 'DEMO-51');
  await assert.rejects(app.post('create', { id: draft.id }), /已处理/);
  await assert.rejects(app.post('revise', { id: draft.id, instruction: '继续改' }), /避免重复/);
  const state = await app.get('state');
  assert.equal(state.drafts.length, 2); assert(state.drafts.every(item => item.submission.state === 'created'));
  assert.equal(app.seen.filter(item => item.route.endsWith('/issues')).length, 1);
  assert.equal(app.seen.find(item => item.route.endsWith('/attachment')).body.get('file').name, '证据.txt');
  assert(!JSON.stringify(state).includes('PRIVATE'));
});

test('web can generate and create issues with an unusable or disabled template', async t => {
  const types = [
    { name: '仕様共有', templateSummary: '[仕様共有]', templateDescription: null },
    { name: 'オンボーディング' },
    { name: 'バグ', templateDescription: '  \n' },
    { name: '改善', templateDescription: {} },
    { name: 'タスク', templateSummary: '[改善]', templateDescription: '## 未使用のテンプレート' },
  ];
  for (const type of types) {
    const noTemplate = type.name === 'タスク';
    const app = await fixture(t, { noTemplate, issueTypes: [{ id: 18, ...type }] });
    await app.post('type', { type: type.name });
    await app.post('category', { category: 'frontend' });
    const { draft, warning } = await app.post('draft', { request: '手机布局问题', uploadIds: [] });
    assert.equal(warning, undefined);
    assert.equal(draft.target.project, 'DEMO');
    assert.equal(draft.issueType, type.name);
    assert.equal(draft.category, 'frontend');
    const modelCall = app.seen.find(item => item.route.endsWith('/responses'));
    const request = JSON.parse(JSON.parse(modelCall.body).input[0].content[0].text);
    if (type.name === '仕様共有') {
      assert.equal(request.template.summary, '[仕様共有]');
      assert.equal(request.template.description, '');
    } else {
      assert.equal(request.template, undefined);
    }
    assert.equal(request.textFormattingRule, 'markdown');
    assert.equal((await app.post('create', { id: draft.id })).issue.issueKey, 'DEMO-51');
  }
});

test('web saves a new draft and reports a warning when template headings differ', async t => {
  const app = await fixture(t, { issueTypes: [{ id: 18, name: 'タスク', templateDescription: '## 期待\n\n## 現状' }] });
  const { draft, warning } = await app.post('draft', { request: '手机布局问题', uploadIds: [] });
  assert.match(warning, /与工单模板不一致/);
  const saved = await app.get(`drafts/${draft.id}`);
  assert.match(saved.draft.description, /^## 現状[\s\S]+## 期待/);
  const { activity } = await app.get(`activity/${draft.generationId}`);
  assert.equal(activity.warning, warning);
});

test('重新打开草稿恢复当前分支的原始描述和修改，模型沿用该分支上下文', async t => {
  const app = await fixture(t);
  const original = '仅在 Safari 私密浏览时复现，正文里先不写这条';
  const first = (await app.post('draft', { request: original, uploadIds: [] })).draft;
  const main = (await app.post('revise', { id: first.id, instruction: '补充具体点击位置' })).draft;
  const sibling = (await app.post('revise', { id: first.id, instruction: '改为后端任务' })).draft;
  const edit = (await app.post('draft/edit', { id: main.id, summary: '手工标题', description: main.description })).draft;
  const latest = (await app.post('revise', { id: edit.id, instruction: '补回首次描述里省略的复现环境' })).draft;
  const modelCalls = app.seen.filter(item => item.route.endsWith('/responses'));
  const sent = JSON.parse(JSON.parse(modelCalls.at(-1).body).input[0].content[0].text);
  assert.equal(sent.previousDraft.summary, '手工标题');
  assert.deepEqual(sent.conversation, { originalReport: original, recentRequests: ['补充具体点击位置'] });

  const restored = await createWebApp({ filename: app.filename });
  t.after(() => restored.close());
  const getMessages = async id => (await restored.dispatch('GET', `/api/history/${id}`)).messages.map(turn => [turn.request, turn.draftId]);
  assert.deepEqual(await getMessages(latest.id), [[original, first.id], ['补充具体点击位置', main.id], ['补回首次描述里省略的复现环境', latest.id]]);
  assert.deepEqual(await getMessages(sibling.id), [[original, first.id], ['改为后端任务', sibling.id]]);
  assert.deepEqual(await getMessages(first.id), [[original, first.id]]);
});

test('数据目录迁移后，相对路径与旧版绝对路径都能恢复原分支', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '首次问题', uploadIds: [] })).draft;
  const second = (await app.post('revise', { id: first.id, instruction: '第二轮' })).draft;
  const third = (await app.post('revise', { id: second.id, instruction: '第三轮' })).draft;
  const latest = (await app.post('revise', { id: third.id, instruction: '第四轮' })).draft;
  await app.post('revise', { id: first.id, instruction: '另一分支' });
  const draftPath = id => path.join(app.root, 'drafts', `${id}.json`);
  for (const [id, revisionOf] of [[second.id, path.posix.join('/old/location/drafts', `${first.id}.json`)], [third.id, path.win32.join('D:/Old/Ticket/drafts', `${second.id}.json`)]]) {
    const file = draftPath(id);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), revisionOf }));
  }
  assert.equal(JSON.parse(await readFile(draftPath(latest.id), 'utf8')).revisionOf, `${third.id}.json`);
  const moved = await mkdtemp(path.join(tmpdir(), 'ticket-web-moved-'));
  t.after(() => rm(moved, { recursive: true, force: true }));
  await cp(app.root, moved, { recursive: true });
  const restored = await createWebApp({ filename: path.join(moved, 'config.json') });
  t.after(() => restored.close());
  const { messages, warning } = await restored.dispatch('GET', `/api/history/${latest.id}`);
  assert.deepEqual(messages.map(turn => turn.request), ['首次问题', '第二轮', '第三轮', '第四轮']);
  assert.equal(warning, undefined);
  assert.equal((await restored.dispatch('POST', '/api/draft/delete', { id: latest.id })).deletedIds.length, 5);
});

test('对话记录不可读或目录不可用时仍能继续修改，并报告缺失的上下文', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '首次问题', uploadIds: [] })).draft;
  const second = (await app.post('revise', { id: first.id, instruction: '第二轮' })).draft;
  const directory = path.join(app.root, 'conversations', first.rootId);
  const firstTurn = path.join(directory, `${first.id}.json`);
  const canTestPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;
  if (canTestPermissions) await chmod(firstTurn, 0o000);
  else await writeFile(firstTurn, '{invalid');
  let result;
  try {
    const history = await app.get(`history/${second.id}`);
    assert.match(history.warning, /无法读取/);
    assert.deepEqual(history.messages.map(turn => turn.request), ['第二轮']);
    result = await app.post('revise', { id: second.id, instruction: '第三轮' });
    assert.deepEqual((await app.get(`history/${result.draft.id}`)).messages.map(turn => turn.request), ['第二轮', '第三轮']);
  } finally {
    if (canTestPermissions) await chmod(firstTurn, 0o600);
  }
  assert.match(result.warning, /无法读取/);
  assert.equal(result.draft.revisionOf, second.id);
  const lastRequest = () => JSON.parse(JSON.parse(app.seen.findLast(item => item.route.endsWith('/responses')).body).input[0].content[0].text);
  assert.deepEqual(lastRequest().conversation, { recentRequests: ['第二轮'] });
  assert.equal(lastRequest().previousDraft.summary, second.summary);

  await rename(directory, directory + '.backup');
  await writeFile(directory, '目录异常');
  const fallback = await app.post('revise', { id: result.draft.id, instruction: '第四轮' });
  assert.match(fallback.warning, /无法读取.*未能保存/);
  assert.equal(fallback.draft.revisionOf, result.draft.id);
  assert.equal(lastRequest().conversation, undefined);
  assert.equal(lastRequest().report, '第四轮');
  assert.equal(await readFile(directory, 'utf8'), '目录异常');
});

test('起票语言持久保存，修改保留原稿语言，显式切换保存新版本并保留其他字段', async t => {
  const app = await fixture(t);
  assert.deepEqual((await app.get('state')).languages, { 'zh-CN': '简体中文', ja: '日本語', en: 'English' });
  assert.equal((await app.get('state')).config.language, 'zh-CN');
  await app.post('config/language', { language: 'ja' });
  assert.equal(JSON.parse(await readFile(app.filename, 'utf8')).language, 'ja');
  const { upload } = await app.post('upload', { name: '证据.txt', data: Buffer.from('evidence').toString('base64') });
  const first = (await app.post('draft', { request: '中文报告', uploadIds: [upload.id], assignee: 'QA', notifiedUsers: ['Dev'], startDate: '2026-11-06', dueDate: '2026-11-13' })).draft;
  assert.equal(first.language, 'ja');
  await app.post('config/language', { language: 'en' });
  const revised = (await app.post('revise', { id: first.id, instruction: '补充说明' })).draft;
  assert.equal(revised.language, 'ja');
  const changed = (await app.post('revise', { id: revised.id, instruction: '统一使用英文', language: 'en' })).draft;
  assert.equal(changed.language, 'en');
  assert.equal(changed.rootId, first.rootId); assert.equal(changed.revisionOf, revised.id);
  for (const key of ['target', 'issueType', 'attachments', 'startDate', 'dueDate', 'assignee', 'notifiedUsers']) assert.deepEqual(changed[key], first[key]);
  const modelCalls = () => app.seen.filter(item => item.route.endsWith('/responses'));
  assert.deepEqual(modelCalls().map(item => JSON.parse(JSON.parse(item.body).input[0].content[0].text).language), ['ja', 'ja', 'en']);
  assert.equal((await app.get('state')).drafts.find(draft => draft.id === first.id).language, 'ja');
  const count = modelCalls().length;
  await assert.rejects(app.post('config/language', { language: 'invalid' }), /起票语言/);
  await assert.rejects(app.post('draft', { request: '问题', language: 'invalid', uploadIds: [] }), /起票语言/);
  assert.equal(modelCalls().length, count);
  assert.equal((await app.get('state')).config.language, 'en');
  assert(!app.seen.some(item => item.route.endsWith('/issues')));
  await app.post('create', { id: changed.id });
  await assert.rejects(app.post('revise', { id: first.id, instruction: '改为中文', language: 'zh-CN' }), /避免重复/);
});

test('工作台核对旧版提交记录并关联工单，所有草稿版本保持提交锁', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '手机布局问题', uploadIds: [] })).draft;
  const next = (await app.post('revise', { id: first.id, instruction: '改标题' })).draft;
  await saveJson(path.join(app.root, 'drafts', `${first.id}.json.submission.json`), { state: 'sending', summary: first.summary, target: first.target });
  const count = app.seen.length;
  const search = await app.post('submission/check', { id: next.id });
  assert.equal(search.keyword, first.summary);
  assert.equal(search.issues[0].issueKey, 'DEMO-51');
  await assert.rejects(app.post('create', { id: next.id }), /阻止重复/);
  const { issue } = await app.post('submission/check', { id: next.id, key: 'DEMO-51' });
  const result = await app.post('submission/link', { id: next.id, key: issue.issueKey, expectedSummary: issue.summary, expectedUpdated: issue.updated });
  assert.equal(result.draft.submission.state, 'created');
  assert.equal(result.draft.submission.url, 'https://fixture.backlog.com/view/DEMO-51');
  assert((await app.get('state')).drafts.every(draft => draft.submission.issueKey === 'DEMO-51'));
  assert(app.seen.slice(count).every(request => request.method === 'GET'));
  await assert.rejects(app.post('create', { id: first.id }), /已处理/);
  await assert.rejects(app.post('draft/edit', { id: first.id, summary: '改写', description: '正文' }), /避免重复/);
});

test('uploads and draft IDs reject traversal, fake images and invalid base64', async t => {
  const app = await fixture(t);
  await assert.rejects(app.post('revise', { id: '../config', instruction: '改' }), /编号无效/);
  await assert.rejects(app.post('upload', { name: '..', data: 'eA==', image: false }), /文件名无效/);
  await assert.rejects(app.post('upload', { name: 'x.png', data: 'eA==', image: true }), /仅支持/);
  assert.deepEqual(await readdir(path.join(app.root, 'uploads')), []);
  await assert.rejects(app.post('upload', { name: 'x.txt', data: 'not base64', image: false }), /内容无效/);
  await assert.rejects(app.post('draft', { request: '问题', uploadIds: ['../config'] }), /附件列表/);
  const { upload } = await app.post('upload', { name: '../../report.txt', data: 'eA==', image: false });
  assert.equal(upload.name, 'report.txt');
});

test('附件占用可见，移除实际删除文件与记录；清理保留当前待用附件、配置和外部文件', async t => {
  const app = await fixture(t);
  assert.equal((await app.get('storage')).storage.bytes, 0);
  const add = async name => (await app.post('upload', { name, data: Buffer.alloc(1024).toString('base64') })).upload;
  const removed = await add('移除.txt'), kept = await add('当前.txt'), orphan = await add('遗留.txt');
  const before = (await app.get('storage')).storage;
  assert.equal(before.directory, path.join(app.root, 'uploads')); assert.equal(before.files, 3);
  assert(before.bytes > 3072); assert.equal(before.unusedBytes, before.bytes); assert.equal(before.retainedBytes, 0);
  const configBefore = await readFile(app.filename, 'utf8');
  const external = path.join(app.root, '原始文件.txt'); await writeFile(external, '原始文件保留');
  await assert.rejects(app.post('uploads/remove', {}), /编号无效/);
  await assert.rejects(app.post('uploads/remove', { ids: ['../原始文件.txt'] }), /编号无效/);
  await assert.rejects(app.post('storage/cleanup', { keepIds: ['../config'] }), /编号无效/);
  await app.post('uploads/remove', { ids: [removed.id] });
  for (const file of [path.join(removed.id, removed.name), `${removed.id}.json`]) await assert.rejects(readFile(path.join(app.root, 'uploads', file)), { code: 'ENOENT' });
  const keepIds = [kept.id, ...Array.from({ length: 10 }, () => crypto.randomUUID())];
  const cleaned = await app.post('storage/cleanup', { keepIds });
  assert.equal(cleaned.removedFiles, 1); assert(cleaned.freedBytes > 1024); assert.equal(cleaned.storage.files, 1);
  await assert.rejects(readFile(path.join(app.root, 'uploads', orphan.id, orphan.name)), { code: 'ENOENT' });
  assert.equal((await readFile(path.join(app.root, 'uploads', kept.id, kept.name))).length, 1024);
  assert.equal(await readFile(app.filename, 'utf8'), configBefore); assert.equal(await readFile(external, 'utf8'), '原始文件保留');
  await app.post('uploads/remove', { ids: [kept.id] });
  assert.equal((await app.get('storage')).storage.bytes, 0);
  assert(!JSON.stringify(cleaned).includes('PRIVATE'));
});

test('清理检查全部历史草稿，保留共享与相对路径附件，包括不在最近50项中的版本', async t => {
  const app = await fixture(t);
  const upload = (await app.post('upload', { name: '草稿证据.txt', data: 'eA==' })).upload;
  const draft = (await app.post('draft', { request: '问题', uploadIds: [upload.id] })).draft;
  const saved = JSON.parse(await readFile(path.join(app.root, 'drafts', `${draft.id}.json`), 'utf8'));
  saved.attachments = [path.join('..', 'uploads', upload.id, upload.name)];
  await writeFile(path.join(app.root, 'drafts', '000-旧版本.json'), JSON.stringify(saved));
  await rm(path.join(app.root, 'drafts', `${draft.id}.json`));
  for (let i = 0; i < 55; i++) await saveJson(path.join(app.root, 'drafts', `999-new-${i}.json`), { ...saved, attachments: [] });
  assert.equal((await app.get('state')).drafts.length, 50);
  const before = (await app.get('storage')).storage;
  assert(before.retainedBytes > 0); assert.equal(before.unusedBytes, 0);
  assert.equal((await app.post('storage/cleanup')).removedFiles, 0);
  await assert.rejects(app.post('uploads/remove', { ids: [upload.id] }), /仍被.*草稿引用/);
  assert.equal(await readFile(path.join(app.root, 'uploads', upload.id, upload.name), 'utf8'), 'x');
});

test('损坏草稿或目录中的符号链接会停止附件清理，不跟随外部文件', async t => {
  const app = await fixture(t);
  const upload = (await app.post('upload', { name: '未保存.txt', data: 'eA==' })).upload;
  const draft = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  const file = path.join(app.root, 'drafts', `${draft.id}.json`), original = await readFile(file, 'utf8');
  await writeFile(file, 'broken-json');
  assert.equal((await app.get('storage')).storage.blocked, true);
  await assert.rejects(app.post('storage/cleanup'), /已停止清理/);
  await assert.rejects(app.post('uploads/remove', { ids: [upload.id] }), /已停止清理/);
  assert.equal(await readFile(path.join(app.root, 'uploads', upload.id, upload.name), 'utf8'), 'x');
  await writeFile(file, original);
  if (process.platform !== 'win32') {
    const external = path.join(app.root, '外部.txt'); await writeFile(external, '保留');
    await symlink(external, path.join(app.root, 'uploads', upload.id, 'link.txt'));
    assert.equal((await app.get('storage')).storage.blocked, true);
    await assert.rejects(app.post('storage/cleanup'), /已停止清理/);
    assert.equal(await readFile(external, 'utf8'), '保留');
  }
});

test('删除整份草稿的所有历史与分支，回收独用附件，保护共享、待用附件、原文件和用量记录', async t => {
  const app = await fixture(t);
  const add = async name => (await app.post('upload', { name, data: 'eA==' })).upload;
  const unique = await add('独用.txt'), shared = await add('共享.txt'), pending = await add('待用.txt');
  const first = (await app.post('draft', { request: '需要删除', conversationId: 'delete-family', uploadIds: [unique.id, shared.id] })).draft;
  const next = (await app.post('revise', { id: first.id, instruction: '修改' })).draft;
  const branch = (await app.post('revise', { id: first.id, instruction: '分支' })).draft;
  const other = (await app.post('draft', { request: '保留草稿', uploadIds: [shared.id] })).draft;
  const originalFile = path.join(app.root, '原始文件.txt'); await writeFile(originalFile, '保留原文件');
  const saved = JSON.parse(await readFile(path.join(app.root, 'drafts', `${first.id}.json`), 'utf8'));
  for (let i = 0; i < 52; i++) await saveJson(path.join(app.root, 'drafts', `old-${i}.json`), { ...saved, revisionOf: `${first.id}.json`, attachments: [...saved.attachments, originalFile] });
  const usageBefore = await app.get('usage/delete-family'), configBefore = await readFile(app.filename, 'utf8');
  const seenBefore = app.seen.length;
  const result = await app.post('draft/delete', { id: next.id });
  assert.equal(result.rootId, first.rootId); assert.equal(result.deletedIds.length, 55); assert.equal(result.removedFiles, 1, JSON.stringify(result)); assert(result.freedBytes > 0);
  assert(result.deletedIds.includes(branch.id)); assert.equal(app.seen.length, seenBefore);
  assert.deepEqual((await app.get('state')).drafts.map(draft => draft.id), [other.id]);
  await assert.rejects(readFile(path.join(app.root, 'uploads', unique.id, unique.name)), { code: 'ENOENT' });
  for (const upload of [shared, pending]) assert.equal(await readFile(path.join(app.root, 'uploads', upload.id, upload.name), 'utf8'), 'x');
  assert.equal(await readFile(originalFile, 'utf8'), '保留原文件'); assert.equal(await readFile(app.filename, 'utf8'), configBefore);
  assert.deepEqual((await app.get('usage/delete-family')).conversation, usageBefore.conversation);
  await assert.rejects(readdir(path.join(app.root, 'conversations', first.rootId)), { code: 'ENOENT' });
  assert.deepEqual((await app.get(`history/${other.id}`)).messages.map(turn => turn.request), ['保留草稿']);
  await assert.rejects(app.post('revise', { id: first.id, instruction: '不能再改' }), { code: 'ENOENT' });
});

test('删除只移除当前对话，同项目同工单的独立对话及其附件仍可打开', async t => {
  const app = await fixture(t);
  const { upload } = await app.post('upload', { name: '共享.txt', data: 'eA==' });
  const first = (await app.post('draft', { request: '同一工单', uploadIds: [upload.id] })).draft;
  const next = (await app.post('revise', { id: first.id, instruction: '这份对话的修订' })).draft;
  const other = (await app.post('draft', { request: '同一工单', uploadIds: [upload.id] })).draft;
  const sent = await app.post('create', { id: next.id });
  const alsoSent = await app.post('create', { id: other.id });
  assert.equal(sent.issue.issueKey, alsoSent.issue.issueKey);
  assert.deepEqual(first.target, other.target);
  const callCount = app.seen.length;
  const result = await app.post('draft/delete', { id: next.id });
  assert.deepEqual(new Set(result.deletedIds), new Set([first.id, next.id]));
  assert.deepEqual((await app.get('state')).drafts.map(draft => [draft.id, draft.submission.issueKey]), [[other.id, alsoSent.issue.issueKey]]);
  assert.equal((await app.get(`history/${other.id}`)).messages[0].request, '同一工单');
  assert.equal(await readFile(path.join(app.root, 'uploads', upload.id, upload.name), 'utf8'), 'x');
  assert.equal(app.seen.length, callCount);
});

test('旧版独立对话共用编号时，只删除选中的版本链及其历史', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '删除这份', uploadIds: [] })).draft;
  const next = (await app.post('revise', { id: first.id, instruction: '将被删除的修改' })).draft;
  const other = (await app.post('draft', { request: '保留这份', uploadIds: [] })).draft;
  const otherNext = (await app.post('revise', { id: other.id, instruction: '应保留的修改' })).draft;
  const directory = path.join(app.root, 'conversations', first.rootId);
  const otherDirectory = path.join(app.root, 'conversations', other.rootId);
  for (const draft of [other, otherNext]) {
    const file = path.join(app.root, 'drafts', `${draft.id}.json`);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...saved, webRootId: first.rootId }));
    await rename(path.join(otherDirectory, `${draft.id}.json`), path.join(directory, `${draft.id}.json`));
  }
  const stopped = { request: '未完成的修改', baseId: first.id, createdAt: first.createdAt };
  await saveJson(path.join(directory, 'stopped.json'), stopped);

  const result = await app.post('draft/delete', { id: next.id });
  assert.deepEqual(new Set(result.deletedIds), new Set([first.id, next.id]));
  assert.equal(result.warning, undefined);
  assert.deepEqual(new Set(await readdir(directory)), new Set([`${other.id}.json`, `${otherNext.id}.json`]));
  assert.deepEqual((await app.get(`history/${otherNext.id}`)).messages.map(turn => turn.request), ['保留这份', '应保留的修改']);
  assert.deepEqual(new Set((await app.get('state')).drafts.map(draft => draft.id)), new Set([other.id, otherNext.id]));
  await app.post('draft/delete', { id: other.id });
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
});

test('对话编号仅大小写不同时，删除仍保留另一份历史', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '先创建的对话', conversationId: 'Shared-Root', uploadIds: [] })).draft;
  const other = (await app.post('draft', { request: '要保留的对话', conversationId: 'shared-root', uploadIds: [] })).draft;
  const result = await app.post('draft/delete', { id: first.id });
  assert.deepEqual(result.deletedIds, [first.id]);
  assert.equal(result.warning, undefined);
  assert.deepEqual(await readdir(path.join(app.root, 'conversations', other.rootId)), [`${other.id}.json`]);
  assert.deepEqual((await app.get(`history/${other.id}`)).messages.map(turn => turn.request), ['要保留的对话']);
});

test('共用目录的损坏记录会单独报告，其他已确认归属的记录仍会删除', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '删除这份', uploadIds: [] })).draft;
  const other = (await app.post('draft', { request: '保留这份', uploadIds: [] })).draft;
  const directory = path.join(app.root, 'conversations', first.rootId);
  const otherFile = path.join(app.root, 'drafts', `${other.id}.json`);
  const saved = JSON.parse(await readFile(otherFile, 'utf8'));
  await writeFile(otherFile, JSON.stringify({ ...saved, webRootId: first.rootId }));
  await rename(path.join(app.root, 'conversations', other.rootId, `${other.id}.json`), path.join(directory, `${other.id}.json`));
  const broken = '0-interrupted.json';
  await writeFile(path.join(directory, broken), '{invalid');
  const unfinished = { request: '未完成的修改', baseId: first.id, createdAt: first.createdAt };
  await saveJson(path.join(directory, 'stopped.json'), unfinished);

  const result = await app.post('draft/delete', { id: first.id });
  const pendingFiles = [`${first.rootId}/${broken}`];
  assert.match(result.warning, /对话记录清理未完成/);
  assert.deepEqual(result.pendingFiles, pendingFiles);
  assert.deepEqual(new Set(await readdir(directory)), new Set([broken, `${other.id}.json`]));
  assert.deepEqual(await app.post('history/cleanup'), { removed: 0, remaining: 1, pendingFiles });
  await writeFile(path.join(directory, broken), JSON.stringify(unfinished));
  assert.deepEqual(await app.post('history/cleanup'), { removed: 1, remaining: 0 });
  assert.deepEqual((await app.get(`history/${other.id}`)).messages.map(turn => turn.request), ['保留这份']);
  assert.deepEqual(await readdir(directory), [`${other.id}.json`]);
});

test('重复发送已保存的初稿请求时提示打开原草稿，不创建共享编号的对话', async t => {
  const app = await fixture(t);
  const body = { request: '已保存', uploadIds: [], conversationId: 'existing-chat' };
  const { draft } = await app.post('draft', body);
  const count = app.seen.length;
  await assert.rejects(app.post('draft', body), { status: 409, message: /已保存.*新建对话/ });
  assert.deepEqual((await app.get('state')).drafts.map(item => item.id), [draft.id]);
  assert.equal(app.seen.length, count);
});

test('草稿目录不可写时删除失败，对话和所有草稿版本保留', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '首轮', uploadIds: [] })).draft;
  const latest = (await app.post('revise', { id: first.id, instruction: '第二轮' })).draft;
  const directory = path.join(app.root, 'drafts');
  await chmod(directory, 0o500);
  try {
    await assert.rejects(app.post('draft/delete', { id: latest.id }), { code: 'EACCES' });
    assert.deepEqual((await app.get(`history/${latest.id}`)).messages.map(turn => turn.request), ['首轮', '第二轮']);
    assert.equal((await app.get('state')).drafts.length, 2);
  } finally { await chmod(directory, 0o700); }
  await app.post('draft/delete', { id: latest.id });
  assert.equal((await app.get('storage')).pendingHistoryCleanup, 0);
});

test('对话清理失败后可在重启时重试，仍有草稿的对话不会被清理', async t => {
  const app = await fixture(t);
  const draft = (await app.post('draft', { request: '要删除的对话', uploadIds: [] })).draft;
  const directory = path.join(app.root, 'conversations', draft.rootId);
  const draftFile = path.join(app.root, 'drafts', `${draft.id}.json`);
  const backup = await readFile(draftFile);
  await rename(directory, directory + '.backup');
  await writeFile(directory, '目录异常');
  const result = await app.post('draft/delete', { id: draft.id });
  assert.match(result.warning, /草稿已删除，但对话记录清理未完成/);
  assert.equal((await app.get('state')).drafts.length, 0);
  assert.equal(await readFile(directory, 'utf8'), '目录异常');

  const restored = await createWebApp({ filename: app.filename });
  t.after(() => restored.close());
  const cleanup = () => restored.dispatch('POST', '/api/history/cleanup');
  const storage = () => restored.dispatch('GET', '/api/storage');
  assert.equal((await storage()).pendingHistoryCleanup, 1);
  assert.deepEqual(await cleanup(), { removed: 0, remaining: 1 });
  await rm(directory);
  await rename(directory + '.backup', directory);
  await writeFile(draftFile, backup);
  assert.deepEqual(await cleanup(), { removed: 0, remaining: 1 });
  assert.equal((await restored.dispatch('GET', `/api/history/${draft.id}`)).messages.length, 1);
  await rm(draftFile);
  assert.deepEqual(await cleanup(), { removed: 1, remaining: 0 });
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
  assert.equal((await storage()).pendingHistoryCleanup, 0);
});

test('删除已提交或结果待确认的本地草稿保留提交锁，恢复旧稿也不能重复创建', async t => {
  for (const state of ['created', 'sending']) {
    const app = await fixture(t);
    const draft = (await app.post('draft', { request: '有提交记录', uploadIds: [] })).draft;
    const file = path.join(app.root, 'drafts', `${draft.id}.json`), before = await readFile(file, 'utf8');
    const receiptFile = path.join(app.root, 'drafts', `${draft.rootId}.json.submission.json`);
    if (state === 'created') await app.post('create', { id: draft.id });
    else await saveJson(receiptFile, { state: 'sending', summary: draft.summary });
    const receipt = await readFile(receiptFile, 'utf8'), seen = app.seen.length;
    await app.post('draft/delete', { id: draft.id });
    assert.equal(await readFile(receiptFile, 'utf8'), receipt); assert.equal(app.seen.length, seen);
    assert.equal((await app.get('state')).drafts.length, 0);
    await writeFile(file, before);
    await assert.rejects(app.post('create', { id: draft.id }), /已处理|结果未确认/);
    assert.equal(app.seen.length, seen);
  }
});

test('删除拒绝越界、预览中与并发操作；损坏或成环的版本在任何删除前停止', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const app = await fixture(t, { folder: async () => { await waiting; return app.root; }, preview: async (_draft, _config, { ask, signal }) => { try { await ask('确认已进入新建页', { signal }); } catch {} } });
  const first = (await app.post('draft', { request: '保留', uploadIds: [] })).draft;
  await assert.rejects(app.post('draft/delete', { id: '../config' }), /编号无效/);
  const working = app.post('folder');
  await assert.rejects(app.post('draft/delete', { id: first.id }), /上一项操作/);
  release(); await working;
  await app.post('preview', { id: first.id });
  await assert.rejects(app.post('draft/delete', { id: first.id }), /先关闭官网预览/);
  await app.post('preview/close');
  const broken = path.join(app.root, 'drafts', 'broken.json'); await writeFile(broken, 'bad-json');
  await assert.rejects(app.post('draft/delete', { id: first.id }), /版本无法检查/);
  const file = path.join(app.root, 'drafts', `${first.id}.json`), saved = JSON.parse(await readFile(file, 'utf8'));
  await rm(broken); await writeFile(file, JSON.stringify({ ...saved, revisionOf: file }));
  await assert.rejects(app.post('draft/delete', { id: first.id }), /关联成环/);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).summary, '保留');
});

test('旧版没有webRootId的草稿与分支可一起删除，不留下失效父版本关联', async t => {
  const app = await fixture(t);
  const first = (await app.post('draft', { request: '旧版本', uploadIds: [] })).draft;
  const next = (await app.post('revise', { id: first.id, instruction: '修改' })).draft;
  const branch = (await app.post('revise', { id: first.id, instruction: '分支' })).draft;
  for (const draft of [first, next, branch]) {
    const file = path.join(app.root, 'drafts', `${draft.id}.json`), saved = JSON.parse(await readFile(file, 'utf8'));
    delete saved.webRootId; await writeFile(file, JSON.stringify(saved));
  }
  const result = await app.post('draft/delete', { id: branch.id });
  assert.equal(result.deletedIds.length, 3); assert.equal(result.rootId, first.id);
  assert.equal((await app.get('state')).drafts.length, 0);
});

test('草稿删除成功但附件清理失败时记录附件范围，重启后只重试未被引用的目标附件', async t => {
  const app = await fixture(t);
  const add = async name => (await app.post('upload', { name, data: 'eA==' })).upload;
  const unique = await add('独用.txt'), shared = await add('共享.txt'), pending = await add('待用.txt');
  const uploadFile = ({ id, name }) => path.join(app.root, 'uploads', id, name);
  const draft = (await app.post('draft', { request: '删除', uploadIds: [unique.id, shared.id] })).draft;
  const unexpected = path.join(app.root, 'uploads', 'unexpected.txt');
  await writeFile(unexpected, '手工文件');
  const result = await app.post('draft/delete', { id: draft.id });
  assert.match(result.warning, /草稿已删除，但附件清理未完成/);
  assert.equal((await app.get('state')).drafts.length, 0);
  assert.equal(await readFile(uploadFile(unique), 'utf8'), 'x');
  assert.equal(await readFile(unexpected, 'utf8'), '手工文件');
  assert.equal((await app.get('storage')).pendingHistoryCleanup, 1);
  await app.post('draft', { request: '重试前引用共享附件', uploadIds: [shared.id] });
  await app.close();
  const restored = await createWebApp({ filename: app.filename });
  t.after(() => restored.close());
  const cleanup = () => restored.dispatch('POST', '/api/history/cleanup');
  assert.deepEqual(await cleanup(), { removed: 0, remaining: 1 });
  await rm(unexpected);
  assert.deepEqual(await cleanup(), { removed: 1, remaining: 0 });
  await assert.rejects(readFile(uploadFile(unique), 'utf8'), { code: 'ENOENT' });
  for (const upload of [shared, pending]) assert.equal(await readFile(uploadFile(upload), 'utf8'), 'x');
  assert.equal((await restored.dispatch('GET', '/api/storage')).pendingHistoryCleanup, 0);
});

test('已有未提交草稿显示和创建时清理模块空值尾巴，保留原文件和正文', async t => {
  const app = await fixture(t);
  const draft = (await app.post('draft', { request: '通用设置菜单权限显示不一致', uploadIds: [] })).draft;
  const file = path.join(app.root, 'drafts', `${draft.id}.json`), saved = JSON.parse(await readFile(file, 'utf8'));
  saved.summary += '/通用设置菜单/无';
  await writeFile(file, JSON.stringify(saved));
  const before = await readFile(file, 'utf8');
  const displayed = (await app.get('state')).drafts.find(item => item.id === draft.id);
  assert.equal(displayed.summary, draft.summary); assert.equal(displayed.description, draft.description);
  assert.equal(await readFile(file, 'utf8'), before);
  const created = await app.post('create', { id: draft.id });
  assert.equal(app.seen.find(item => item.route.endsWith('/issues')).body.get('summary'), draft.summary);
  assert.equal(created.draft.summary, draft.summary);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('网页分类来自项目列表，保存默认、给已有草稿切换与清除分类，保留所有版本和提交锁', async t => {
  const app = await fixture(t);
  assert.deepEqual((await app.get('categories')).categories.map(item => item.name), ['frontend', 'backend']);
  await app.post('category', { category: 'frontend' });
  assert.equal((await app.get('state')).config.category, 'frontend');
  const first = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  assert.equal(first.category, 'frontend'); assert.equal(first.summary, '【frontend】问题');
  const next = (await app.post('category', { id: first.id, category: 'backend' })).draft;
  assert.equal(next.rootId, first.rootId); assert.equal(next.summary, '【backend】问题'); assert.equal(next.description, first.description); assert.deepEqual(next.attachments, first.attachments);
  assert.equal((await app.get('state')).config.category, 'frontend');
  const revised = (await app.post('revise', { id: next.id, instruction: '改标题' })).draft;
  assert.equal(revised.category, 'backend'); assert.equal(revised.summary, '【backend】修改后标题');
  const cleared = (await app.post('category', { id: next.id, category: '' })).draft;
  assert.equal(cleared.category, undefined); assert.equal(cleared.summary, '问题');
  await assert.rejects(app.post('category', { id: first.id, category: 'invented' }), /不属于/);
  await app.post('create', { id: next.id });
  const post = app.seen.find(item => item.route.endsWith('/issues'));
  assert.deepEqual(post.body.getAll('categoryId[]'), ['42']);
  await assert.rejects(app.post('category', { id: first.id, category: 'frontend' }), /避免重复/);
  await assert.rejects(app.post('create', { id: cleared.id }), /已处理/);
  await app.post('project', { project: 'OTHER' });
  assert.equal((await app.get('state')).config.category, '');
});

test('手动编辑标题正文保存独立新版本，保留元数据、原稿和费用；预览创建使用编辑结果', async t => {
  const previews = [];
  const app = await fixture(t, { preview: async (draft, _config, { ask, signal }) => { previews.push(draft); try { await ask('确认已进入', { signal }); } catch {} } });
  await app.post('category', { category: 'frontend' });
  const { upload } = await app.post('upload', { name: '证据.txt', data: Buffer.from('evidence').toString('base64') });
  const first = (await app.post('draft', { request: '原标题', uploadIds: [upload.id], language: 'ja', startDate: '2027-01-04', dueDate: '2027-01-08', assignee: 'QA', notifiedUsers: ['Dev'] })).draft;
  const original = await readFile(path.join(app.root, 'drafts', `${first.id}.json`), 'utf8');
  const usage = await app.get(`usage/${first.rootId}`), calls = app.seen.length;
  const edit = { id: first.id, summary: '【Frontend】【frontend】手动标题', description: '\n## 自定义正文\n\n手动填写的内容。\n  保留缩进和末尾换行。\n' };
  const next = (await app.post('draft/edit', { ...edit, target: { project: 'OTHER' }, attachments: [], assignee: 'Other', unknowns: [] })).draft;
  assert.notEqual(next.id, first.id); assert.equal(next.rootId, first.rootId); assert.equal(next.revisionOf, first.id);
  assert.equal(next.summary, '【frontend】手动标题'); assert.equal(next.description, edit.description);
  for (const key of ['target', 'issueType', 'category', 'language', 'startDate', 'dueDate', 'assignee', 'notifiedUsers', 'unknowns', 'attachments', 'generationId']) assert.deepEqual(next[key], first[key]);
  assert.equal(app.seen.length, calls); assert.deepEqual(await app.get(`usage/${next.rootId}`), usage);
  assert.equal(await readFile(path.join(app.root, 'drafts', `${first.id}.json`), 'utf8'), original);
  assert.equal((await app.post('draft/edit', { id: next.id, summary: next.summary, description: next.description })).draft.id, next.id);
  assert.equal((await app.get('state')).drafts.length, 2);
  await app.post('preview', { id: next.id }); await app.get('preview');
  assert.equal(previews[0].summary, next.summary); assert.equal(previews[0].description, next.description);
  await assert.rejects(app.post('draft/edit', edit), /先关闭/);
  await app.post('preview/close'); await app.post('create', { id: next.id });
  const body = app.seen.find(item => item.route.endsWith('/issues')).body;
  assert.equal(body.get('summary'), next.summary); assert.equal(body.get('description'), next.description);
  for (const id of [first.id, next.id]) await assert.rejects(app.post('draft/edit', { ...edit, id }), /避免重复/);
});

test('手动编辑拒绝空内容、类型错误、标题超长与越界；失败保留原稿', async t => {
  const app = await fixture(t);
  const { draft } = await app.post('draft', { request: '原稿', uploadIds: [] });
  const edit = { id: draft.id, summary: draft.summary, description: draft.description };
  for (const fields of [{ summary: '' }, { summary: '  ' }, { summary: null }, { summary: 'a'.repeat(256) }, { description: '' }, { description: '\n  ' }, { description: {} }, { description: 'a'.repeat(40001) }, { id: '../config' }]) {
    await assert.rejects(app.post('draft/edit', { ...edit, ...fields }));
  }
  await app.post('category', { category: 'frontend' });
  const categorized = (await app.post('draft', { request: '分类草稿', uploadIds: [] })).draft;
  await assert.rejects(app.post('draft/edit', { ...edit, id: categorized.id, summary: 'a'.repeat(255) }), /255/);
  assert.equal((await app.get('state')).drafts.length, 2);
  assert.equal((await app.get('state')).drafts.find(item => item.id === draft.id).description, draft.description);
});

test('手动编辑可在默认项目已切换时离线保存，结果不明或损坏回执仍锁定全部版本', async t => {
  const app = await fixture(t);
  const { draft } = await app.post('draft', { request: '原稿', uploadIds: [] });
  await app.post('project', { project: 'OTHER' });
  await writeFile(app.filename, '{}');
  const calls = app.seen.length;
  const edit = { id: draft.id, summary: '人工调整', description: '自定义结构，无需模型或新项目模板。' };
  const next = (await app.post('draft/edit', edit)).draft;
  assert.deepEqual(next.target, draft.target); assert.equal(app.seen.length, calls);
  const receipt = path.join(app.root, 'drafts', `${draft.rootId}.json.submission.json`);
  for (const data of ['{"state":"unknown"}', 'invalid-json']) {
    await writeFile(receipt, data);
    for (const id of [draft.id, next.id]) await assert.rejects(app.post('draft/edit', { ...edit, id }), /避免重复/);
  }
});

test('网页日期及人员默认值、保存新版本、清空与修改保留；预览和创建沿用保存值', async t => {
  const previews = [];
  const app = await fixture(t, { preview: async (draft, _config, { ask, signal }) => { previews.push(draft); try { await ask('确认已进入', { signal }); } catch {} } });
  const users = await app.get('users'); assert.deepEqual(users.users, [{ id: 63, name: 'QA' }, { id: 64, name: 'Dev' }]);
  const defaults = (await app.get('state')).defaults;
  assert(defaults.dueDate > defaults.startDate); assert.equal(new Date(defaults.dueDate + 'T12:00:00').getDay(), 5);
  const first = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  assert.equal(first.startDate, defaults.startDate); assert.equal(first.dueDate, defaults.dueDate); assert.equal(first.assignee, undefined); assert.deepEqual(first.notifiedUsers, []);
  const fields = { startDate: '2027-01-04', dueDate: '2027-01-08', assignee: 'QA', notifiedUsers: ['QA', 'Dev'] };
  const next = (await app.post('fields', { id: first.id, ...fields })).draft;
  assert.equal(next.rootId, first.rootId); assert.equal(next.description, first.description); assert.deepEqual(next.attachments, first.attachments);
  assert.equal(app.seen.filter(item => item.route.endsWith('/responses')).length, 1);
  const revised = (await app.post('revise', { id: next.id, instruction: '改标题' })).draft;
  for (const key of Object.keys(fields)) assert.deepEqual(revised[key], fields[key]);
  const cleared = (await app.post('fields', { id: next.id, ...fields, assignee: '', notifiedUsers: [] })).draft;
  assert.equal(cleared.assignee, undefined); assert.deepEqual(cleared.notifiedUsers, []);
  await assert.rejects(app.post('fields', { id: next.id, ...fields, dueDate: '2027-01-01' }), /早于/);
  await assert.rejects(app.post('fields', { id: next.id, ...fields, notifiedUsers: ['Removed'] }), /不存在/);
  await app.post('preview', { id: revised.id }); await app.get('preview');
  for (const key of Object.keys(fields)) assert.deepEqual(previews[0][key], fields[key]);
  await assert.rejects(app.post('fields', { id: revised.id, ...fields }), /先关闭/);
  await app.post('preview/close'); await app.post('create', { id: revised.id });
  const body = app.seen.find(item => item.route.endsWith('/issues')).body;
  assert.equal(body.get('startDate'), fields.startDate); assert.equal(body.get('dueDate'), fields.dueDate); assert.equal(body.get('assigneeId'), '63'); assert.deepEqual(body.getAll('notifiedUserId[]'), ['63', '64']);
  await assert.rejects(app.post('fields', { id: first.id, ...fields }), /避免重复/);
});

test('网页图片与其他附件在拟稿、修改及创建之间保持一致，模型遗漏图片引用时仍自动补齐', async t => {
  const app = await fixture(t);
  const image = (await app.post('upload', { name: '页面截图.png', data: Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'), image: true })).upload;
  const pdf = (await app.post('upload', { name: '说明.pdf', data: Buffer.from('%PDF-1.4').toString('base64'), image: false })).upload;
  const { draft } = await app.post('draft', { request: '带截图的问题', uploadIds: [image.id, pdf.id] });
  assert(draft.description.includes('![image][页面截图.png]\n\n## 期待'));
  const next = (await app.post('revise', { id: draft.id, instruction: '缩短标题' })).draft;
  assert.equal(next.description, draft.description);
  assert.deepEqual(next.attachments, [{ name: '页面截图.png' }, { name: '说明.pdf' }]);
  await app.post('create', { id: next.id });
  const post = app.seen.find(item => item.route.endsWith('/issues'));
  assert.equal(post.body.get('description'), next.description);
  assert.deepEqual(post.body.getAll('attachmentId[]'), ['9', '9']);
  assert.deepEqual(app.seen.filter(item => item.route.endsWith('/attachment')).map(item => item.body.get('file').name), ['页面截图.png', '说明.pdf']);
  const model = app.seen.find(item => item.route.endsWith('/responses'));
  assert.equal(JSON.parse(model.body).input[0].content.filter(item => item.type === 'input_image').length, 1);
  assert(!model.body.includes('%PDF-1.4'));
});

test('复核已有截图时重传可读图片，保留附件顺序及源码工具', async t => {
  const app = await fixture(t);
  const upload = async (name, data, image = false) => (await app.post('upload', { name, data: data.toString('base64'), image })).upload.id;
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  const uploadIds = [await upload('说明.pdf', Buffer.from('%PDF-1.4')), await upload('展开.png', png, true),
    await upload('动画.gif', Buffer.from('GIF89a')), await upload('收起.png', png, true)];
  const first = (await app.post('draft', { request: '菜单异常', uploadIds })).draft;
  const { draft } = await app.post('draft/edit', { id: first.id, summary: first.summary, description: first.description,
    files: [2, 0, 3, 1].map(index => ({ index })) });
  assert.deepEqual(draft.screenshotReview, { reason: null });
  const lastCall = () => JSON.parse(app.seen.filter(call => call.route.endsWith('/responses')).at(-1).body);

  await app.post('revise', { id: draft.id, instruction: '缩短标题' });
  assert.equal(lastCall().input[0].content.length, 1);

  await app.post('config/repo', { repo: app.root });
  const revised = (await app.post('revise', { id: draft.id, instruction: '根据代码重新核对现象', reviewScreenshots: true })).draft;
  assert.deepEqual(revised.attachments, draft.attachments);
  const payload = lastCall();
  assert(payload.tools.some(tool => tool.name === 'read_file'));
  assert.match(payload.instructions, /修正与截图明确冲突的状态或描述/);
  assert.match(payload.instructions, /直接证据足以解释现象时，立即输出/);
  const [report, ...images] = payload.input[0].content;
  assert.deepEqual(JSON.parse(report.text).images.map(({ name, sentToModel }) => [name, sentToModel]), [
    ['展开.png', true], ['动画.gif', false], ['收起.png', true],
  ]);
  assert.deepEqual(images.map(image => image.image_url), Array(2).fill(`data:image/png;base64,${png.toString('base64')}`));
});

test('截图复核的数量和总大小在进入生成及记录对话前校验', async t => {
  const app = await fixture(t);
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  const upload = async (name, data, image = false) => (await app.post('upload', { name, data: data.toString('base64'), image })).upload;
  const pdf = await upload('说明.pdf', Buffer.from('%PDF-1.4'));
  const first = (await app.post('draft', { request: '菜单异常', uploadIds: [pdf.id] })).draft;
  const images = [];
  for (let i = 0; i < 6; i++) images.push(await upload(`截图${i}.png`, png, true));
  const edit = async files => (await app.post('draft/edit', { id: first.id, summary: first.summary, description: first.description,
    files: [{ index: 0 }, ...files.map(({ id }) => ({ id }))] })).draft;
  const tooMany = await edit(images);
  const review = id => app.post('revise', { id, instruction: '根据源码核对截图', reviewScreenshots: true });
  const modelCalls = app.seen.filter(call => call.route.endsWith('/responses')).length;
  const history = await app.get(`history/${first.id}`);
  const manyHistory = await app.get(`history/${tooMany.id}`);
  assert.equal(first.screenshotReview, undefined);
  assert.match(tooMany.screenshotReview.reason, /最多 5 张/);
  await assert.rejects(review(first.id), /没有可供模型复核/);
  await assert.rejects(review(tooMany.id), /最多 5 张/);
  assert.deepEqual(await app.get(`history/${tooMany.id}`), manyHistory);

  const two = await edit(images.slice(0, 2));
  const twoHistory = await app.get(`history/${two.id}`);
  const imagePath = ({ id, name }) => path.join(app.root, 'uploads', id, name);
  const half = 5 * 1024 * 1024;
  await Promise.all(images.slice(0, 2).map(image => truncate(imagePath(image), half)));
  const saved = async () => (await app.get(`drafts/${two.id}`)).draft;
  assert.deepEqual((await saved()).screenshotReview, { reason: null });
  await truncate(imagePath(images[1]), half + 1);
  assert.match((await saved()).screenshotReview.reason, /合计最多 10 MiB/);
  await assert.rejects(review(two.id), /合计最多 10 MiB/);
  assert.equal(app.seen.filter(call => call.route.endsWith('/responses')).length, modelCalls);
  assert.deepEqual(await app.get(`history/${first.id}`), history);
  assert.deepEqual(await app.get(`history/${two.id}`), twoHistory);

  const ordinary = (await app.post('revise', { id: two.id, instruction: '只改标题' })).draft;
  assert.deepEqual(ordinary.attachments, two.attachments);
});

test('手动将图片移到对应正文段落后，预览与创建保留位置、图片说明及其他附件', async t => {
  const previews = [];
  const app = await fixture(t, { preview: async (draft, _config, { ask, signal }) => { previews.push(draft); try { await ask('确认新建页', { signal }); } catch {} } });
  const image = (await app.post('upload', { name: '页面截图.png', data: Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'), image: true })).upload;
  const pdf = (await app.post('upload', { name: '说明.pdf', data: Buffer.from('%PDF-1.4').toString('base64') })).upload;
  const { draft: first } = await app.post('draft', { request: '菜单异常', uploadIds: [image.id, pdf.id] });
  const description = '## 現状\n菜单折叠与展开的权限显示不一致。\n\n## 期待\n应显示相同菜单，对照画面如下：\n\n![对照画面][页面截图.png]\n\n验收时分别检查两种状态。';
  const { draft } = await app.post('draft/edit', { id: first.id, summary: first.summary, description });
  assert.equal(draft.description, description);
  assert.equal(app.seen.filter(item => item.route.endsWith('/responses')).length, 1);
  await app.post('preview', { id: draft.id }); await app.get('preview');
  assert.equal(previews[0].description, description);
  await app.post('preview/close'); await app.post('create', { id: draft.id });
  assert.equal(app.seen.find(item => item.route.endsWith('/issues')).body.get('description'), description);
  assert.deepEqual(app.seen.filter(item => item.route.endsWith('/attachment')).map(item => item.body.get('file').name), ['页面截图.png', '说明.pdf']);
  assert.equal((description.match(/页面截图\.png/g) || []).length, 1);
});

test('草稿附件可离线替换、移除和添加，正文位置和旧版本保留', async t => {
  const app = await fixture(t);
  const upload = async (name, image = true) => (await app.post('upload', {
    name, image, data: (image ? Buffer.from([137,80,78,71,13,10,26,10]) : Buffer.from('document')).toString('base64'),
  })).upload.id;
  const first = (await app.post('draft', { request: '附件维护', uploadIds: [await upload('旧图.png'), await upload('移除.png'), await upload('保留.pdf', false)] })).draft;
  const replacement = await upload('替换图.png'), added = await upload('新增图.png');
  const edit = { id: first.id, summary: first.summary,
    description: '## 現状\n这里新增对照。\n\n## 期待\n预期如下。\n![对照][旧图.png]\n\n![删除][移除.png]\n\n```md\n![示例][移除.png]\n```',
    files: [{ id: replacement, replaces: 0 }, { index: 2 }, { id: added }] };
  const calls = app.seen.length;
  await writeFile(app.filename, '{}');
  await assert.rejects(app.post('draft/edit', { ...edit, files: [{ index: 0 }, { id: replacement, replaces: 0 }] }), /附件位置无效/);
  const { draft } = await app.post('draft/edit', edit);
  assert.equal(app.seen.length, calls);
  assert.equal(draft.revisionOf, first.id);
  assert.deepEqual(draft.attachments.map(file => file.name), ['替换图.png', '保留.pdf', '新增图.png']);
  assert.match(draft.description, /新增图\.png\]\n\n## 期待\n预期如下。\n!\[对照\]\[替换图\.png\]/);
  assert.doesNotMatch(draft.description, /旧图\.png|!\[删除\]/);
  assert.match(draft.description, /```md\n!\[示例\]\[移除\.png\]\n```/);
  assert.deepEqual((await app.get('state')).drafts.find(item => item.id === first.id), first);
  await app.post('storage/cleanup');
  assert.equal((await app.get('storage')).storage.unusedBytes, 0);
});

test('选择 AI 补写时只发送新增截图，手动标题和选定附件随新版本保存', async t => {
  const app = await fixture(t);
  const upload = async name => (await app.post('upload', {
    name, image: true, data: Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'),
  })).upload.id;
  const first = (await app.post('draft', { request: '附件维护', uploadIds: [await upload('保留.png')] })).draft;
  const screenshot = await upload('新增.png');
  const note = (await app.post('upload', { name: '说明.txt', data: Buffer.from('文档').toString('base64') })).upload.id;
  const request = { id: first.id, instruction: '根据新截图补充正文', edit: { summary: '手动修改的标题', description: first.description,
    files: [{ index: 0 }, { id: note }, { id: screenshot }] } };
  await app.post('config/repo', { repo: app.root });
  await assert.rejects(app.post('revise', { ...request, edit: { ...request.edit, files: [{ index: 0 }, { id: note }] } }), /1 至 5 张/);
  assert.equal((await app.get('state')).drafts.length, 1);
  const { draft } = await app.post('revise', request);
  assert.equal(draft.summary, '手动修改的标题');
  assert.equal(draft.revisionOf, first.id);
  assert.deepEqual(draft.attachments.map(file => file.name), ['保留.png', '说明.txt', '新增.png']);
  assert.match(draft.description, /!\[image\]\[新增\.png\]/);
  const modelRequest = JSON.parse(app.seen.filter(call => call.route.endsWith('/responses')).at(-1).body);
  assert.equal(modelRequest.tools, undefined);
  const content = modelRequest.input[0].content;
  assert.equal(content.filter(part => part.type === 'input_image').length, 1);
  assert.deepEqual(JSON.parse(content[0].text).images.map(image => [image.name, image.sentToModel]), [['新增.png', true], ['保留.png', false]]);
});

test('项目分别保存代码目录，切换后生成与修改草稿沿用目标项目配置', async t => {
  const app = await fixture(t);
  const origin = 'https://fixture.backlog.com';
  const firstRepo = path.join(app.root, 'demo-source'), otherRepo = path.join(app.root, 'other-source');
  await mkdir(firstRepo);
  await mkdir(otherRepo);
  await writeFile(path.join(firstRepo, 'demo.js'), 'export const source = "DEMO";');
  await writeFile(path.join(otherRepo, 'other.js'), 'export const source = "OTHER";');
  const legacy = JSON.parse(await readFile(app.filename, 'utf8'));
  await writeFile(app.filename, JSON.stringify({ ...legacy, repo: './demo-source' }));
  const lastTools = () => JSON.parse(app.seen.filter(call => call.route.endsWith('/responses')).at(-1).body).tools;
  assert.equal((await app.get('state')).config.repo, firstRepo);
  const { draft } = await app.post('draft', { request: '项目一的问题', uploadIds: [] });
  assert(lastTools()?.some(tool => tool.name === 'read_file'));

  assert.equal((await app.post('project', { project: 'OTHER' })).config.repo, '');
  await assert.rejects(app.post('config/repo', { repo: firstRepo, project: 'DEMO', origin }), /项目已切换/);
  await app.post('draft', { request: '项目二的问题', uploadIds: [] });
  assert.equal(lastTools(), undefined);
  await assert.rejects(app.post('revise', { id: draft.id, instruction: '请检查代码' }), /切回草稿对应/);
  assert.equal((await app.post('config/repo', { repo: otherRepo, project: 'OTHER', origin })).config.repo, await realpath(otherRepo));

  assert.equal((await app.post('project', { project: 'DEMO' })).config.repo, firstRepo);
  assert.equal((await app.post('revise', { id: draft.id, instruction: '请检查代码' })).draft.target.project, 'DEMO');
  assert(lastTools()?.some(tool => tool.name === 'read_file'));
  await app.post('config/repo', { repo: '', project: 'DEMO', origin });
  assert.equal((await app.get('state')).config.repo, '');
  assert.equal((await app.post('project', { project: 'OTHER' })).config.repo, await realpath(otherRepo));
});

test('independent repo and API configuration keeps credentials out of state', async t => {
  const app = await fixture(t);
  await app.post('config/repo', { repo: app.root });
  assert.equal((await app.get('state')).config.repo, await import('node:fs/promises').then(fs => fs.realpath(app.root)));
  await app.post('config/repo', { repo: '' });
  await app.post('config/api', { key: 'sk-proj-WEB_PRIVATE_KEY', provider: 'openai' });
  assert.equal((await app.get('state')).config.provider, 'openai');
  assert(!JSON.stringify(await app.get('state')).includes('WEB_PRIVATE_KEY'));
  const count = app.seen.length;
  await assert.rejects(app.post('config/api', { key: 'sk-proj-fixture' }), /请选择/);
  await assert.rejects(app.post('config/api', { key: 'sk-or-v1-fixture', provider: 'auto' }), /请选择/);
  assert.equal(app.seen.length, count);
  const explicit = await app.post('config/api', { key: 'sk-or-v1-FIXTURE', provider: 'openai' });
  assert.equal(explicit.config.provider, 'openai');
  assert.equal(app.seen.at(-1).route, '/v1/models');
  assert.equal(app.seen.at(-1).headers.Authorization, 'Bearer sk-or-v1-FIXTURE');
});

test('web API settings route preset and custom keys to their selected endpoints', async t => {
  const calls = [];
  const app = await fixture(t, { noTemplate: true, fetchImpl: async (url, options) => {
    const address = new URL(url);
    if (address.origin === 'https://fixture.backlog.com') {
      return json(address.pathname.endsWith('/issueTypes') ? [{ name: 'Task' }] : { projectKey: 'DEMO', textFormattingRule: 'markdown' });
    }
    calls.push(address.href);
    if (address.href === 'https://api.deepseek.com/models') {
      assert.equal(options.headers.Authorization, 'Bearer preset-fixture-secret');
      return json({ data: [{ id: 'fixture-model' }] });
    }
    assert.equal(address.href, 'https://gateway.example.test/api/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer sk-or-v1-custom-fixture-secret');
    assert.equal(JSON.parse(options.body).model, 'team/model');
    return json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: '测试', description: '正文', unknowns: [] }) } }] });
  } });
  const preset = await app.post('config/api', { provider: 'deepseek', key: 'preset-fixture-secret' });
  assert.equal(preset.config.provider, 'deepseek');
  assert(preset.config.modelProviders.some(provider => provider.id === 'deepseek'));
  await assert.rejects(app.post('config/api', { provider: 'custom', key: 'unused', baseUrl: 'https://gateway.example.test/v1?apiKey=bad', model: 'team/model' }), /不能含凭据/);
  const custom = await app.post('config/api', { provider: 'custom', key: 'sk-or-v1-custom-fixture-secret', baseUrl: 'https://gateway.example.test/api/v1/', protocol: 'chat-completions', model: 'team/model' });
  assert.equal(custom.config.model, 'team/model');
  assert.equal(custom.config.protocol, 'chat-completions');
  assert(!JSON.stringify(custom).includes('fixture-secret'));
  assert.deepEqual(calls, ['https://api.deepseek.com/models']);
  const { draft } = await app.post('draft', { request: '测试', uploadIds: [] });
  assert.equal(draft.description, '正文');
  assert.equal(calls.at(-1), 'https://gateway.example.test/api/v1/chat/completions');
});

test('Claude preset lists models and generates a draft with the configured workspace', async t => {
  const workspaceId = 'wrkspc_fixture123';
  const app = await fixture(t, { noTemplate: true, fetchImpl: async (url, options) => {
    const address = new URL(url);
    if (address.origin === 'https://fixture.backlog.com') {
      return json(address.pathname.endsWith('/issueTypes') ? [{ name: 'Task' }] : { projectKey: 'DEMO', textFormattingRule: 'markdown' });
    }
    assert.equal(address.origin, 'https://api.anthropic.com');
    assert.equal(options.headers.Authorization, 'Bearer claude-fixture-key');
    assert.equal(options.headers['anthropic-workspace-id'], workspaceId);
    if (options.method === 'GET') {
      assert.equal(address.pathname, '/v1/models');
      assert.equal(address.searchParams.get('limit'), '1000');
      assert(options.headers['anthropic-version']);
      return json({ data: [{ id: 'claude-fixture-model' }], has_more: false });
    }
    assert.equal(address.pathname, '/v1/chat/completions');
    assert.equal(JSON.parse(options.body).model, 'claude-fixture-model');
    return json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: '测试', description: '正文', unknowns: [] }) } }] });
  } });
  const { config } = await app.post('config/api', { provider: 'anthropic', key: 'claude-fixture-key', workspaceId });
  assert.equal(config.provider, 'anthropic');
  assert(config.modelProviders.some(provider => provider.id === 'anthropic'));
  assert(!JSON.stringify(config).includes('claude-fixture-key'));
  assert.deepEqual((await app.get('models')).models, ['claude-fixture-model']);
  await app.post('model', { model: 'claude-fixture-model' });
  assert.equal((await app.post('draft', { request: '测试', uploadIds: [] })).draft.description, '正文');
});

test('saving Backlog retains a reachable selected project and first setup chooses an accessible project', async t => {
  const app = await fixture(t, { fetchImpl: async () => json([{ projectKey: 'OTHER', name: 'Other' }, { projectKey: 'DEMO', name: 'Demo' }]) });
  const first = await app.post('config/backlog', { origin: 'https://fixture.backlog.com', key: '' });
  assert.equal(first.config.project, 'DEMO');
  const saved = JSON.parse(await readFile(app.filename, 'utf8'));
  saved.backlog.project = '';
  await writeFile(app.filename, JSON.stringify(saved));
  const initial = await app.post('config/backlog', { origin: 'https://fixture.backlog.com', key: '' });
  assert.equal(initial.config.project, 'OTHER');
  assert.equal(initial.projects.length, 2);
});

test('preview login prompt is acknowledged in web UI, creation is blocked until preview closes', async t => {
  const app = await fixture(t, { preview: async (_draft, _config, { ask, log, signal }) => {
    try { await ask('确认已进入新建页', { signal }); log('已填入官网新建表单'); await ask('按回车关闭预览', { signal }); }
    catch { /* Simulate browser closed. */ }
  } });
  const draft = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  assert.equal((await app.post('preview', { id: draft.id })).preview.state, 'waiting');
  await assert.rejects(app.post('create', { id: draft.id }), /先关闭/);
  await assert.rejects(app.post('revise', { id: draft.id, instruction: '改为日文', language: 'ja' }), /先关闭官网预览/);
  await app.post('preview/continue');
  assert.equal((await app.get('preview')).preview.state, 'ready');
  await assert.rejects(app.post('preview/continue'), /没有等待/);
  assert.equal((await app.post('preview/close')).preview.state, 'closed');
  assert.equal((await app.post('create', { id: draft.id })).issue.issueKey, 'DEMO-51');
});

test('short web mutations retain the shared lock', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const app = await fixture(t, { folder: async () => { await waiting; return '/fixture'; } });
  const pending = app.post('folder');
  await assert.rejects(app.post('config/repo', { repo: '' }), /上一项操作/);
  release(); await pending;
});

test('两份草稿并行生成，停止、上下文和附件保护分别按任务处理', { timeout: 5000 }, async t => {
  const bothStarted = Promise.withResolvers();
  const waiting = new Map();
  const response = report => json({ output: [{ type: 'message', content: [{ type: 'output_text',
    text: JSON.stringify({ summary: report, description: '## 現状\n现有问题。\n\n## 期待\n显示正常。', unknowns: [] }) }] }] });
  const app = await fixture(t, { fetchImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/issueTypes')) return json([{ name: 'Task', templateDescription: '## 現状\n\n## 期待' }]);
    if (!route.endsWith('/responses')) return json({ projectKey: 'DEMO', textFormattingRule: 'markdown' });
    const payload = JSON.parse(JSON.parse(options.body).input[0].content[0].text);
    if (payload.report === '原始描述') return response(payload.report);
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      waiting.set(payload.report, { payload, release: () => resolve(response(payload.report)) });
      if (waiting.size === 2) bothStarted.resolve();
    });
  } });
  const first = (await app.post('draft', { request: '原始描述', uploadIds: [] })).draft;
  const { upload } = await app.post('upload', { name: '第二份附件.txt', data: 'eA==' });
  const { upload: orphan } = await app.post('upload', { name: '未使用.txt', data: 'eA==' });
  const revise = app.post('revise', { id: first.id, instruction: '停止这份修改', generationId: 'run-a' });
  const stopped = assert.rejects(revise, /生成已停止/);
  const body = { request: '第二份独立问题', uploadIds: [upload.id], conversationId: 'chat-b', generationId: 'run-b' };
  const second = app.post('draft', body);
  await bothStarted.promise;
  const { generations } = await app.get('state');
  const resumedA = generations.find(job => job.id === 'run-a');
  const resumedB = generations.find(job => job.id === 'run-b');
  assert.equal(resumedA.baseId, first.id);
  assert.equal(resumedA.rootId, first.rootId);
  assert.equal(resumedB.rootId, 'chat-b');
  assert.deepEqual(resumedB.uploads, [upload]);
  assert.equal(resumedB.request, body.request);
  assert.equal((await app.get('activity/run-a')).running, true);
  assert.equal((await app.get('activity/run-b')).running, true);
  assert.deepEqual(waiting.get('停止这份修改').payload.conversation, { originalReport: '原始描述', recentRequests: [] });
  assert.equal(waiting.get(body.request).payload.previousDraft, undefined);
  await assert.rejects(app.post('generation/stop'), { status: 409 });
  await assert.rejects(app.post('draft', { request: '第三份', uploadIds: [] }), /最多同时生成 2 份/);
  await assert.rejects(app.post('draft/delete', { id: first.id }), /这份对话正在生成/);
  await assert.rejects(app.post('create', { id: first.id }), /这份对话正在生成/);
  await assert.rejects(app.post('uploads/remove', { ids: [upload.id] }), /正在用于生成/);
  assert.equal((await app.post('storage/cleanup')).removedFiles, 1);
  await assert.rejects(readFile(path.join(app.root, 'uploads', orphan.id, orphan.name)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(app.root, 'uploads', upload.id, upload.name), 'utf8'), 'x');

  assert.deepEqual(await app.post('generation/stop', { id: 'run-a' }), { stopping: true });
  await stopped;
  assert.equal((await app.get('activity/run-a')).activity.state, 'cancelled');
  assert.equal((await app.get('activity/run-a')).running, false);
  assert.equal((await app.get(`drafts/${resumedA.resultId}`)).draft, null);
  assert.equal((await app.get('activity/run-b')).activity.state, 'running');
  await assert.rejects(app.post('draft', { ...body, generationId: 'duplicate' }), /这份对话正在生成/);
  waiting.get(body.request).release();
  const { draft } = await second;
  assert.equal(draft.rootId, 'chat-b');
  assert.equal(draft.generationId, 'run-b');
  assert.equal(resumedB.resultId, draft.id);
  assert.deepEqual((await app.get(`drafts/${resumedB.resultId}`)).draft, draft);
  assert.deepEqual((await app.get('state')).generations, []);
  assert.deepEqual(draft.attachments, [{ name: upload.name }]);
  assert.deepEqual((await app.get(`history/${draft.id}`)).messages.map(turn => turn.request), [body.request]);
  assert.deepEqual((await app.get(`history/${first.id}`)).messages.map(turn => turn.request), ['原始描述', '停止这份修改']);
  assert.equal((await app.get('activity/run-b')).activity.state, 'complete');
});

test('网页生成详情在等待中可读，失败费用计入同一对话，恢复和字段编辑不重复计费', async t => {
  let release, started, bad = true;
  const gate = new Promise(resolve => { release = resolve; }), beginning = new Promise(resolve => { started = resolve; });
  const app = await fixture(t, { fetchImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/issueTypes')) return json([{ name: 'Task', templateDescription: '## 現状\n\n## 期待' }]);
    if (options.method === 'POST') {
      started(); await gate;
      return json({ usage: { input_tokens: 10, output_tokens: 5, cost: bad ? 0.001 : 0.002 }, output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: '服务商返回的摘要' }], encrypted_content: 'HIDDEN' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: '测试工单', description: `## 現状\n${bad ? '报告称，' : ''}菜单显示异常。\n\n## 期待\n显示一致。`, unknowns: [] }) }] }] });
    }
    return json({ projectKey: 'DEMO', textFormattingRule: 'markdown' });
  } });
  const c = JSON.parse(await readFile(app.filename, 'utf8')); c.model.baseUrl = 'https://openrouter.ai/api/v1'; await writeFile(app.filename, JSON.stringify(c));
  const pending = app.post('draft', { request: '测试', uploadIds: [], conversationId: 'same-chat' });
  const rejected = assert.rejects(pending, /转述开头/);
  await beginning;
  const running = (await app.get('activity')).activity; assert.equal(running.state, 'running'); assert.equal(running.usage.missingCost, 1);
  release(); await rejected;
  assert.equal((await app.get('activity')).activity.state, 'error');
  assert.equal((await app.get('usage/same-chat')).conversation.costUsd, 0.001);
  bad = false;
  const result = await app.post('draft', { request: '测试', uploadIds: [], conversationId: 'same-chat' });
  assert.equal(result.draft.rootId, 'same-chat');
  const saved = (await app.get(`activity/${result.draft.generationId}`)).activity;
  assert.equal(saved.thoughts[0].text, '服务商返回的摘要'); assert(!JSON.stringify(saved).includes('HIDDEN'));
  assert.equal((await app.get('usage/same-chat')).conversation.costUsd, 0.003);
  await app.post('fields', { id: result.draft.id, startDate: '2026-11-06', dueDate: '2026-11-13', notifiedUsers: [] });
  assert.equal((await app.get('usage/same-chat')).conversation.requests, 2);
  const restored = await createWebApp({ filename: app.filename, env: { OPENAI_API_KEY: 'MODEL_PRIVATE' } });
  try { assert.equal((await restored.dispatch('GET', '/api/usage/same-chat')).conversation.costUsd, 0.003); }
  finally { await restored.close(); }
  assert(!JSON.stringify([await app.get('activity'), await app.get('usage/same-chat')]).includes('PRIVATE'));
});

test('生成忙碌时仍可停止，原稿保留、未知用量不记零，停止后可继续修改', async t => {
  let block = false, started;
  let sent;
  const beginning = new Promise(resolve => { started = resolve; });
  const app = await fixture(t, { fetchImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/issueTypes')) return json([{ name: 'Task', templateDescription: '## 現状\n\n## 期待' }]);
    if (options.method === 'POST') {
      sent = JSON.parse(JSON.parse(options.body).input[0].content[0].text);
      if (block) { started(); return new Promise((_resolve, reject) => { options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }); }); }
      return json({ usage: { input_tokens: 10, output_tokens: 5 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: '保留原稿', description: '## 現状\n菜单异常。\n\n## 期待\n显示一致。', unknowns: [] }) }] }] });
    }
    return json({ projectKey: 'DEMO', textFormattingRule: 'markdown' });
  } });
  assert.equal((await app.post('generation/stop')).stopping, false);
  const first = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  block = true;
  const pending = app.post('revise', { id: first.id, instruction: '调查源码' });
  const stopped = assert.rejects(pending, /生成已停止，已有草稿保留/);
  await beginning;
  assert.equal((await app.post('generation/stop')).stopping, true);
  await stopped;
  assert.equal((await app.get('activity')).activity.state, 'cancelled');
  assert.deepEqual((await app.get(`history/${first.id}`)).messages.map(turn => [turn.request, turn.draftId]), [['问题', first.id], ['调查源码', undefined]]);
  assert.deepEqual((await app.get('state')).drafts.map(draft => draft.id), [first.id]);
  const usage = (await app.get(`usage/${first.rootId}`)).conversation;
  assert.equal(usage.requests, 2); assert.equal(usage.totalTokens, 15); assert.equal(usage.missingTokens, 1);
  assert.equal((await app.post('generation/stop')).stopping, false);
  block = false;
  const next = (await app.post('revise', { id: first.id, instruction: '只改标题' })).draft;
  assert.deepEqual(sent.conversation, { originalReport: '问题', recentRequests: [] });
  assert.equal(next.rootId, first.rootId); assert.equal((await app.get('activity')).activity.state, 'complete');
});

test('网页超时重试状态与费用独立记录，成功或失败均保留原稿且不重复保存半成品', async t => {
  let calls = 0, release, markRetry;
  const retryStarted = new Promise(resolve => { markRetry = resolve; });
  const result = () => json({ usage: { input_tokens: 10, output_tokens: 5 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: '测试草稿', description: '## 現状\n菜单异常。\n\n## 期待\n显示一致。', unknowns: [] }) }] }] });
  const app = await fixture(t, { fetchImpl: async (url, options) => {
    if (new URL(url).pathname.endsWith('/issueTypes')) return json([{ name: 'Task', templateDescription: '## 現状\n\n## 期待' }]);
    if (new URL(url).pathname.endsWith('/responses')) {
      if (++calls === 1) return result();
      if (calls === 3) return { ok: true, json: () => new Promise((resolve, reject) => {
        release = () => resolve(result().json()); markRetry();
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }) };
      return { ok: true, json: async () => { throw new DOMException('PRIVATE', 'TimeoutError'); } };
    }
    return json({ projectKey: 'DEMO', textFormattingRule: 'markdown' });
  } });
  const first = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  const original = await readFile(path.join(app.root, 'drafts', `${first.id}.json`), 'utf8');
  const revising = app.post('revise', { id: first.id, instruction: '补充说明' });
  await retryStarted;
  const active = (await app.get('activity')).activity;
  assert.equal(active.state, 'running'); assert.equal(active.retrying, true);
  assert(active.events.some(event => event.text.startsWith('连接超时，正在重试')));
  assert.equal((await app.get('state')).drafts.length, 1);
  const inProgress = (await app.get(`usage/${first.rootId}`)).conversation;
  assert.equal(inProgress.requests, 3); assert.equal(inProgress.missingTokens, 2);
  release();
  const next = (await revising).draft;
  assert.equal(next.rootId, first.rootId); assert.notEqual(next.id, first.id);
  assert.equal((await app.get('activity')).activity.retrying, false);
  const usage = (await app.get(`usage/${first.rootId}`)).conversation;
  assert.equal(usage.requests, 3); assert.equal(usage.missingTokens, 1); assert.equal(usage.totalTokens, 30);
  await assert.rejects(app.post('revise', { id: next.id, instruction: '再修改' }), /连接超时.*重试一次/);
  const failed = (await app.get('activity')).activity;
  assert.equal(failed.state, 'error'); assert.equal(failed.retrying, false); assert.equal(failed.usage.requests, 2);
  assert.equal((await app.get('state')).drafts.length, 2); assert.equal(calls, 5);
  assert.equal(await readFile(path.join(app.root, 'drafts', `${first.id}.json`), 'utf8'), original);
});

test('preview startup retains the mutation lock until its session is registered', async t => {
  const app = await fixture(t, { preview: async (_draft, _config, { ask, signal }) => { try { await ask('确认新建页', { signal }); } catch {} } });
  const draft = (await app.post('draft', { request: '问题', uploadIds: [] })).draft;
  const opening = app.post('preview', { id: draft.id });
  await assert.rejects(app.post('create', { id: draft.id }), /上一项操作|先关闭/);
  await opening;
  await assert.rejects(app.post('preview', { id: draft.id }), /已有官网预览/);
  await app.post('preview/close');
  assert(!app.seen.some(item => item.route.endsWith('/issues')));
});

test('本地文档和评论附带的文档只提供所选片段，校验原票摘要，不上传文档或在修订时重发', async t => {
  const input = 'DEMO-77', bytes = Buffer.from('%PDF-1.5');
  const app = await fixture(t, { issueSource(route) {
    if (route.endsWith('/comments/42')) return json({ id: 42, issueId: 77, projectId: 3, content: '请参考文件',
      changeLog: [{ field: 'attachment', attachmentInfo: { id: 8 } }] });
    if (route.endsWith('/attachments/8')) return new Response(bytes);
    return json({ ...backendTicket, issueKey: input, projectId: 3, id: 77,
      attachments: [{ id: 8, name: '规格.pdf', size: bytes.length }] });
  } });
  const { digest } = await app.post('reference', { sourceOrigin, input, kind: 'attachment', id: 8 });
  const dataUrl = 'data:image/jpeg;base64,' + Buffer.from([255, 216, 255, 217]).toString('base64');
  const documents = [{ name: '集計.xlsx', size: 150, parts: [{ label: '表1 A1', text: '月別件数' }] }];
  const sourceAttachments = [{ key: input, id: 8, name: '规格.pdf', commentId: 42, digest,
    parts: [{ label: '第 2 页', dataUrl }, { label: '第 3 页', text: '所选文档片段' }] }];
  const request = { sourceOrigin, uploadIds: [], documents, sourceAttachments, relatedIssue: input };
  const { draft } = await app.post('draft', request);
  const sent = () => JSON.parse(app.seen.filter(item => item.route.endsWith('/responses')).at(-1).body).input[0].content;
  const refs = JSON.parse(sent()[0].text).references;
  assert.match(refs.material, /本地文档 集計.xlsx · 表1 A1\n月別件数/);
  assert.match(refs.material, /规格.pdf · 第 3 页.*#comment-42.*\n所选文档片段/);
  assert.doesNotMatch(refs.material, /请参考文件|data:image/);
  assert.equal(refs.sourceImages[0].name, '规格.pdf · 第 2 页');
  assert.equal(sent()[1].image_url, dataUrl);
  assert.deepEqual(draft.attachments, []);
  await app.post('revise', { id: draft.id, instruction: '核对资料', reuseReferences: true });
  assert.doesNotMatch(JSON.stringify(sent()), /所选文档片段|月別件数|data:image/);
  bytes[6]++;
  await assert.rejects(app.post('draft', request), /附件已变更/);
  await assert.rejects(app.post('draft', { uploadIds: [], documents: [{ ...documents[0],
    parts: [{ label: '伪造图像', dataUrl: 'https://invalid.example/image' }] }] }), /无效的文档画面/);
  assert.equal(app.seen.filter(item => item.route.endsWith('/responses')).length, 2);
  await app.post('draft', { uploadIds: [], documents });
  assert.match(JSON.parse(sent()[0].text).references.material, /月別件数/);
});
