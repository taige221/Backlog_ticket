import assert from 'node:assert/strict';
import { withBrowser } from './browser-fixture.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const files = n => Array.from({ length: n }, (_, i) => ({ name: 'state-' + (i + 1) + '.png', mimeType: 'image/png', buffer: png }));
const respond = content => Response.json({ choices: [{ finish_reason: 'stop', message: {
  role: 'assistant', content: JSON.stringify(content),
} }] });
const question = '是否隐藏行内重试？';
const answer = '隐藏错误行的重试，保留底部提交。';
const sample = {
  summary: 'CSV 返回及重试', description: '允许进入下一步。\n![image][state-3.png]\n\n' + question +
    '\n\n返回时文件消失。', unknowns: [question],
  review: [
    { anchor: '允许进入下一步。', ids: ['image:state-1.png', 'image:state-3.png'] },
    { anchor: question, ids: ['image:state-3.png', 'image:state-7.png'], question, suggestion: answer },
  ],
};

await withBrowser({}, async ({ f, p, L, ready, go, saved, val, layout }) => {
  const clicks = (root, name) => root.getByRole('button', { name, exact: true }).click();
  const provider = f.provider;
  const requests = [];
  let attempts = 0, draft = sample;
  provider.overrides.set('model', body => {
    if (body.model === 'sample/vision') {
      attempts++;
      if (attempts === 6) return new Response(null, { status: 503 });
      return respond({ text: '步骤 ' + attempts });
    }
    requests.push(JSON.parse(body.messages[1].content[0].text));
    return respond(draft);
  });
  await L('issue-type').selectOption('1');
  await L('request').fill('CSV 报错后仍然能继续');
  await L('file-input').setInputFiles(files(10));
  await L('file-input').setInputFiles(files(1));
  assert.match(await L('feedback-text').innerText(), /10 张/);
  const list = L('files');
  assert.equal(await list.locator('li').count(), 10);
  for (const row of [7,8,9]) await list.locator('li').nth(row).getByLabel('发送给 AI').uncheck();
  await list.locator('.shot-actions summary').first().click();
  await list.getByLabel('图 1 操作或标注说明').fill('红箭头指文件行');
  await list.getByLabel(/图 1 问题分组/).fill('错误, 重试');
  await clicks(list, '下移图 1');
  await list.getByRole('button', { name: '对比' }).first().click();
  await p.getByLabel('对照截图').selectOption('2');
  assert.equal(await p.locator('.shot-viewer img').nth(1).getAttribute('alt'), 'state-3.png');
  await p.setViewportSize({ width: 375, height: 812 });
  const switcher = p.locator('.shot-viewer .shot-switch');
  const top = (await switcher.boundingBox()).y;
  await clicks(p.locator('.shot-viewer'), '切换至图 3');
  assert.equal((await switcher.boundingBox()).y, top);
  assert.equal(await p.locator('.shot-viewer img:visible').getAttribute('alt'), 'state-3.png');
  await p.keyboard.press('Escape');
  await p.setViewportSize({ width: 1350, height: 800 });
  await go('generate');
  assert.equal(attempts, 6);
  assert.equal(requests.length, 0);
  assert.match(await L('send-scope').innerText(), /复用 5 张/);
  await clicks(L('send-problem'), '重试并继续');
  await ready();
  await saved();
  assert.equal(attempts, 8);
  assert.deepEqual(requests[0].images.map(i => i.name), [2,1,3,4,5,6,7].map(i => 'state-' + i + '.png'));
  assert.equal(requests[0].images[1].note, '红箭头指文件行');
  assert.equal(requests[0].images[1].group, '错误, 重试');
  assert.doesNotMatch(JSON.stringify(requests), /state-8|state-9|state-10|data:image/);
  const review = L('unknowns');
  assert.equal(await review.getByRole('button', {name:/图 3 ·/}).count(), 2);
  await review.getByRole('button', {name:/图 3 ·/}).last().click();
  assert.equal(await p.locator('.shot-viewer img').getAttribute('alt'), 'state-3.png');
  await p.keyboard.press('Escape');
  await go('preview-view');
  assert.equal(await L('preview').locator('.dr-inline').count(), 2);
  for (const key of ['Enter', 'Space']) {
    await L('preview').locator('.ticket-image img').press(key);
    assert.equal(await p.locator('.shot-viewer[open] img').count(), 1);
    await p.keyboard.press('Escape');
  }
  await clicks(L('preview').locator('.dr-inline').first(), '图 3');
  assert.equal(await p.locator('.shot-viewer img').getAttribute('alt'), 'state-3.png');
  await p.keyboard.press('Escape');
  await go('source-view');
  await clicks(review, '采用建议');
  assert.equal(await val('draft-body'), sample.description);
  await clicks(review, '应用到正文');
  assert.equal(await val('draft-body'), sample.description.replace(question, answer));
  await saved();
  await p.reload();
  await ready();
  await clicks(review, '撤销');
  await clicks(review, '确认撤销');
  assert.equal(await val('draft-body'), sample.description);
  await clicks(list, '移除 state-3.png');
  await L('file-input').setInputFiles([files(3)[2]]);
  assert.match(await list.innerText(), /state-3-2\.png/);
  assert.match(await review.innerText(), /资料已移除/);
  assert.equal(await review.getByRole('button', { name: /state-3/ }).count(), 0);
  await L('draft-body').fill('我手动改过的结论。');
  assert.match(await review.innerText(), /待重新核对/);
  await p.setViewportSize({ width: 390, height: 844 });
  await layout();
  await p.setViewportSize({ width: 1350, height: 800 });
  console.log('PASS ordered screenshots, retry sixth image, consent, grouping, comparison, references, persistent decisions');

  await go('new-draft');
  await L('issue-type').selectOption('1');
  const issue = { issueKey: 'A-77', projectId: 101, summary: '候选检索', description:
    '独立 query 参数 typeKbn。资料见 docs/old.md。', attachments: files(7).map(({ name }, i) => ({ id: i+1, name, size: png.length })) };
  provider.overrides.set('sources', url => {
    if (url.pathname.endsWith('/A-77')) return Response.json(issue);
    if (url.pathname.includes('/A-77/attachments/')) return new Response(png);
  });
  await L('related').fill('A-77');
  await go('read-reference');
  const panel = L('reference');
  await panel.locator('summary').first().click();
  for (const row of await panel.locator('.source-item').all()) {
    await clicks(row, '读取附件');
    await ready();
    await row.getByLabel('发送给 AI').check();
    await ready();
  }
  assert.equal(await panel.locator('input:checked').count(), 7);
  await L('file-input').setInputFiles(files(4));
  assert.equal(await list.locator('li').count(), 0);
  draft = { summary: '旧方案配合', description: '检索 typeKbn。\n\n手改段落。', unknowns: [],
    review: [{ anchor: '检索 typeKbn。', ids: ['file:4'] }] };
  const before = attempts;
  await go('generate');
  await saved();
  assert.equal(attempts, before + 7);
  assert.equal(requests.at(-1).images.length, 0);
  assert.match(requests.at(-1).references.material, /附件 ID 7/);
  await clicks(review, '原票图 · state-4.png');
  assert.equal(await p.locator('.shot-viewer img').getAttribute('alt'), 'state-4.png');
  await p.keyboard.press('Escape');
  assert.equal(await list.locator('li').count(), 0);
  console.log('PASS seven original-ticket pictures without copying into the new upload list');

  issue.description = '独立 query 参数 optionId。候选接口不再读取此前方案的 typeKbn。11 个选项对应关系见 docs/schema.md。';
  await L('instruction').fill('按新方案更新');
  await L('reuse').check();
  const prior = provider.modelCalls.length;
  await go('generate');
  assert.equal(provider.modelCalls.length, prior);
  assert.match(await L('feedback-text').innerText(), /未发送/);
  await clicks(panel, '查看方案变更');
  const delta = p.getByRole('dialog', { name: '查看方案变更' });
  assert.match(await delta.innerText(), /old\.md/);
  assert.match(await delta.innerText(), /草稿中需核对的内容[\s\S]*检索 typeKbn/);
  assert.match(await delta.innerText(), /optionId/);
  await clicks(delta, '关闭');
  const doc = L('documents');
  const select = (name, text) => doc.locator('input[type=file]').setInputFiles({
    name, mimeType:'text/markdown', buffer:Buffer.from(text) });
  const old = '| 选择 | typeKbn |\n|---|---|\n| 旧值 | OLD_TYPE |';
  await select('old.md', old);
  await ready();
  await doc.locator('input[type=checkbox]').check();
  await go('generate');
  assert.equal(provider.modelCalls.length, prior);
  assert.match(await L('feedback-text').innerText(), /对照表仍使用/);
  await doc.locator('input[type=checkbox]').uncheck();
  await go('generate');
  await saved();
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /OLD_TYPE/);
  assert.match(await L('review-warnings').innerText(), /11 个选项/);
  const table = '| 选择 | optionId |\n|---|---|\n' + Array.from({length:11}, (_,i) => '| 选项' + i + ' | SAMPLE_' + i + ' |').join('\n');
  await select('options.md', table);
  await ready();
  await doc.locator('input[type=checkbox]').last().check();
  draft = { summary: '新方案配合', description: '检索 optionId。\n\n机器改写。\n\n' + table,
    unknowns: [], review: [{ anchor: '检索 optionId。', ids: ['issue:A-77', 'doc:options.md · 全文'] }] };
  await L('reuse').check();
  await L('instruction').fill('对照接口文档');
  await L('generate').click();
  const compare = p.getByRole('dialog', { name: '查看变更' });
  await compare.waitFor();
  await compare.locator('.dr-revision').filter({hasText:'机器改写。'}).locator('input').uncheck();
  await clicks(compare, '应用所选变更');
  await saved();
  assert.match(await val('draft-body'), /手改段落/);
  assert.doesNotMatch(await val('draft-body'), /机器改写/);
  assert.match(await val('draft-body'), /SAMPLE_10/);
  assert.match(requests.at(-1).references.material, /SAMPLE_10/);
  assert.doesNotMatch(requests.at(-1).references.material, /OLD_TYPE/);
  await clicks(review, 'options.md · 全文');
  assert.match(await review.innerText(), /SAMPLE_10/);
  assert.equal(await L('review-warnings').isVisible(), false);
  console.log('PASS refresh before paid calls, document conflicts, opt-in mapping, evidence and selective revision');

  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('request').fill('整理候选条件');
  const savedText = '人工指定的条件。';
  const sendRevision = async () => { await L('generate').click(); await compare.waitFor(); };
  const cancel = async () => { await clicks(compare, '取消'); await ready(); };
  draft = { summary: '检查', description: '原稿。', unknowns: [] };
  await go('generate');
  await L('draft-body').fill(savedText);
  await L('instruction').fill('润色');
  draft.description = '';
  await go('generate');
  assert.equal(await val('draft-body'), savedText);
  draft.description = '模型修改的条件。';
  await sendRevision();
  await cancel();
  await sendRevision();
  await cancel();
  assert.equal(await val('draft-body'), savedText);
  await go('save-version');
  await p.reload();
  await ready();
  await sendRevision();
  await clicks(compare, '应用所选变更');
  await saved();
  assert.equal(await val('draft-body'), draft.description);
  console.log('PASS manual edit protection survives model failure, cancellation, retry, explicit save and reload');

  await go('new-draft');
  await L('issue-type').selectOption('1');
  const tickets = new Map([['A-77', '使用 oldId 检索。'], ['A-78', '第二张票。']]);
  const reads = [];
  const comment = { issueId: 77, projectId: 101, id: 23, content: '首次决定', changeLog: [] };
  provider.overrides.set('sources', url => {
    if (url.pathname.endsWith('/A-77/comments/23')) return Response.json(comment);
    const key = url.pathname.split('/').at(-1);
    if (tickets.has(key)) {
      reads.push(key);
      return Response.json({ id: Number(key.slice(2)), issueKey: key, projectId: 101, summary: '检索', description: tickets.get(key), attachments: [] });
    }
  });
  const oldText = tickets.get('A-77');
  draft = { summary: '检索条件', description: oldText, unknowns: [], review: [{ anchor: oldText, ids: ['issue:A-77'] }] };
  await L('related').fill('A-77');
  await go('generate');
  await saved();
  tickets.set('A-77', '必须改为 newId。');
  await L('reuse').check();
  await L('instruction').fill('综合两张票');
  await L('related').fill('A-78');
  const beforeAppend = provider.modelCalls.length;
  await go('generate');
  assert.deepEqual(reads, ['A-77', 'A-77', 'A-78']);
  assert.equal(provider.modelCalls.length, beforeAppend);
  assert.match(await L('feedback-text').innerText(), /A-77.*未发送/);
  draft = { summary: '新检索条件', description: '使用 newId 检索。', unknowns: [],
    review: [{ anchor: '使用 newId 检索。', ids: ['issue:A-77'] }] };
  await sendRevision();
  assert.deepEqual(requests.at(-1).references.issues.map(row => row.description), [...tickets.values()]);
  await compare.locator('.dr-revision').filter({hasText: oldText}).locator('input').uncheck();
  await clicks(compare, '应用所选变更');
  await saved();
  assert.equal(await val('draft-title'), draft.summary);
  assert.equal(await val('draft-body'), oldText);
  await p.reload();
  await ready();
  assert.match(await review.innerText(), /依据已更新.*待重新核对/);
  assert.equal(await review.getByRole('button', { name: 'A-77' }).count(), 0);
  await go('preview-view');
  assert.equal(await L('preview').locator('.dr-inline').count(), 0);
  console.log('PASS appending a ticket rechecks existing sources, retained paragraph never cites the new version');

  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77#comment-23');
  draft = { summary: '已有决定', description: '按所选评论执行。', unknowns: [],
    review: [{ anchor: '按所选评论执行。', ids: ['comment:23'] }] };
  await go('generate');
  await saved();
  await p.reload();
  await ready();
  await L('instruction').fill('补充其他工单');
  await L('reuse').check();
  await L('related').fill('A-78');
  comment.content = '修改后的决定';
  const beforeComment = provider.modelCalls.length;
  await go('generate');
  assert.equal(provider.modelCalls.length, beforeComment);
  assert.match(await L('feedback-text').innerText(), /评论 #23 已更新/);
  draft = { summary: '更新决定', description: '按新评论执行。', unknowns: [] };
  await sendRevision();
  assert.match(requests.at(-1).references.material, /修改后的决定/);
  assert.doesNotMatch(requests.at(-1).references.material, /首次决定/);
  await cancel();
  console.log('PASS adding a ticket also rechecks previously selected comments before any paid call');

  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77');
  const api = 'GET /api/records?optionId=ABC', pending = '未选择时是否跳过请求？';
  draft = { summary: '请求', description: '校验后允许提交。\n\n' + api, unknowns: [question, pending],
    review: [{ anchor: '允许提交。', ids: ['issue:A-77'], question, suggestion: '禁止提交。' },
      { anchor: api, ids: ['issue:A-77'], question: pending }] };
  await go('generate');
  await saved();
  await clicks(review, '采用建议');
  assert.match(await review.innerText(), /校验后禁止提交。/);
  await clicks(review, '取消');
  await L('draft-body').fill('校验后不允许提交。\n\n' + api);
  assert.match(await review.innerText(), /待重新核对/);
  assert.equal(await review.getByRole('button', {name: '采用建议'}).count(), 0);
  await clicks(review, '保留待确认');
  await clicks(review, '应用到正文');
  assert.equal(await val('draft-body'), '校验后不允许提交。\n\n' + api + ' ' + pending);
  console.log('PASS contextual suggestion preview, protected negation and real question retained for query URLs');

  await go('new-draft');
  const portrait = await p.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 1800;
    return canvas.toDataURL().split(',')[1];
  });
  const pictures = files(2);
  pictures[0].buffer = Buffer.from(portrait, 'base64');
  await L('file-input').setInputFiles(pictures);
  await list.locator('.shot-actions summary').first().click();
  await list.getByLabel('图 1 操作或标注说明').fill('检查上传后的提示。'.repeat(50));
  await list.getByRole('button', { name: '对比' }).first().click();
  const viewer = p.locator('dialog.shot-viewer');
  await viewer.locator('img').first().evaluate(image => image.decode());
  const scrollToEnd = el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0;
  };
  for (const [width, height] of [[1470, 755], [667, 320], [375, 750]]) {
    await p.setViewportSize({ width, height });
    const close = viewer.getByRole('button', { name: '关闭' });
    const position = await close.boundingBox();
    const panel = viewer.locator('section').first();
    const frame = panel.locator('div');
    assert.ok(await frame.evaluate(el => el.clientHeight > 0 && el.scrollHeight === el.clientHeight));
    assert.ok(await panel.locator('small').evaluate(scrollToEnd));
    await clicks(panel, '原始尺寸');
    assert.ok(await frame.evaluate(scrollToEnd));
    assert.ok(await viewer.evaluate(el => el.scrollHeight === el.clientHeight && el.scrollWidth === el.clientWidth));
    assert.deepEqual(await close.boundingBox(), position);
    await clicks(panel, '适合窗口');
  }
  await clicks(viewer, '查看单张');
  assert.ok(await viewer.evaluate(el => el.scrollHeight === el.clientHeight));
  await clicks(viewer, '关闭');
  console.log('PASS screenshot controls stay visible when scrolling long notes and full-size images');
});
