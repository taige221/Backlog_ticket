// Exercise the deployed entrypoint and Worker protocol with synthetic OAuth,
// Backlog, source snapshots and model responses. No real accounts or writes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { withBrowser, reopenDraft } from './browser-fixture.mjs';
import { origin, backlog } from './fixture.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const respond = (value, tool) => Response.json({
  usage: { total_tokens: 20, cost: 0.001 },
  choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant',
    ...(tool ? { tool_calls: [{ id: tool, type: 'function',
      function: { name: tool, arguments: JSON.stringify(value) } }] } : { content: value.text ?? JSON.stringify(value) }),
  } }],
});
const finding = '导出函数接收的是页面可见行，导出范围仅限当前页面显示的记录。';
const paraphrase = '导出函数的入参为可见行。';
const draft = { summary: '导出数据不完整', description: '导出文件中缺少其他页面的数据。', unknowns: [] };
const question = '导出 CSV 后为什么只有第一页的数据？';
const clarification = '验收时用 PDF 格式还是 xlsx 格式？';
const explanation = '请解释刚才的调查结论';
const repeatedAnswer = '筛选后仍只导出当前页。其他格式的范围尚未查明。';

await withBrowser({ chat: true, source: true, create: true }, async ({ f, p, L, val, layout, ready, saved, login }) => {
  const { provider, db } = f;
  const body = 'export function exportRows() { return visibleRecords; }';
  const digest = createHash('sha256').update(body).digest('hex');
  await syncRepositories(db, 'alpha', ['web', 'other'].map(id => ({
    id, label: id === 'web' ? '界面' : '未授权仓库', purpose: '导出', sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64),
    daily: true, files: [{ path: 'src/Export.ts', digest, body }],
  })));
  await db.prepare("INSERT INTO source_grants VALUES('staging',?,?,'1','alpha','web')").bind(backlog, origin).run();
  const requests = [], writes = [], history = [], drafts = [];
  p.on('request', r => {
    if (/\/(create|upload)$/.test(r.url())) writes.push(r.url());
    if (/\/investigate$/.test(r.url())) requests.push(r.postDataJSON());
  });
  let malformed = false, vision = 0;
  provider.overrides.set('model', model => {
    if (model.model === 'sample/vision') {
      vision++;
      return respond({ text: JSON.stringify({ text: '导出文件中有 10 行数据。' }) });
    }
    const system = model.messages[0].content;
    const data = JSON.parse(model.messages[1].content[0].text);
    assert.doesNotMatch(system, /调查草稿核验|修订被退回的草稿/);
    if (model.tools) {
      assert.match(system, /对话调查/);
      assert.doesNotMatch(system, /起票|工单|验收章节|backlog-ticket|technical-writing/);
      assert.deepEqual(data.project, { key: 'A', name: '票据管理' });
      assert.equal(data.messages.at(-1).role, 'user');
      const results = model.messages.filter(m => m.role === 'tool');
      if (!results.length) return respond({ repository: 'web', query: 'exportRows' }, 'search_code');
      if (results.length === 1) return respond({ repository: 'web', fileId: 1 }, 'read_file');
      return respond({ text: data.messages.at(-1).text === '还要保留筛选条件。' ? repeatedAnswer : finding });
    }
    if (data.messages) {
      assert.deepEqual(data.project, { key: 'A', name: '票据管理' });
      assert.doesNotMatch(system, /工单助手|backlog-ticket|technical-writing/);
      history.push(data.messages);
      if (malformed) { malformed = false; return respond({ text: '' }); }
      if (system.includes('总结对话')) return respond({ text: '用户希望导出所有页面的数据。' });
      if (data.messages.at(-1).text === explanation) return respond({ text: paraphrase });
      if (data.messages.at(-1).text === '下一步需要确认什么？') {
        // Repeat a single clause independently. Also paraphrase the result
        // if the assistant ever receives it in the follow-up context.
        const heard = data.messages.some(m => m.text.includes(finding));
        return respond({ text: (heard ? paraphrase + '\n' : '') + '导出函数接收的是页面可见行。\n' + clarification });
      }
      if (data.messages.at(-1).text === '后者。') return respond({ text: '好的，验收时用 xlsx 格式。' });
      return respond({ text: '导出时希望包含当前筛选条件下的所有数据吗？' });
    }
    drafts.push(data);
    if (system.includes('日本語（ja）')) {
      return respond({ summary: '出力データの不足', description: '他のページのデータが含まれていません。', unknowns: [] });
    }
    // Deliberately omit the finding. Its exact inclusion must not depend on
    // the writing model recalling or correctly paraphrasing the review.
    return respond({ ...draft, category: '导出' });
  });
  const click = id => L(id).click();
  const idle = async () => {
    await L('chat-stop').waitFor({ state: 'hidden', timeout: 20000 });
    assert.equal(await L('chat-error').textContent(), '');
  };
  const draftReady = async () => {
    await p.waitForFunction(() => document.querySelector('#chat-error').textContent ||
      document.body.classList.contains('chat-preview'));
    assert.equal(await L('chat-error').textContent(), '');
    await L('preview').waitFor();
    await ready();
  };
  const chat = async () => {
    await L('chat-panel').waitFor();
    await idle();
  };
  const message = L('chat-message');
  const send = async text => {
    await message.fill(text);
    await message.press('Enter');
    await idle();
  };
  await chat();
  assert.equal(await L('editor').isVisible(), false);
  assert.equal(await L('chat-send').isEnabled(), false);
  await click('chat-model');
  await L('model-query').fill('sample');
  await L('model-matches').locator('button').first().click();
  await message.fill('测试');
  await message.press('Shift+Enter');
  assert.ok((await val('chat-message')).includes('\n'));
  await message.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(history.length, 0);
  await L('chat-files').setInputFiles({ name: '导出.png', mimeType: 'image/png', buffer: png });
  await send(question);
  assert.equal(vision, 1);
  assert.match(await L('chat-hint').textContent(), /压缩副本.*识图模型.*所选对话模型.*识图摘要/);
  assert.deepEqual(provider.modelCalls.map(call => call.model), ['sample/vision', 'sample/text']);
  assert.match(JSON.stringify(provider.modelCalls[0]), /data:image\//);
  assert.doesNotMatch(JSON.stringify(provider.modelCalls[1]), /data:image\//);
  assert.deepEqual(history[0], [{ role: 'user', text: question,
    images: [{ name: '导出.png', text: '导出文件中有 10 行数据。' }] }]);
  console.log('PASS screenshot notice matches separate vision and selected conversation model payloads');
  await send('对，应该包含全部 26 条。');
  assert.deepEqual(history.at(-1).map(m => m.role), ['user', 'assistant', 'user']);
  await click('chat-summarize');
  await idle();
  assert.match(await L('chat-messages').innerText(), /用户希望导出所有页面/);
  assert.equal(requests.length, 0);
  await p.reload();
  await chat();
  assert.equal(await L('chat-messages').locator('article').count(), 5);
  assert.equal(await L('chat-messages').locator('img').count(), 1);
  console.log('PASS authenticated chat, IME, screenshot recognition, multi-turn context, summary and reload');

  await click('chat-investigate');
  await L('chat-scope-mode').selectOption('manual');
  assert.doesNotMatch(await L('chat-repositories').innerText(), /未授权/);
  await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
  await click('chat-start-investigation');
  await idle();
  assert.match(await L('chat-messages').innerText(), /仅限当前页面/);
  assert.equal(await L('chat-include').isChecked(), false);
  assert.deepEqual(requests.find(op => op.op === 'start').repositories, ['web']);
  const initial = requests.find(op => op.op === 'start').input;
  assert.equal(initial.mode, 'conversation');
  assert.equal(initial.messages.at(-1).text, '对，应该包含全部 26 条。');
  assert.equal(initial.messages[0].images[0].name, '导出.png');
  assert.deepEqual(Object.keys(initial).sort(), ['messages', 'mode', 'model', 'reasoningEffort']);
  assert.equal(drafts.length, 0);
  assert.equal(requests.at(-1).op, 'ack');
  const investigationCount = requests.length;
  await click('chat-followup');
  assert.equal(await L('chat-followup-hint').isVisible(), true);
  await click('chat-exit-followup');
  assert.equal(await L('chat-followup-hint').isVisible(), false);
  await click('chat-followup');
  await L('chat-files').setInputFiles({ name: '追问专用.png', mimeType: 'image/png', buffer: png });
  await message.fill(explanation);
  await click('chat-investigate');
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /未发送的追问/);
  assert.equal(requests.length, investigationCount);
  assert.equal(await L('chat-modal').isVisible(), false);
  p.once('dialog', d => d.dismiss());
  await click('chat-exit-followup');
  assert.equal(await val('chat-message'), explanation);
  assert.match(await L('chat-pending').innerText(), /追问专用/);
  assert.equal(await L('chat-followup-hint').isVisible(), true);
  console.log('PASS reinvestigation and a dismissed discard cannot turn pending follow-up text or files into a business turn');
  malformed = true;
  await click('chat-send');
  await L('chat-retry').waitFor();
  const followup = history.at(-1);
  assert.ok(followup.some(m => m.text.includes(finding)));
  assert.equal(followup.at(-1).images[0].name, '追问专用.png');
  await p.reload();
  await click('chat-retry');
  await idle();
  assert.deepEqual(history.at(-1), followup);
  assert.equal(await L('chat-followup-hint').isVisible(), false);
  assert.equal(await L('chat-include').isChecked(), false);
  await click('chat-followup');
  await L('chat-files').setInputFiles({ name: '放弃追问.png', mimeType: 'image/png', buffer: png });
  await click('chat-investigate');
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /未发送的追问/);
  p.once('dialog', d => d.accept());
  await click('chat-exit-followup');
  assert.equal(await L('chat-pending').locator('img').count(), 0);
  await click('chat-followup');
  await send('这个规则还适用于哪些场景？');
  assert.ok(history.at(-1).some(m => m.text === paraphrase));
  assert.equal(requests.length, investigationCount);
  await send('下一步需要确认什么？');
  const privateTurns = /导出函数|页面可见行|解释刚才|追问专用|这个规则还适用/;
  assert.ok(history.at(-1).some(m => m.text.includes(finding)));
  assert.ok(history.at(-1).some(m => m.text === paraphrase));
  await send('后者。');
  assert.ok(await L('chat-include').isVisible());
  assert.equal(await L('chat-include').isChecked(), false);
  await click('chat-summarize');
  await idle();
  assert.equal(JSON.stringify(history.at(-1)).includes(finding), true);
  assert.ok(history.at(-1).at(-3).text.endsWith(clarification));
  assert.deepEqual(history.at(-1).slice(-2).map(m => [m.role, m.text]), [
    ['user', '后者。'], ['assistant', '好的，验收时用 xlsx 格式。'],
  ]);
  await click('chat-preview');
  await draftReady();
  assert.equal(JSON.stringify(drafts.at(-1)).includes(finding), false);
  assert.doesNotMatch(JSON.stringify(drafts.at(-1)), privateTurns);
  assert.doesNotMatch(await val('request'), privateTurns);
  assert.ok(drafts.at(-1).report.includes('用户：后者。'));
  assert.ok(!drafts.at(-1).report.includes(paraphrase));
  assert.ok(JSON.stringify(drafts.at(-1)).includes('26 条'));
  assert.equal(await val('category'), '5');
  assert.equal(await val('draft-title'), '【导出】导出数据不完整');
  assert.equal(await val('draft-body'), draft.description);
  assert.equal(await L('submission-files').locator('input').count(), 1);
  assert.equal(vision, 2);
  console.log('PASS explicit investigation Q&A, cancellation, retry after reload and isolation of questions, replies and images');
  await click('submit-preview');
  await L('confirm-create').waitFor();
  assert.doesNotMatch(await L('submission-description').textContent(), /导出函数|页面可见行|静态/);
  await click('dismiss-submit');
  console.log('PASS conversation and summary remember source answers while ticket preview stays separate');
  await click('source-view');
  await L('draft-body').fill('手工编辑的正文');
  await L('assignee').selectOption('1');
  await click('open-chat');
  await chat();
  await click('chat-preview');
  await draftReady();
  assert.equal(await val('draft-body'), '手工编辑的正文');
  assert.equal(drafts.length, 1);
  await click('open-chat');
  await chat();
  await L('chat-include').check();
  await send('还要保留筛选条件。');
  assert.ok(JSON.stringify(history.at(-1)).includes(finding));
  assert.equal(await L('chat-include').isChecked(), true);
  await click('chat-summarize');
  await idle();
  assert.equal(await L('chat-include').isChecked(), true);
  assert.ok(JSON.stringify(history.at(-1)).includes(finding));
  p.once('dialog', d => d.accept());
  await click('chat-preview');
  await draftReady();
  assert.equal(JSON.stringify(drafts.at(-1)).includes(finding), false);
  const checkedBody = draft.description + '\n\n## 代码调查（静态，未运行验证）\n\n' + finding;
  assert.equal(await val('draft-body'), checkedBody);
  assert.ok((await L('preview').innerText()).includes(finding));
  assert.equal(await val('assignee'), '1');
  assert.equal(await L('version').locator('option:not([value=""])').count(), 3);
  await click('submit-preview');
  await L('confirm-create').waitFor();
  assert.equal(await L('submission-description').textContent(), checkedBody + '\n\n![image][导出.png]');
  assert.deepEqual(writes, []);
  await click('dismiss-submit');
  await p.reload();
  await draftReady();
  assert.equal(await val('draft-body'), checkedBody);
  await p.setViewportSize({ width: 390, height: 800 });
  await layout();
  await p.locator('[data-drafts-preview]').click();
  await L('chat-dialog-body').getByText('【导出】导出数据不完整').waitFor();
  await click('chat-close');
  await p.setViewportSize({ width: 1350, height: 800 });
  console.log('PASS follow-up context after investigation, opt-in original answer, submission preview and reload');

  // Only preview uses the linked ticket's language. A selected answer is
  // appended locally in its original language without re-running the search.
  await L('language').selectOption('ja');
  await saved();
  await click('open-chat');
  await chat();
  const previousSearches = requests.length;
  p.once('dialog', d => d.accept());
  await click('chat-preview');
  await draftReady();
  assert.equal(requests.length, previousSearches);
  assert.ok((await val('draft-body')).endsWith('コード調査（静的調査のみ、動作未検証）\n\n' + finding));
  await click('open-chat');
  await chat();
  // Neither editor language nor another tab's preference enters the search.
  await p.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.endsWith('.language'));
    localStorage.setItem(key, 'en');
  });
  await click('chat-investigate');
  await L('chat-scope-mode').selectOption('manual');
  await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
  await click('chat-start-investigation');
  await idle();
  const repeated = requests.findLast(r => r.op === 'start');
  assert.equal(repeated.input.language, undefined);
  assert.equal(repeated.input.messages.at(-1).text, '还要保留筛选条件。');
  assert.ok(repeated.input.messages.some(m => m.finding === finding));
  assert.equal(await L('chat-include').isChecked(), false);
  await click('chat-followup');
  await send('もう一度説明してください。');
  assert.ok(history.at(-1).some(m => m.text.includes(repeatedAnswer)));
  assert.ok(history.at(-1).some(m => m.text.includes(finding)));
  await L('chat-include').check();
  p.once('dialog', dialog => dialog.accept());
  await click('chat-preview');
  await draftReady();
  assert.equal(await val('language'), 'ja');
  assert.equal(await val('draft-body'), '他のページのデータが含まれていません。\n\n## コード調査（静的調査のみ、動作未検証）\n\n' + repeatedAnswer);
  await click('submit-preview');
  await L('confirm-create').waitFor();
  assert.doesNotMatch(await L('submission-description').textContent(), privateTurns);
  assert.ok((await L('submission-description').textContent()).includes(repeatedAnswer));
  await click('dismiss-submit');
  console.log('PASS chat answers are independent of the linked draft and language changes affect only manual preview');

  await p.locator('[data-open-chat-preview]').click();
  await chat();
  await click('chat-direct');
  await L('editor').waitFor();
  assert.equal(await val('draft-title'), '');
  await L('draft-title').fill('直接起票');
  await L('draft-body').fill('这是一张独立的工单。');
  await L('assignee').selectOption('1');
  await L('notify-user').selectOption('1');
  await L('file-input').setInputFiles({ name: 'old.png', mimeType: 'image/png', buffer: png });
  await saved();
  const firstRoot = await val('draft-picker');
  assert.ok(firstRoot);
  await click('open-chat');
  await chat();
  await click('chat-new');
  await chat();
  await click('chat-direct');
  await L('editor').waitFor();
  await ready();
  for (const id of ['draft-title', 'draft-body', 'draft-picker', 'assignee']) assert.equal(await val(id), '');
  assert.equal(await L('notify-users').locator('button').count(), 0);
  assert.equal(await L('submission-files').locator('input').count(), 0);
  await p.reload();
  await L('editor').waitFor();
  await ready();
  for (const id of ['draft-title', 'draft-body', 'draft-picker', 'assignee']) assert.equal(await val(id), '');
  assert.equal(await L('notify-users').locator('button').count(), 0);
  assert.equal(await L('submission-files').locator('input').count(), 0);
  assert.equal(await L('draft-list').locator('button').count(), 2);
  console.log('PASS blank direct entry survives reload without restoring a previous draft or creating an empty one');
  await L('draft-title').fill('另一张手动工单');
  await L('draft-body').fill('独立的新内容。');
  await saved();
  assert.notEqual(await val('draft-picker'), firstRoot);
  const secondRoot = await val('draft-picker');
  await p.reload();
  await ready();
  assert.equal(await val('draft-picker'), secondRoot);
  assert.equal(await val('draft-body'), '独立的新内容。');
  await click('open-chat');
  await chat();
  await click('chat-new');
  await chat();
  assert.equal(await L('chat-messages').locator('article').count(), 0);
  await L('chat-files').setInputFiles([
    { name: 'one.png', mimeType: 'image/png', buffer: png },
    { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('invalid') },
  ]);
  await message.fill('另一条问题');
  await click('chat-send');
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /无法解码/);
  assert.equal(await val('chat-message'), '另一条问题');
  await L('chat-pending').getByLabel('移除 broken.png').click();
  malformed = true;
  await click('chat-send');
  await L('chat-retry').waitFor();
  assert.ok(await L('chat-error').textContent());
  await click('chat-retry');
  await idle();
  assert.deepEqual(history.at(-1), [{ role: 'user', text: '另一条问题',
    images: [{ name: 'one.png', text: '导出文件中有 10 行数据。' }] }]);
  assert.equal(vision, 3);
  for (const width of [390, 768, 1280]) {
    await p.setViewportSize({ width, height: 760 });
    await layout();
    for (const id of ['chat-send', 'chat-preview', 'chat-direct']) assert.ok(await L(id).isVisible());
  }
  await L('chat-list').getByText(question).click();
  await chat();
  assert.equal(await L('chat-include').isChecked(), true);
  await click('chat-drafts');
  await L('chat-dialog-body').getByText('直接起票').click();
  await L('editor').waitFor();
  await ready();
  assert.equal(await val('draft-picker'), firstRoot);
  assert.equal(await val('draft-body'), '这是一张独立的工单。');
  assert.equal(await val('assignee'), '1');
  assert.equal(await L('notify-users').locator('button').count(), 1);
  assert.equal(await L('submission-files').locator('input:checked').count(), 1);
  console.log('PASS direct entry starts a fresh root without reusing recipients or attachments, old draft intact');
  await click('open-chat');
  await chat();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = provider.overrides.get('model');
  provider.overrides.set('model', async () => {
    entered.resolve();
    await release.promise;
    return respond({ text: '已经停止的回答' });
  });
  try {
    await message.fill('取消这次提问');
    await click('chat-send');
    await Promise.race([entered.promise, L('chat-stop').waitFor({ state: 'hidden' })
      .then(() => assert.fail('Request ended before reaching the provider'))]);
    await click('chat-stop');
    await L('chat-retry').waitFor();
    assert.match(await L('chat-error').textContent(), /停止/);
  } finally {
    provider.overrides.set('model', original);
    release.resolve();
  }
  await click('chat-retry');
  await idle();
  assert.doesNotMatch(await L('chat-messages').textContent(), /已经停止的回答/);
  assert.equal(await L('chat-messages').getByText('取消这次提问').count(), 1);
  p.once('dialog', d => d.accept());
  await click('chat-remove');
  await chat();
  assert.equal(await L('chat-list').locator('[data-thread]').count(), 1);
  await click('chat-drafts');
  await L('chat-dialog-body').locator('[data-draft]').first().waitFor();
  assert.equal(await L('chat-dialog-body').locator('[data-draft]').count(), 3);
  await click('chat-close');
  // This business message deliberately repeats an earlier private question.
  // The history prefix and the legitimate request have identical text.
  await click('chat-new');
  await chat();
  await send(question);
  await click('chat-investigate');
  await L('chat-scope-mode').selectOption('manual');
  await L('chat-repositories').getByRole('checkbox', { name: /界面/ }).check();
  await click('chat-start-investigation');
  await idle();
  const repeatedText = '验收时请保留导出的筛选条件。';
  await click('chat-followup');
  await send(repeatedText);
  await send(repeatedText);
  await click('chat-preview');
  await draftReady();
  const expected = question + '\n\n' + repeatedText;
  assert.equal(await val('request'), expected);
  assert.equal(await L('chat-draft-review').isVisible(), false);
  const calls = drafts.length;
  await click('open-chat');
  await chat();
  await click('chat-preview');
  await draftReady();
  assert.equal(drafts.length, calls);
  const repeatedId = await val('draft-picker');
  await click('open-chat');
  await chat();
  p.once('dialog', d => d.accept());
  await click('chat-remove');
  await chat();
  await click('chat-drafts');
  await L('chat-dialog-body').locator('[data-draft="' + repeatedId + '"]').click();
  await ready();
  assert.equal(await val('request'), expected);
  await L('version').selectOption({ index: 1 });
  await ready();
  assert.equal(await val('request'), expected);
  assert.equal(await L('chat-draft-review').isVisible(), false);
  console.log('PASS a business turn repeating a private question survives preview reuse, thread deletion and version restore');
  await click('open-chat');
  await chat();
  await L('project-picker').selectOption('beta');
  await p.waitForFunction(() => document.querySelector('#project-picker').value === 'beta' &&
    document.querySelector('#workspace').getAttribute('aria-busy') === 'false');
  await chat();
  assert.equal(await L('chat-messages').innerText(), '');
  assert.equal(await L('chat-list').locator('[data-thread]').count(), 0);
  await click('logout');
  await login(2);
  await chat();
  assert.equal(await L('chat-list').locator('[data-thread]').count(), 0);
  assert.deepEqual(writes, []);
  console.log('PASS independent direct drafts, corrupt image recovery, cancellation, retry, deletion and isolation');
});

// An already-open v1 tab opens the database afresh for each transaction.
// Seed an actual v1 project with a draft generated by that reader.
await withBrowser({ chat: true, create: true }, async ({ f, ctx, p, L, val, ready }) => {
  const old = await ctx.newPage();
  await old.goto(origin);
  await old.locator('#chat-panel').waitFor();
  const name = await old.evaluate(async bytes => {
    const alpha = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A'));
    const name = alpha.name.replace(/alpha\.A$/, 'beta.B');
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      const roots = db.createObjectStore('roots', { keyPath: 'rootId' });
      roots.createIndex('updatedAt', 'updatedAt');
      const versions = db.createObjectStore('versions', { keyPath: 'revisionId' });
      versions.createIndex('root', 'rootId');
      const files = db.createObjectStore('files'), settings = db.createObjectStore('settings');
      const id = crypto.randomUUID(), rootId = crypto.randomUUID(), revision = crypto.randomUUID();
      const meta = { id, stamp: crypto.randomUUID(), updatedAt: Date.now(), title: '旧版草稿' };
      const image = name => new File([new Uint8Array(bytes)], name, { type: 'image/png' });
      const messages = [
        { role: 'user', text: '业务问题', images: [image('导出.png')], notes: [{ name: '导出.png', text: '业务图' }] },
        { role: 'assistant', kind: 'investigation', text: '调查结果' },
        { role: 'user', context: 'followup', text: '内部追问', images: [image('内部.png')],
          notes: [{ name: '内部.png', text: '内部日志' }] },
        { role: 'assistant', context: 'followup', text: '内部解释' },
      ].map(row => ({ ...row, time: Date.now() }));
      settings.put({ ...meta, messages, revision, pending: [], input: '' }, 'thread.' + id);
      settings.put(meta, 'thread-meta.' + id);
      settings.put(rootId, 'thread-root.' + id);
      settings.put(rootId, 'selected');
      settings.put({ mode: 'preview', id }, 'workspace');
      const keys = ['导出.png', '内部-2.png', '手工.png'].map(name => {
        const key = crypto.randomUUID();
        files.put({ refs: 2, file: image(name) }, key);
        return key;
      });
      const data = { conversationId: id, chatRevision: revision, request: '业务问题\n\n内部追问',
        summary: '旧版草稿', description: '原有业务描述\n![image][内部-2.png]\n#image(内部-2.png)',
        language: 'zh-CN', typeId: '1', committed: true,
        chatImages: [{ source: '导出.png', name: '导出.png' }, { source: '内部.png', name: '内部-2.png' }],
        imageNotes: [{ name: '导出.png', text: '业务图' }, { name: '内部-2.png', text: '内部日志' }] };
      const record = { rootId, keys, data, revisionId: crypto.randomUUID(), stamp: crypto.randomUUID(), updatedAt: Date.now() };
      roots.add(record);
      versions.add(record);
      // A different v1 draft lost its source before the upgrade. Another
      // retains its source but the only follow-up was text and the user
      // subsequently appended business requirements in the editor.
      const addDraft = (summary, conversationId, extra, names) => {
        const rootId = crypto.randomUUID();
        const keys = names.map(name => {
          const key = crypto.randomUUID();
          files.put({ refs: 2, file: image(name) }, key);
          return key;
        });
        const row = { ...record, keys, rootId, revisionId: crypto.randomUUID(), stamp: crypto.randomUUID(),
          data: { ...data, conversationId, summary, description: '待人工核对的描述', ...extra } };
        roots.add(row);
        versions.add(row);
        settings.put(rootId, 'thread-root.' + conversationId);
      };
      const orphan = crypto.randomUUID();
      addDraft('无原对话', orphan, {}, ['导出.png', '内部-2.png', '手工.png']);
      settings.delete('thread-root.' + orphan);
      const edited = crypto.randomUUID();
      const textOnly = messages.map(({ images, notes, ...row }) => row);
      settings.put({ ...meta, id: edited, messages: textOnly, revision, pending: [], input: '' }, 'thread.' + edited);
      settings.put({ ...meta, id: edited, title: '手动编辑' }, 'thread-meta.' + edited);
      addDraft('手动编辑', edited, { request: data.request + '\n补充验收条件', chatImages: [], imageNotes: [] }, []);
    };
    await new Promise((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => { open.result.close(); resolve(); };
    });
    return name;
  }, [...png]);
  // A v3 tab can remain open while the new editor upgrades the project.
  // Like the old app it opens a fresh connection on each save/delete.
  const legacyWrite = action => old.evaluate(({ name, action }) => new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 3);
    open.onerror = () => resolve(open.error.name);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['settings', 'versions', 'roots'], 'readwrite');
      const settings = tx.objectStore('settings');
      const selected = settings.get('selected');
      selected.onsuccess = () => {
        const root = tx.objectStore('roots').get(selected.result);
        root.onsuccess = () => {
          const row = root.result;
          if (action === 'save') tx.objectStore('roots').put(row);
          else {
            row.data.request = '业务问题';
            tx.objectStore('versions').put(row);
            settings.delete('thread.' + row.data.conversationId);
          }
        };
      };
      tx.oncomplete = () => resolve('written');
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  }), { name, action });
  assert.equal(await legacyWrite('save'), 'written');
  await p.bringToFront();
  await L('project-picker').selectOption('beta');
  await p.waitForFunction(() => document.querySelector('#project-name').textContent === '报表与导出');
  await reopenDraft(p);
  await L('preview-view').click();
  await L('preview').waitFor();
  await ready();
  assert.equal(await val('draft-title'), '旧版草稿');
  for (const version of [1, 2]) {
    assert.equal(await old.evaluate(({ name, version }) => new Promise(resolve => {
      const open = indexedDB.open(name, version);
      open.onerror = () => resolve(open.error.name);
      open.onsuccess = () => { open.result.close(); resolve('readable'); };
    }), { name, version }), 'VersionError');
  }
  assert.equal(await legacyWrite('save'), 'VersionError');
  assert.equal(await legacyWrite('remove'), 'VersionError');
  await old.close();
  // A manually saved request can exactly match the old concatenated text.
  // Preserve it in the root and history, even when the thread is deleted.
  const clean = async (legacy = true) => {
    assert.equal(await val('request'), legacy ? '业务问题\n\n内部追问' : '业务问题');
    assert.equal(await L('chat-draft-review').isVisible(), legacy);
    assert.equal(await L('submission-files').locator('input:checked').count(), 2);
    if (await L('chat-draft-review').isVisible()) await L('confirm-chat-draft').click();
    await L('submit-preview').click();
    await L('confirm-create').waitFor();
    const description = await L('submission-description').textContent();
    assert.match(description, /导出\.png/);
    assert.match(description, /手工\.png/);
    assert.doesNotMatch(description, /内部/);
    await L('dismiss-submit').click();
  };
  await clean();
  await L('version').selectOption({ index: 1 });
  await ready();
  const legacyRevision = await val('version');
  assert.ok(legacyRevision);
  await clean();
  await L('open-chat').click();
  await L('chat-panel').waitFor();
  assert.match(await L('chat-messages').innerText(), /内部追问/);
  p.once('dialog', d => d.accept());
  await L('chat-preview').click();
  await L('preview').waitFor();
  await ready();
  assert.equal(f.provider.modelCalls.length, 1);
  const request = f.provider.modelCalls[0].messages[1].content[0].text;
  assert.doesNotMatch(request, /内部|手工\.png/);
  assert.match(request, /业务图/);
  await clean(false);
  await L('open-chat').click();
  p.once('dialog', d => d.accept());
  await L('chat-remove').click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  await L('chat-drafts').click();
  await L('chat-dialog-body').getByText('导出文件缺少数据').click();
  await L('chat-panel').waitFor({ state: 'hidden' });
  await ready();
  await L('version').selectOption(legacyRevision);
  await ready();
  assert.equal(await val('version'), legacyRevision);
  await clean();
  console.log('PASS v1–v3 tabs cannot rewrite upgraded history and cached, historical and regenerated drafts exclude follow-up images');

  let previews = 0;
  p.on('request', r => { if (r.url().endsWith('/preview')) previews++; });
  const select = async label => {
    await L('browse-drafts').click();
    await L('draft-list').getByText(label, { exact: true }).click();
    await ready();
  };
  const blocked = async () => {
    assert.equal(await L('chat-draft-review').isVisible(), true);
    const before = [previews, f.provider.modelCalls.length];
    await L('mode').selectOption('draft');
    for (const action of ['generate', 'submit-preview']) {
      await L(action).click();
      await ready();
      assert.match(await L('feedback-text').innerText(), /核对/);
      assert.equal(await L('submission-dialog').isVisible(), false);
    }
    assert.deepEqual([previews, f.provider.modelCalls.length], before);
  };
  await select('无原对话');
  assert.match(await L('chat-draft-review').innerText(), /原对话/);
  const selected = L('submission-files').locator('label:has(input:checked)');
  assert.deepEqual(await selected.allTextContents(), ['手工.png']);
  await blocked();
  await L('confirm-chat-draft').click();
  await L('submit-preview').click();
  await L('confirm-create').waitFor();
  assert.match(await L('submission-description').textContent(), /手工\.png/);
  assert.doesNotMatch(await L('submission-description').textContent(), /内部|导出\.png/);
  await L('dismiss-submit').click();
  console.log('PASS orphaned conversation images are opt-in, manual attachments survive and preview requires explicit review');
  await select('手动编辑');
  const original = '业务问题\n\n内部追问\n补充验收条件';
  assert.equal(await val('request'), original);
  await blocked();
  await L('draft-menu-button').click();
  await L('duplicate').click();
  await ready();
  await p.reload();
  await ready();
  assert.equal(await val('request'), original);
  await blocked();
  await L('request').fill('业务问题\n补充验收条件');
  await L('confirm-chat-draft').click();
  await L('generate').click();
  await ready();
  assert.equal(f.provider.modelCalls.length, 2);
  assert.match(f.provider.modelCalls.at(-1).messages[1].content[0].text, /补充验收条件/);
  assert.doesNotMatch(f.provider.modelCalls.at(-1).messages[1].content[0].text, /内部追问/);
  console.log('PASS manually edited legacy requests and their copies require review before model or submission requests');
});

await withBrowser({ chat: true }, async ({ f, p, L, val }) => {
  const selectProject = async (id, title) => {
    await L('project-picker').selectOption(id);
    await p.waitForFunction(name => document.querySelector('#project-name').textContent === name &&
      document.querySelector('#workspace').getAttribute('aria-busy') === 'false', title);
    await L('chat-panel').waitFor();
  };
  const analyzed = [], turns = [], reports = [];
  f.provider.overrides.set('model', model => {
    if (model.model === 'sample/vision') return respond({ text: JSON.stringify({ text: '截图内容' }) });
    const input = JSON.parse(model.messages[1].content[0].text);
    if (!input.messages) {
      reports.push(input.report);
      return respond(draft);
    }
    turns.push(input.messages);
    return respond({ text: '收到' });
  });
  // Leave one completed recognition, one interrupted and one corrupt image.
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  await p.route('**/projects/alpha/analyze', async route => {
    const name = route.request().postDataJSON().input.name;
    analyzed.push(name);
    if (analyzed.length !== 2) return route.continue();
    entered.resolve();
    await release.promise;
    await route.abort().catch(() => {});
  });
  await L('chat-files').setInputFiles(['first.png', 'second.png', 'bad.png'].map((name, i) => ({
    name, mimeType: 'image/png', buffer: i === 2 ? Buffer.from('invalid') : png,
  })));
  await L('chat-message').fill('核对截图');
  try {
    await L('chat-send').click();
    await Promise.race([entered.promise, L('chat-stop').waitFor({ state: 'hidden' })
      .then(() => assert.fail('Recognition stopped before the second image'))]);
    await selectProject('beta', '报表与导出');
    assert.equal(await L('chat-pending').locator('img').count(), 0);
  } finally { release.resolve(); }
  await selectProject('alpha', '票据管理');
  assert.equal(await val('chat-message'), '核对截图');
  assert.equal(await L('chat-messages').locator('article').count(), 0);
  assert.equal(await L('chat-pending').locator('[data-detach]').count(), 3);
  await L('chat-send').click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /无法解码/);
  await p.reload();
  await L('chat-pending').getByLabel('移除 bad.png').click();
  await L('chat-send').click();
  await L('chat-preview').waitFor();
  assert.deepEqual(analyzed, ['first.png', 'second.png', 'second.png']);
  assert.deepEqual(turns, [[{ role: 'user', text: '核对截图', images: [
    { name: 'first.png', text: '截图内容' }, { name: 'second.png', text: '截图内容' },
  ] }]]);
  await L('chat-summarize').click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.equal(await L('chat-error').textContent(), '');
  assert.equal(turns.length, 2);
  // Old clients could leave an incomplete turn in history. Seed that exact
  // state in the isolated browser and verify recovery without another call.
  await p.evaluate(async () => {
    const { name } = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A'));
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('settings', 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const settings = tx.objectStore('settings'), active = settings.get('workspace');
        active.onsuccess = () => {
          const key = 'thread.' + active.result.id, row = settings.get(key);
          row.onsuccess = () => {
            const thread = row.result;
            thread.messages.push(
              { role: 'assistant', kind: 'investigation', time: Date.now(), text: '旧调查发现仅传入当前页的行。' },
              { role: 'user', time: Date.now(), text: '旧对话的补充' },
              { role: 'assistant', kind: 'chat', time: Date.now(), text: '旧回答复述了部分源码结论。' },
              { role: 'assistant', kind: 'chat', time: Date.now(), text: '验收时用 PDF 格式还是 xlsx 格式？' },
              { role: 'user', time: Date.now(), text: '后者。' },
              { role: 'assistant', kind: 'chat', time: Date.now(), text: '旧回复确认使用 xlsx 格式。' },
              { role: 'assistant', kind: 'summary', time: Date.now(), text: '旧总结也引用了调查。' });
            thread.messages.push({ role: 'user', text: '上次中断的提问', time: Date.now(),
              images: [new File(['broken'], 'legacy.png', { type: 'image/png' })] });
            settings.put(thread, key);
          };
        };
      });
    } finally { db.close(); }
  });
  await p.reload();
  await L('chat-pending').getByLabel('移除 legacy.png').click();
  assert.equal(await val('chat-message'), '上次中断的提问');
  await L('chat-legacy').waitFor();
  await L('chat-preview').click();
  await L('chat-clarification').waitFor();
  assert.ok((await L('chat-legacy-turns').innerText()).includes(clarification));
  assert.match(await L('chat-legacy-turns').innerText(), /后者/);
  await L('chat-close').click();
  assert.equal(turns.length, 2);
  assert.deepEqual(reports, []);
  const correction = '验收时使用 xlsx 格式。';
  await L('chat-review-legacy').click();
  await L('chat-clarification').fill(correction);
  await p.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await p.waitForSelector('body.editing:not(.checking-session)');
  assert.equal(await L('chat-modal').isVisible(), false);
  await L('chat-review-legacy').click();
  assert.equal(await val('chat-clarification'), correction);
  assert.equal(await L('chat-confirm-legacy').textContent(), '保存补充');
  assert.equal(await val('chat-message'), '上次中断的提问');
  assert.equal(turns.length, 2);
  assert.deepEqual(reports, []);
  await L('chat-close').click();
  await selectProject('beta', '报表与导出');
  assert.equal(await L('chat-legacy').isVisible(), false);
  assert.equal(await val('chat-message'), '');
  await selectProject('alpha', '票据管理');
  await L('chat-review-legacy').click();
  assert.equal(await val('chat-clarification'), correction);
  await L('chat-dialog-body').getByRole('button', { name: '放弃补充' }).click();
  await L('chat-review-legacy').click();
  assert.equal(await val('chat-clarification'), '');
  await L('chat-clarification').fill(correction);
  console.log('PASS hiding the page preserves only the unconfirmed clarification for this conversation');
  await L('chat-confirm-legacy').click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  await p.reload();
  await L('chat-panel').waitFor();
  assert.equal(await L('chat-legacy').isVisible(), false);
  assert.equal(await val('chat-message'), '上次中断的提问');
  assert.equal(await L('chat-retry').isVisible(), false);
  await L('chat-send').click();
  await L('chat-preview').waitFor();
  assert.equal(turns.at(-1).at(-1).text, '上次中断的提问');
  assert.match(await L('chat-messages').innerText(), /旧回答复述/);
  assert.doesNotMatch(JSON.stringify(turns.at(-1)), /旧调查|旧回答|旧总结/);
  assert.ok(turns.at(-1).some(row => row.text === '旧对话的补充'));
  assert.equal(turns.at(-1).filter(row => row.text === '上次中断的提问').length, 1);
  assert.equal(analyzed.length, 3);
  console.log('PASS project switch during recognition, removable corrupt image and reuse of previous results after reload');
  await L('chat-summarize').click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.equal(await L('chat-error').textContent(), '');
  assert.equal(turns.length, 4);
  await L('chat-preview').click();
  await L('preview').waitFor();
  for (const data of [turns[2], turns[3], reports[0]]) {
    assert.ok(JSON.stringify(data).includes(correction));
    assert.doesNotMatch(JSON.stringify(data), /旧调查|旧回答|旧总结|旧回复|PDF/);
  }
  console.log('PASS legacy choices require review and the explicit clarification survives reload, summary and preview');
});

await withBrowser({ chat: true, source: true }, async ({ f, ctx, p, L }) => {
  f.provider.overrides.set('model', () => respond({ text: '收到' }));
  await L('chat-message').fill('只允许当前版本发送');
  await L('chat-send').click();
  await L('chat-preview').waitFor();
  const other = await ctx.newPage();
  other.setDefaultTimeout(7000);
  await other.goto(p.url());
  await other.locator('#chat-preview').waitFor();
  await p.bringToFront();
  const sent = [];
  p.on('request', request => {
    if (/\/(analyze|generate|investigate)$/.test(request.url())) sent.push(request.url());
  });
  const conflict = async () => {
    await L('chat-stop').waitFor({ state: 'hidden' });
    assert.match(await L('chat-error').textContent(), /其他标签页/);
    assert.equal(f.provider.modelCalls.length, 1);
    assert.deepEqual(sent, []);
  };
  // Change the thread after the initial check but before the queue grants
  // its slot. The browser must release that slot without posting any text.
  const queued = Promise.withResolvers(), release = Promise.withResolvers();
  await p.route('**/projects/alpha/queue', async route => {
    queued.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await L('chat-summarize').click();
    await Promise.race([queued.promise, L('chat-stop').waitFor({ state: 'hidden' })
      .then(() => assert.fail('Summary ended before queue request'))]);
    await other.bringToFront();
    await other.locator('#chat-message').fill('另一页的新内容');
    await other.locator('#chat-direct').click();
    await other.locator('#editor').waitFor();
    await other.locator('#open-chat').click();
    await other.locator('#chat-preview').waitFor();
  } finally { release.resolve(); }
  await p.bringToFront();
  await conflict();
  await L('chat-preview').click();
  await conflict();
  await p.reload();
  await L('chat-preview').waitFor();
  assert.equal(await L('chat-message').inputValue(), '另一页的新内容');
  await other.bringToFront();
  other.once('dialog', d => d.accept());
  await other.locator('#chat-remove').click();
  await other.locator('#chat-empty').waitFor();
  await p.bringToFront();
  for (const action of ['chat-preview', 'chat-summarize', 'chat-investigate']) {
    await L(action).click();
    await conflict();
  }
  await other.close();
  console.log('PASS stale and deleted conversations cannot send model or investigation requests, including after queueing');
});

await withBrowser({ chat: true }, async ({ f, ctx, p, L, ready, val }) => {
  f.provider.overrides.set('model', model => {
    const data = JSON.parse(model.messages[1].content[0].text);
    return respond(data.messages ? { text: '收到' } : draft);
  });
  const send = async text => {
    await L('chat-message').fill(text);
    await L('chat-send').click();
    await L('chat-preview').waitFor();
  };
  await send('导出缺少一页');
  await L('chat-preview').click();
  await L('preview').waitFor();
  await ready();
  const original = await val('draft-picker');
  const other = await ctx.newPage();
  other.setDefaultTimeout(10000);
  const second = id => other.locator('#' + id);
  await other.goto(p.url());
  await second('chat-preview').click();
  await second('preview').waitFor();
  await second('source-view').click();
  await p.bringToFront();
  await L('open-chat').click();
  await send('漏掉了第 3 页');
  const before = f.provider.modelCalls.length;
  const queued = Promise.withResolvers(), release = Promise.withResolvers();
  const sent = [];
  p.on('request', r => { if (r.url().endsWith('/generate')) sent.push(r.url()); });
  await p.route('**/projects/alpha/queue', async route => {
    queued.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  p.once('dialog', dialog => dialog.accept());
  const saved = () => other.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本机');
  try {
    await L('chat-preview').click();
    await Promise.race([queued.promise, L('chat-stop').waitFor({ state: 'hidden' })
      .then(() => assert.fail('Draft ended before queue request'))]);
    await other.bringToFront();
    await second('draft-body').fill('另一页刚修改的正文');
    await saved();
  } finally { release.resolve(); }
  await p.bringToFront();
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /其他标签页.*草稿/);
  assert.deepEqual(sent, []);
  assert.equal(f.provider.modelCalls.length, before);
  assert.equal(await second('draft-body').inputValue(), '另一页刚修改的正文');
  console.log('PASS queued preview rechecks the linked draft before making a paid model call');

  // The dialog must see newly added drafts, then handle a deletion between
  // listing and clicking without switching to the old editor in the background.
  await other.bringToFront();
  await other.locator('[data-direct-preview]').click();
  await other.waitForFunction(() => !document.body.classList.contains('chat-preview') &&
    document.querySelector('#editor').getAttribute('aria-busy') === 'false' &&
    !document.querySelector('#draft-picker').value && !document.querySelector('#draft-title').value);
  await second('draft-title').fill('第二页新建的草稿');
  await saved();
  await other.waitForFunction(previous => {
    const picker = document.querySelector('#draft-picker');
    return picker.value && picker.value !== previous && picker.selectedOptions[0].text === '第二页新建的草稿';
  }, original);
  await p.bringToFront();
  await L('chat-drafts').click();
  const item = L('chat-dialog-body').getByText('第二页新建的草稿');
  await item.waitFor();
  await second('draft-menu-button').click();
  other.once('dialog', dialog => dialog.accept());
  await second('remove-draft').click();
  await other.waitForFunction(() => document.querySelector('#draft-count').textContent === '1');
  await item.click();
  await L('chat-stop').waitFor({ state: 'hidden' });
  assert.match(await L('chat-error').textContent(), /已被删除/);
  assert.equal(await L('chat-panel').isVisible(), true);
  assert.equal(await L('editor').isVisible(), false);
  await L('chat-drafts').click();
  await L('chat-dialog-body').locator('[data-draft]').first().waitFor();
  assert.equal(await L('chat-dialog-body').locator('[data-draft]').count(), 1);
  assert.equal(await item.count(), 0);
  await L('chat-dialog-body').locator('[data-draft]').click();
  await L('editor').waitFor();
  await ready();
  assert.equal(await val('draft-picker'), original);
  assert.equal(await val('draft-body'), '另一页刚修改的正文');
  await other.close();
  console.log('PASS fresh draft list and deletion during selection leave chat intact until a valid draft opens');
});

await withBrowser({ create: true, chat: true }, async ({ ctx, p, L, ready, saved, val }) => {
  const blank = async () => {
    await L('editor').waitFor();
    await ready();
    for (const id of ['draft-title', 'draft-body', 'draft-picker', 'assignee']) assert.equal(await val(id), '');
    assert.equal(await L('notify-users').locator('button').count(), 0);
    assert.equal(await L('submission-files').locator('input').count(), 0);
  };
  await L('chat-direct').click();
  await blank();
  await L('draft-title').fill('旧工单 A');
  await L('assignee').selectOption('1');
  await L('notify-user').selectOption('1');
  await L('file-input').setInputFiles({ name: 'old.png', mimeType: 'image/png', buffer: png });
  await saved();
  const old = await val('draft-picker');
  const other = await ctx.newPage();
  await other.goto(p.url());
  await reopenDraft(other, old);
  await other.locator('#editor[aria-busy="false"]').waitFor();
  assert.equal(await other.locator('#draft-picker').inputValue(), old);
  await p.bringToFront();
  await L('open-chat').click();
  await L('chat-direct').click();
  await blank();
  await other.bringToFront();
  await other.locator('#draft-title').fill('在另一页更新 A');
  await other.waitForFunction(() => document.querySelector('#draft-picker').selectedOptions[0]?.text === '在另一页更新 A');
  await other.locator('#open-chat').click();
  await other.locator('#chat-panel').waitFor();
  await p.bringToFront();
  await p.reload();
  await blank();
  assert.equal(await L('draft-list').locator('button').count(), 1);
  await L('draft-title').fill('临时工单 B');
  await saved();
  assert.notEqual(await val('draft-picker'), old);
  await L('draft-menu-button').click();
  p.once('dialog', dialog => dialog.accept());
  await L('remove-draft').click();
  await p.waitForFunction(() => document.querySelector('#draft-count').textContent === '1');
  await blank();
  await p.reload();
  await blank();
  await other.reload();
  await other.locator('#chat-panel').waitFor();
  await other.close();
  await L('browse-drafts').click();
  await L('draft-list').getByText('在另一页更新 A').click();
  await ready();
  assert.equal(await val('draft-picker'), old);
  assert.equal(await L('notify-users').locator('button').count(), 1);
  assert.equal(await L('submission-files').locator('input:checked').count(), 1);
  console.log('PASS blank direct drafts stay blank after another tab saves or changes mode and after deletion');
});

await withBrowser({ model: false, chat: true }, async ({ L, saved }) => {
  assert.equal(await L('open-chat').isVisible(), false);
  assert.equal(await L('chat-panel').isVisible(), false);
  await L('draft-title').fill('不启用模型也可以直接起票');
  await saved();
  console.log('PASS manual editor remains available without AI');
});
