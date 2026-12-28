// Exercise the deployed entrypoint and Worker protocol with synthetic OAuth,
// Backlog, source snapshots and model responses. No real accounts or writes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { withBrowser, reopenDraft } from './browser-fixture.mjs';
import { origin, backlog } from './fixture.mjs';

const respond = (value, tool) => Response.json({
  usage: { total_tokens: 20, cost: 0.001 },
  choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant',
    ...(tool ? { tool_calls: [{ id: tool, type: 'function',
      function: { name: tool, arguments: JSON.stringify(value) } }] } : { content: value.text ?? JSON.stringify(value) }),
  } }],
});
const draft = { summary: '导出数据不完整', description: '导出文件中缺少其他页面的数据。', unknowns: [] };
const question = '导出 CSV 后为什么只有第一页的数据？';

async function openPreview({ L, saved }) {
  await L('issue-type').selectOption('1');
  await L('draft-title').fill(draft.summary);
  await L('draft-body').fill(draft.description);
  await saved();
  await L('submit-preview').click();
  await L('confirm-create').waitFor();
}

test('fresh previews use server time even with a fast browser clock', () => withBrowser({ create: true }, async args => {
  const { f, p, L } = args;
  await p.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 75 * 60000;
  });
  await openPreview(args);
  await L('confirm-create').click();
  await L('submission-status').getByText('此草稿已关联工单').or(p.locator('#submission-error:visible')).waitFor();
  assert.equal(await L('submission-error').isVisible(), false, await L('submission-error').textContent());
  assert.equal(f.provider.calls.filter(op => op === 'create').length, 1);
}));

test('stale manual review discards old confirmation and can renew without retyping', () =>
  withBrowser({ create: true }, async args => {
    const { f, p, L, ready } = args;
    await openPreview(args);
    await L('dismiss-submit').click();
    // Simulate a tokenless receipt left behind by an older tab beside this preview.
    await p.evaluate(async () => {
      const name = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A')).name;
      await new Promise((resolve, reject) => {
        const op = indexedDB.open(name);
        op.onerror = () => reject(op.error);
        op.onsuccess = () => {
          const tx = op.result.transaction('settings', 'readwrite');
          tx.objectStore('settings').put({ state: 'pending', at: Date.now(), recovered: true },
            'receipt.' + document.querySelector('#draft-picker').value);
          tx.oncomplete = () => { op.result.close(); resolve(); };
          tx.onabort = () => reject(tx.error);
        };
      });
    });
    await p.reload();
    await ready();
    const date = new Date().toISOString();
    f.provider.overrides.set('sources', () => Response.json({ ...draft, id: 88, issueKey: 'A-88',
      projectId: 101, created: date, updated: date, createdUser: { id: 1, name: '测试成员' }, attachments: [] }));
    await L('check-receipt').click();
    await L('reconcile-key').fill('A-88');
    await L('read-candidate').click();
    await L('link-issue').waitFor();
    // Expiring the preview invalidates the same permit as waiting ten minutes.
    await f.db.prepare("UPDATE submissions SET cleanup=0 WHERE phase='preview'").run();
    await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
    await L('link-issue').click();
    await L('submission-error').waitFor();
    assert.equal(await L('link-issue').isVisible(), false);
    await L('renew-receipt').click();
    await L('renew-receipt').waitFor({ state: 'hidden' });
    assert.equal(await L('reconcile-key').inputValue(), 'A-88');
    assert.equal(await L('link-issue').isVisible(), false);
    await L('read-candidate').click();
    await L('link-issue').waitFor();
    assert.match(await L('submission-candidate').innerText(), /无法比对.*标题、正文、附件/);
    assert.doesNotMatch(await L('submission-candidate').innerText(), /以下差异/);
    await L('link-issue').click();
    await L('submission-status').getByText(/A-88/).waitFor();
    assert.ok(!f.provider.calls.includes('create'));
  }));

const screenshot = { name: '导出.png', mimeType: 'image/png', buffer: Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') };

test('new visits start in chat while editor reload, old drafts, images and history survive', () =>
  withBrowser({ chat: true, create: true }, async ({ f, ctx, p, L, val, saved, ready, layout }) => {
    await L('chat-message').waitFor();
    assert.equal(await L('chat-source').isVisible(), false);
    await L('chat-direct').click();
    await L('editor').waitFor();
    await L('draft-title').fill('CSV 导出条件');
    await L('draft-body').fill('导出范围');
    await L('draft-body').selectText();
    await p.locator('[data-format="bold"]').click();
    assert.equal(await val('draft-body'), '**导出范围**');
    await L('file-input').setInputFiles(screenshot);
    await L('ticket-images').getByText(screenshot.name).waitFor();
    await L('save-version').click();
    await saved();
    const draftId = await val('draft-picker');
    await L('draft-body').fill('补充验收条件');
    await L('save-version').click();
    await saved();
    await p.reload();
    await L('editor[aria-busy="false"]').waitFor();
    assert.equal(await val('draft-picker'), draftId);
    assert.equal(await val('draft-body'), '补充验收条件');
    // A second tab shares IndexedDB, but must not inherit the direct editor.
    const fresh = await ctx.newPage();
    fresh.setDefaultTimeout(7000);
    await fresh.goto(origin);
    await fresh.locator('#chat-message').waitFor();
    assert.equal(await fresh.locator('#editor').isVisible(), false);
    await fresh.locator('#search-drafts').click();
    const search = fresh.locator('#chat-draft-search');
    await search.fill('不存在');
    await fresh.getByText('没有匹配的草稿').waitFor();
    await search.press('Escape');
    await fresh.locator('#chat-modal').waitFor({ state: 'hidden' });
    await fresh.locator('#chat-drafts').click();
    await search.fill('csv');
    await fresh.locator('[data-draft="' + draftId + '"]').click();
    await fresh.locator('#editor[aria-busy="false"]').waitFor();
    assert.equal(await fresh.locator('#draft-title').inputValue(), 'CSV 导出条件');
    assert.equal(await fresh.locator('#version option').count(), 3);
    await fresh.locator('#version').selectOption({ index: 2 });
    await fresh.waitForFunction(() => document.querySelector('#draft-body').value === '**导出范围**');
    await fresh.locator('#ticket-images [data-picture]').click();
    await fresh.locator('.shot-viewer').waitFor();
    await fresh.keyboard.press('Escape');
    await fresh.close();
    await p.bringToFront();
    await ready();
    await p.keyboard.press('Control+k');
    await L('draft-search').fill('csv');
    await L('draft-list').getByText('CSV 导出条件').waitFor();
    await p.keyboard.press('Escape');
    await L('draft-dialog').waitFor({ state: 'hidden' });
    await L('ticket-images').getByRole('button', { name: '从工单移除 ' + screenshot.name }).click();
    assert.equal(await L('files').locator('li').count(), 0);
    assert.equal(await L('submission-files').locator('input').count(), 0);
    await saved();
    await p.setViewportSize({ width: 390, height: 844 });
    await L('open-chat').click();
    await L('chat-message').waitFor();
    await layout();
    await L('chat-direct').click();
    await L('draft-title').waitFor();
    assert.equal(await val('draft-title'), '');
    await layout();
    await L('browse-drafts').click();
    await L('draft-list').getByText('CSV 导出条件').click();
    await L('editor[aria-busy="false"]').waitFor();
    assert.equal(await val('draft-picker'), draftId);
    assert.equal(await val('draft-body'), '补充验收条件');
    assert.equal(await L('version').locator('option').count(), 3);
    assert.equal(f.provider.modelCalls.length, 0);
    assert.equal(f.provider.calls.includes('create'), false);
  }));

for (const vision of [false, true]) test('direct generation rechecks the draft after queueing, before paid ' +
  (vision ? 'recognition' : 'generation'), () =>
  withBrowser({}, async ({ f, ctx, p, L, saved, val, ready }) => {
    await L('request').fill(question);
    if (vision) await L('file-input').setInputFiles(screenshot);
    await saved();
    const peer = await ctx.newPage();
    peer.setDefaultTimeout(10000);
    await peer.goto(p.url());
    await reopenDraft(peer, await val('draft-picker'));
    await peer.locator('#editor[aria-busy="false"]').waitFor();
    assert.equal(await peer.locator('#draft-picker').inputValue(), await val('draft-picker'));
    const queued = Promise.withResolvers(), resume = Promise.withResolvers();
    await p.route('**/alpha/queue', async route => {
      queued.resolve();
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await p.bringToFront();
      await L('generate').click();
      await Promise.race([queued.promise, L('stop-ai').waitFor({ state: 'hidden' })
        .then(() => assert.fail('Ended before reaching queue'))]);
      await peer.locator('#request').fill('改成只导出筛选后的数据');
      await peer.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本机');
    } finally { resume.resolve(); }
    await L('stop-ai').waitFor({ state: 'hidden' });
    await ready();
    assert.match(await L('feedback-text').textContent(), /其他标签页/);
    assert.equal(await L('send-problem').isVisible(), false);
    assert.doesNotMatch(await L('feedback-text').textContent(), /取消勾选|未能读取/);
    assert.equal(f.provider.modelCalls.length, 0);
    await peer.reload();
    await peer.locator('#editor[aria-busy="false"]').waitFor();
    assert.equal(await peer.locator('#request').inputValue(), '改成只导出筛选后的数据');
  }));

test('queue failures and account limits do not suggest replacing a valid screenshot', () =>
  withBrowser({}, async ({ f, p, L, go, saved }) => {
    await L('request').fill(question);
    await L('file-input').setInputFiles(screenshot);
    await saved();
    for (const [path, denied] of [['queue', true], ['queue', false], ['analyze', true]]) {
      await p.route('**/alpha/' + path, route => denied ?
        route.fulfill({ status: 429 }) : route.abort('internetdisconnected'), { times: 1 });
      await go('generate');
      const message = await L('feedback-text').textContent();
      assert.match(message, denied ? /调用上限/ : /连接中断/);
      assert.doesNotMatch(message, /取消勾选|未能读取/);
      assert.equal(await L('send-problem').isVisible(), false);
      assert.equal(f.provider.modelCalls.length, 0);
    }
  }));

async function sourceFixture(f) {
  const body = 'export function exportRows() { return visibleRecords; }';
  const digest = createHash('sha256').update(body).digest('hex');
  await syncRepositories(f.db, 'alpha', [{ id: 'web', label: '界面', purpose: '导出',
    sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64), daily: true, files: [{ path: 'src/Export.ts', digest, body }] }]);
  await f.db.prepare("INSERT INTO source_grants VALUES('staging',?,?,'1','alpha','web')").bind(backlog, origin).run();
}

async function investigationFixture(f, finding) {
  await sourceFixture(f);
  f.provider.overrides.set('model', model => {
    if (model.model === 'sample/vision') return respond({ text: JSON.stringify({ text: '截图只显示第一页。' }) });
    if (model.messages[0].content.includes('只决定本次调查仓库范围')) return respond({ repositories: ['web'] });
    assert.doesNotMatch(model.messages[0].content, /调查草稿核验|修订被退回的草稿/);
    if (!model.tools) return respond({ text: '收到' });
    const count = model.messages.filter(m => m.role === 'tool').length;
    if (!count) return respond({ repository: 'web', query: 'exportRows' }, 'search_code');
    if (count === 1) return respond({ repository: 'web', fileId: 1 }, 'read_file');
    return respond({ text: finding });
  });
}

async function configureSources(L, mode) {
  await L('chat-source').click();
  await L('chat-scope-mode').selectOption(mode);
  if (mode === 'manual') {
    assert.equal(await L('chat-save-scope').isEnabled(), false);
    await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
  }
  await L('chat-save-scope').click();
}

test('first question can investigate selected code directly and the scope stays with its chat', () =>
  withBrowser({ chat: true, source: true }, async ({ f, L, p, layout }) => {
    const finding = '仅导出当前页。';
    await investigationFixture(f, finding);
    const starts = [];
    p.on('request', r => {
      if (r.url().endsWith('/investigate') && r.postDataJSON().op === 'start') starts.push(r.postDataJSON());
    });
    const idle = async () => {
      await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
      assert.equal(await L('chat-error').textContent(), '');
    };
    assert.match(await L('chat-source').innerText(), /不查源码/);
    await configureSources(L, 'manual');
    assert.equal(f.provider.modelCalls.length, 0);
    assert.equal(starts.length, 0);
    assert.match(await L('chat-send').innerText(), /发送并调查/);
    await L('chat-message').fill(question);
    await L('chat-message').press('Enter');
    await idle();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].mode, 'manual');
    assert.deepEqual(starts[0].repositories, ['web']);
    assert.equal(starts[0].input.mode, 'conversation');
    assert.deepEqual(starts[0].input.messages.map(m => m.text), [question]);
    assert.ok(f.provider.modelCalls[0].tools, 'no preliminary chat call');
    assert.match(await L('chat-messages').innerText(), /仅导出当前页/);
    assert.equal(await L('chat-include').isChecked(), false);
    await p.reload();
    await L('chat-source').waitFor();
    await idle();
    assert.match(await L('chat-source').innerText(), /1 个仓库/);
    await L('chat-source').click();
    assert.ok(await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).isChecked());
    await L('chat-scope-mode').selectOption('off');
    await L('chat-close').click();
    await L('chat-followup').click();
    assert.equal(await L('chat-source').isVisible(), false);
    await L('chat-message').fill('解释刚才的结论');
    await L('chat-send').click();
    await idle();
    assert.equal(starts.length, 1);
    assert.ok(f.provider.modelCalls.at(-1).messages[1].content[0].text.includes(finding));
    assert.match(await L('chat-send').innerText(), /发送并调查/);
    await L('chat-summarize').click();
    await idle();
    assert.equal(starts.length, 1);
    assert.match(f.provider.modelCalls.at(-1).messages[1].content[0].text, /仅导出当前页.*解释刚才的结论/);
    await L('chat-new').click();
    await idle();
    assert.match(await L('chat-source').innerText(), /不查源码/);
    await L('chat-list').getByText(question).click();
    await idle();
    assert.match(await L('chat-source').innerText(), /1 个仓库/);
    await p.setViewportSize({ width: 390, height: 844 });
    await layout();
    await configureSources(L, 'off');
    await L('chat-message').fill('普通问题');
    await L('chat-send').click();
    await idle();
    assert.equal(starts.length, 1);
    assert.ok(f.provider.modelCalls.at(-1).messages[1].content[0].text.includes('普通问题'));
  }));

test('automatic scope uses the source selector, including image notes, without a chat round', () =>
  withBrowser({ chat: true, source: true }, async ({ f, L, p }) => {
    await investigationFixture(f, '代码只处理当前页。');
    const starts = [];
    p.on('request', r => {
      if (r.url().endsWith('/investigate') && r.postDataJSON().op === 'start') starts.push(r.postDataJSON());
    });
    await configureSources(L, 'auto');
    await L('chat-files').setInputFiles(screenshot);
    await L('chat-message').fill(question);
    await L('chat-send').click();
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
    assert.equal(await L('chat-error').textContent(), '');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].mode, 'auto');
    assert.deepEqual(starts[0].repositories, []);
    assert.equal(starts[0].input.messages[0].images[0].text, '截图只显示第一页。');
    assert.equal(f.provider.modelCalls[0].model, 'sample/vision');
    assert.match(f.provider.modelCalls[1].messages[0].content, /只决定本次调查仓库范围/);
    assert.match(await L('chat-messages').innerText(), /代码只处理当前页/);
  }));

test('a revoked repository blocks source sends before vision and retains the question and screenshot', () =>
  withBrowser({ chat: true, source: true }, async ({ f, L, val }) => {
    await investigationFixture(f, '仅导出当前页。');
    await configureSources(L, 'manual');
    await f.db.prepare('DELETE FROM source_grants').run();
    await L('chat-files').setInputFiles(screenshot);
    await L('chat-message').fill(question);
    await L('chat-send').click();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.match(await L('chat-error').textContent(), /不可用/);
    assert.equal(await val('chat-message'), question);
    assert.equal(await L('chat-pending').locator('img').count(), 1);
    assert.equal(f.provider.modelCalls.length, 0);
    await configureSources(L, 'off');
    assert.equal(await val('chat-message'), question);
  }));

test('configured source retry asks for a scope and never replays the question as ordinary chat', () =>
  withBrowser({ chat: true, source: true }, async ({ f, L }) => {
    await investigationFixture(f, '仅导出当前页。');
    const normal = f.provider.overrides.get('model');
    f.provider.overrides.set('model', model => model.messages[0].content.includes('只决定本次调查仓库范围')
      ? respond({ repositories: [] }) : normal(model));
    await configureSources(L, 'auto');
    await L('chat-message').fill(question);
    await L('chat-send').click();
    await L('chat-retry').waitFor({ timeout: 15000 });
    assert.equal(f.provider.modelCalls.length, 1);
    await L('chat-retry').click();
    await L('chat-scope-mode').selectOption('manual');
    assert.equal(f.provider.modelCalls.length, 1);
    await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
    await L('chat-start-investigation').click();
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
    assert.equal(await L('chat-error').textContent(), '');
    assert.equal(await L('chat-messages').getByText(question, { exact: true }).count(), 1);
    assert.match(await L('chat-messages').innerText(), /仅导出当前页/);
  }));

test('source setting requires a tools model before sending the question or processing screenshots', () => {
  const architecture = { input_modalities: ['text'], output_modalities: ['text'] };
  const models = [{ id: 'sample/text', name: 'Text only', architecture },
    { id: 'sample/tools', name: 'Tools', architecture, supported_parameters: ['tools'] }];
  return withBrowser({ chat: true, source: true, models }, async ({ f, L, val, p }) => {
    await sourceFixture(f);
    await configureSources(L, 'auto');
    await L('chat-files').setInputFiles(screenshot);
    await L('chat-message').fill(question);
    await L('chat-send').click();
    await L('chat-error').waitFor();
    assert.match(await L('chat-error').innerText(), /支持工具调用/);
    assert.equal(f.provider.modelCalls.length, 0);
    assert.equal(await val('chat-message'), question);
    await L('chat-model').click();
    await L('model-query').fill('sample');
    assert.equal(await L('model-matches').locator('button[value="sample/text"]').count(), 0);
    await L('model-matches').locator('button[value="sample/tools"]').click();
    // The chat updates its label on the dialog's asynchronous close event.
    await p.locator('#chat-model[title="sample/tools"]').waitFor();
    assert.equal(await L('chat-model').getAttribute('title'), 'sample/tools');
  });
});

async function askAndInvestigate(L, text = question) {
  await L('chat-message').fill(text);
  await L('chat-send').click();
  await L('chat-investigate').click();
  await L('chat-scope-mode').selectOption('manual');
  await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
  await L('chat-start-investigation').click();
}

async function beginInvestigation({ f, L }, finding) {
  await investigationFixture(f, finding);
  await askAndInvestigate(L);
}

async function investigation(args, finding) {
  const { L } = args;
  await beginInvestigation(args, finding);
  await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
  assert.ok((await L('chat-messages').innerText()).includes(finding), await L('chat-error').textContent());
}

test('visual chat and investigation stream public text before completion, preserve JSON and exclude image data from checkpoints', () =>
  withBrowser({ chat: true, source: true, models: [{ id: 'sample/text', name: 'Visual Chat',
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'] }] },
  async ({ f, p, L }) => {
    await sourceFixture(f);
    const pending = [];
    const starts = [];
    p.on('request', request => {
      if (request.url().endsWith('/investigate') && request.postDataJSON().op === 'start') starts.push(request.postDataJSON());
    });
    const json = '{"text":"保持原样","summary":"示例"}';
    f.provider.overrides.set('model', body => {
      assert.equal(body.model, 'sample/text');
      assert.match(body.messages[1].content[1].image_url.url, /^data:image\//);
      if (body.tools && !body.stream) {
        if (!body.tools.some(t => t.function.name === 'read_file')) return respond({ repository: 'web', query: 'exportRows' }, 'search_code');
        return respond({ repository: 'web', fileId: 1 }, 'read_file');
      }
      assert.equal(body.stream, true);
      const gate = Promise.withResolvers();
      pending.push(gate);
      return new Response(new ReadableStream({
        async start(controller) {
          const send = obj => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(obj) + '\n\n'));
          send({ choices: [{ delta: { reasoning: 'PRIVATE', content: '**正在回答**\n\n' } }] });
          await gate.promise;
          send({ choices: [{ delta: { content: body.tools ? 'src/Export.ts:1' : json }, finish_reason: 'stop' }] });
          send({ choices: [], usage: { total_tokens: 50 } });
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    async function observe(index) {
      try {
        await p.locator('.chat-stream').getByText('正在回答', { exact: true }).waitFor({ timeout: 10000 });
        assert.equal(await L('chat-stop').isVisible(), true);
        assert.doesNotMatch(await L('chat-feed').innerText(), /PRIVATE/);
        if (index) {
          assert.doesNotMatch(JSON.stringify(starts), /data:image/);
          const checkpoint = await f.db.prepare('SELECT data FROM investigations WHERE id=?').bind(starts[0].id).first('data');
          assert.doesNotMatch(checkpoint, /data:image/);
        }
      } finally { pending[index]?.resolve(); }
      await L('chat-stop').waitFor({ state: 'hidden', timeout: 20000 });
      assert.equal(await L('chat-error').textContent(), '');
      assert.equal(await p.locator('.chat-stream').count(), 0);
    }
    await L('chat-files').setInputFiles(screenshot);
    await L('chat-message').fill(question);
    await L('chat-send').click();
    await observe(0);
    assert.ok((await L('chat-messages').innerText()).includes(json));
    await p.reload();
    await L('chat-messages').getByText(json, { exact: true }).waitFor();
    await configureSources(L, 'manual');
    await L('chat-message').fill('请核查源码');
    await L('chat-send').click();
    await observe(1);
    assert.match(await L('chat-messages').innerText(), /src\/Export.ts:1/);
    assert.equal(await L('chat-include').isChecked(), false);
  }));

test('chat, summaries and source answers render safe Markdown on display only, including after reload', () =>
  withBrowser({ chat: true, source: true }, async ({ f, p, L, layout }) => {
    const finding = '**TODOKEDE** 权限\n\n- 可点击\n- 已禁用\n\n```text\n已开通 → 可用\n```';
    const message = '**用户原文** <b>保留</b>';
    const markdown = ['## 标题', '正文 **加粗** 和 *斜体*，以及 `inline`', '> 引用', '',
      '|权限|显示|可用|提示|其他|', '|---|---|---|---|---|', '|普通用户|是|否|无权限|无|',
      '', '```js', 'x'.repeat(220), '```', '[说明](https://example.org/doc)',
      '![远程图片](https://example.org/pixel)', '[危险](javascript:alert(1))',
      '<script>alert(1)</script><img src="https://example.org/raw">'].join('\n');
    await investigationFixture(f, finding);
    const original = f.provider.overrides.get('model');
    const remote = [];
    p.on('request', req => { if (req.url().includes('example.org')) remote.push(req.url()); });
    f.provider.overrides.set('model', model => model.tools ? original(model) :
      respond({ text: model.messages[0].content.includes('总结对话') ? '**概述**' : markdown }));
    await askAndInvestigate(L, message);
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
    const log = L('chat-messages'), answers = log.locator('.chat-markdown');
    const check = async () => {
      await answers.nth(1).locator('strong').waitFor();
      assert.equal(await log.locator('.chat-text').first().textContent(), message);
      assert.equal(await log.locator('.chat-text').first().locator('*').count(), 0);
      const first = answers.first(), second = answers.nth(1);
      for (const [selector, expected] of [['h2', '标题'], ['strong', '加粗'], ['em', '斜体'],
        ['p code', 'inline'], ['blockquote p', '引用'], ['tbody td:first-child', '普通用户']]) {
        assert.equal(await first.locator(selector).textContent(), expected);
      }
      assert.equal(await first.locator('a[href="https://example.org/doc"], a[href="https://example.org/pixel"]').count(), 2);
      assert.equal(await first.locator('a').first().getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await first.locator('img, script, a[href^="javascript:"]').count(), 0);
      assert.equal(await second.locator('strong').textContent(), 'TODOKEDE');
      assert.equal(await second.locator('li').count(), 2);
      assert.match(await second.locator('pre code').textContent(), /已开通 → 可用/);
      assert.equal(await L('chat-include').isChecked(), false);
      await layout();
    };
    await check();
    await p.setViewportSize({ width: 390, height: 844 });
    await p.reload();
    await check();
    assert.equal(await L('chat-feed').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await L('chat-summarize').click();
    await answers.nth(2).locator('strong').waitFor();
    const history = JSON.parse(f.provider.modelCalls.at(-1).messages[1].content[0].text).messages;
    assert.equal(history[1].text, markdown);
    assert.ok(history.at(-1).text.endsWith(finding));
    assert.deepEqual(remote, []);
  }));

test('ordinary follow-up and summary remember a long investigation without a special action', () =>
  withBrowser({ chat: true, source: true }, async args => {
    const { f, L } = args;
    const finding = '仅导出当前页。' + ' The export function accepts visible records only.'.repeat(247);
    await investigation(args, finding);
    await L('chat-message').fill('请解释');
    await L('chat-send').click();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.equal(await L('chat-error').textContent(), '');
    const payload = () => f.provider.modelCalls.at(-1).messages[1].content[0].text;
    assert.ok(payload().includes(finding));
    await L('chat-summarize').click();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.ok(payload().includes(finding));
  }));

test('a failed conversation save retains the finished investigation until reload and durable save', () =>
  withBrowser({ chat: true, source: true }, async args => {
    const { f, p, L } = args;
    const finding = '导出函数只接收页面可见行。';
    await p.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'settings' && String(key).startsWith('thread.') &&
            value.messages.some(m => m.kind === 'investigation')) throw new DOMException('Full', 'QuotaExceededError');
        return put.call(this, value, key);
      };
    });
    await investigation(args, finding);
    assert.match(await L('chat-error').textContent(), /存储空间不足/);
    const state = () => f.db.prepare('SELECT status, data IS NULL AS cleared FROM investigations').first();
    assert.deepEqual(await state(), { status: 'done', cleared: 0 });
    const calls = f.provider.modelCalls.length;
    p.on('dialog', d => d.accept());
    await p.reload();
    await L('chat-followup').waitFor();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.equal(await L('chat-messages').getByText(finding, { exact: true }).count(), 1);
    assert.deepEqual(await state(), { status: 'acked', cleared: 1 });
    assert.equal(f.provider.modelCalls.length, calls);
  }));

test('closing a chat tab releases its running investigation for another tab of the same account', () =>
  withBrowser({ chat: true, source: true }, async ({ f, ctx, p, L }) => {
    const finding = '只有当前页的数据进入导出。';
    await investigationFixture(f, finding);
    const peer = await ctx.newPage();
    peer.setDefaultTimeout(10000);
    const other = id => peer.locator('#' + id);
    await peer.goto(p.url());
    await other('chat-message').waitFor();
    await p.bringToFront();

    // Keep the first provider call pending through tab close and the second investigation.
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const model = f.provider.overrides.get('model');
    f.provider.overrides.set('model', async request => {
      if (request.tools) {
        entered.resolve();
        await release.promise;
      }
      return model(request);
    });
    try {
      await askAndInvestigate(L);
      await Promise.race([entered.promise, L('chat-stop').waitFor({ state: 'hidden' })
        .then(() => assert.fail('Investigation ended before its model call'))]);
      await p.close();
      f.provider.overrides.set('model', model);
      const stopped = () => f.db.prepare(`SELECT count(*) AS n FROM investigations i
        JOIN ai_jobs j ON j.investigation_id=i.id WHERE i.status='cancelled' AND j.stopped=1`).first('n');
      const deadline = Date.now() + 5000;
      while (!await stopped() && Date.now() < deadline) await delay(50);
      assert.equal(await stopped(), 1, 'Closing the tab must release the account slot');
      await peer.bringToFront();
      await askAndInvestigate(other, '为什么第二页也无法导出？');
      await other('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
      assert.equal(await other('chat-error').textContent(), '');
      assert.equal(await other('chat-messages').getByText(finding, { exact: true }).count(), 1);
    } finally { release.resolve(); }
  }));

for (const operation of ['status', 'ack']) test('stopping history recovery during ' + operation +
  ' unlocks input and leaves the completed result for a later read', () =>
  withBrowser({ chat: true, source: true }, async ({ f, p, L, dropNextResponse }) => {
    const finding = '导出函数只接收页面可见行。';
    await investigationFixture(f, finding);
    // Simulate an interruption either before the result arrives or after it was saved.
    if (operation === 'status') {
      const model = f.provider.overrides.get('model');
      f.provider.overrides.set('model', request => {
        if (request.tools && request.messages.some(m => m.role === 'tool' && JSON.parse(m.content).text)) {
          dropNextResponse('/api/projects/alpha/investigate');
        }
        return model(request);
      });
    }
    const reading = Promise.withResolvers(), release = Promise.withResolvers();
    const operations = [];
    let offline = true;
    await p.route('**/alpha/investigate', async route => {
      const { op } = route.request().postDataJSON();
      if (op === operation && offline) return route.abort('internetdisconnected');
      if (!offline) operations.push(op);
      if (op === operation) {
        reading.resolve();
        await release.promise;
      }
      await route.continue();
    });
    const state = () => f.db.prepare('SELECT status FROM investigations').first('status');
    await askAndInvestigate(L);
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
    assert.equal(await state(), 'done');
    const calls = f.provider.modelCalls.length;
    offline = false;
    await L('chat-new').click();
    await L('chat-empty').waitFor();
    const history = L('chat-list').getByText(question);
    try {
      await history.click();
      await Promise.race([reading.promise, L('chat-stop').waitFor({ state: 'hidden' })
        .then(() => assert.fail('History opened without checking the saved run'))]);
      await L('chat-stop').click();
      await L('chat-stop').waitFor({ state: 'hidden', timeout: 3000 });
      assert.equal(await L('chat-message').isEditable(), true);
      assert.match(await L('chat-error').textContent(), /已停止等待/);
    } finally { release.resolve(); }

    assert.equal(await state(), 'done');
    const result = L('chat-messages').getByText(finding, { exact: true });
    assert.equal(await result.count(), operation === 'ack' ? 1 : 0);
    assert.deepEqual(operations, [operation]);
    await history.click();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.equal(await result.count(), 1);
    assert.equal(await state(), 'acked');
    assert.deepEqual(operations, operation === 'ack' ? ['ack', 'ack'] : ['status', 'status', 'ack']);
    assert.equal(f.provider.modelCalls.length, calls);
  }));

test('a saved chat can investigate again when an offline acknowledgement has expired', () =>
  withBrowser({ chat: true, source: true }, async args => {
    const { f, p, L } = args;
    let offline = true;
    await p.route('**/alpha/investigate', route =>
      offline && route.request().postDataJSON().op === 'ack' ? route.abort() : route.continue());
    const finding = '只有当前页的数据进入导出。';
    await investigation(args, finding);
    const calls = f.provider.modelCalls.length;
    offline = false;
    await f.db.prepare("UPDATE investigations SET expires=unixepoch()-1 WHERE status='done'").run();
    await L('chat-investigate').click();
    await L('chat-scope-mode').selectOption('manual');
    await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
    await L('chat-start-investigation').click();
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 30000 });
    assert.equal(await L('chat-error').textContent(), '');
    assert.equal(await L('chat-messages').getByText(finding, { exact: true }).count(), 2);
    assert.equal(f.provider.modelCalls.length, calls * 2 - 1); // First run included the original chat message.
    assert.equal(await f.db.prepare("SELECT count(*) FROM investigations WHERE status='acked'").first('count(*)'), 1);
  }));

test('an expired preview cannot offer confirmation after cancellation and a fresh preview still works', () =>
  withBrowser({ create: true }, async args => {
    const { f, L } = args;
    await openPreview(args);
    await f.db.prepare("UPDATE submissions SET expires=unixepoch() WHERE phase='preview'").run();
    await L('confirm-create').click();
    await L('submission-error').waitFor();
    assert.match(await L('submission-error').innerText(), /重新预览/);
    assert.equal(await L('confirm-create').isVisible(), false);
    assert.equal(await f.db.prepare('SELECT phase FROM submissions').first('phase'), 'cancelled');
    assert.equal(f.provider.calls.includes('create'), false);
    await L('dismiss-submit').click();
    await L('submit-preview').click();
    await L('confirm-create').click();
    await L('submission-status').getByText('此草稿已关联工单').waitFor();
    assert.equal(f.provider.calls.filter(op => op === 'create').length, 1);
  }));

test('deleting a chat after an offline stop cannot abandon the active investigation', () =>
  withBrowser({ chat: true, source: true }, async args => {
    const { f, L, p } = args;
    let offline = true;
    const step = Promise.withResolvers();
    await p.route('**/alpha/investigate', route => {
      const { op } = route.request().postDataJSON();
      if (op === 'step') return step.resolve(route);
      if (offline && op === 'cancel') return route.abort('internetdisconnected');
      return route.continue();
    });
    await beginInvestigation(args, '当前页');
    const held = await Promise.race([step.promise, L('chat-stop').waitFor({ state: 'hidden' })
      .then(() => assert.fail('Stopped before the first step'))]);
    await L('chat-stop').click();
    await held.abort().catch(() => {});
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.match(await L('chat-error').innerText(), /停止请求未确认/);
    const status = () => f.db.prepare('SELECT status FROM investigations').first('status');
    assert.equal(await status(), 'ready');
    p.on('dialog', d => d.accept());
    await L('chat-remove').click();
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.equal(await L('chat-remove').isVisible(), true);
    assert.match(await L('chat-error').innerText(), /停止请求未确认/);
    offline = false;
    await L('chat-remove').click();
    await L('chat-remove').waitFor({ state: 'hidden' });
    assert.equal(await status(), 'cancelled');
    assert.equal(f.provider.modelCalls.length, 1);
  }));

test('an existing submission blocks direct investigation before any paid screenshot recognition', () =>
  withBrowser({ create: true, source: true }, async args => {
    const { f, L, go } = args;
    await sourceFixture(f);
    await openPreview(args);
    await L('confirm-create').click();
    await L('submission-status').getByText('此草稿已关联工单').waitFor();
    await L('request').fill(question);
    await L('file-input').setInputFiles(screenshot);
    await L('investigation-mode').selectOption('manual');
    await L('repository-list').getByRole('checkbox', { name: /界面/ }).check();
    await go('generate');
    assert.match(await L('feedback-text').textContent(), /已有提交记录/);
    assert.equal(f.provider.modelCalls.length, 0);
    assert.equal(await L('send-problem').isVisible(), false);
    assert.equal(f.provider.calls.filter(op => op === 'create').length, 1);
  }));
