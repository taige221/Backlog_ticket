import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client } from '../ui/api.js';

// Run the real browser draft validation, with no model or external network.
function writingModel(t, description) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/queue')) return Response.json({ ready: true });
    assert.equal(url, '/api/projects/alpha/generate');
    requests.push(JSON.parse(init.body).input);
    return Response.json({ summary: '导出数据不完整', description, unknowns: [] });
  });
  const api = client({ id: 'alpha' }, 'fixture', new AbortController().signal);
  return { api, requests };
}

const input = { mode: 'draft', request: '导出范围', language: 'zh-CN', format: 'markdown', template: '' };
const conclusion = '只导出当前页。';

test('checked findings remain local, preserve template headings, and use the project format', async t => {
  const { api, requests } = writingModel(t, '## 现象\n数据缺失。');
  const result = await api.generate({ ...input, template: '## 现象' }, { conclusion });
  assert.equal(result.description, '## 现象\n数据缺失。\n\n## 代码调查（静态，未运行验证）\n\n只导出当前页。');
  assert.equal((await api.generate(input)).description, '## 现象\n数据缺失。');
  const ja = await api.generate({ ...input, language: 'ja', format: 'backlog' }, { conclusion: '現在のページのみ出力。' });
  assert.ok(ja.description.endsWith('\n\n** コード調査（静的調査のみ、動作未検証）\n\n現在のページのみ出力。'));
  const en = await api.generate({ ...input, language: 'en', format: 'plain' }, { conclusion: 'Current page only.' });
  assert.ok(en.description.endsWith('\n\nCode investigation (static review only, not runtime-tested)\n\nCurrent page only.'));
  assert.doesNotMatch(JSON.stringify(requests), /只导出当前页|現在のページのみ出力|Current page only/);
});

test('a finding already present in the generated text is labeled exactly once', async t => {
  const { api } = writingModel(t, '导出内容不全。\n\n' + conclusion);
  const result = await api.generate(input, { conclusion });
  assert.equal(result.description.split(conclusion).length, 2);
  assert.match(result.description, /静态，未运行验证/);
});

test('a selected finding cannot be silently dropped or truncated at the draft size limit', async t => {
  const { api } = writingModel(t, '字'.repeat(39999));
  await assert.rejects(api.generate(input, { conclusion }), /调查结论.*40000/);
});

import { compactMessages, conversationMessages, investigationMessages, report } from '../ui/conversation-context.js';
import { findingPrefix } from '../ai-limits.js';

test('source questions exclude trailing assistant guesses and use chat capacity instead of the ticket report limit', () => {
  const user = text => ({ role: 'user', text });
  const thread = { messages: [
    user('问'.repeat(11000)), { role: 'assistant', text: '答'.repeat(11000) },
    user('补'.repeat(11000)), { role: 'assistant', text: '选'.repeat(11000) },
    user('第二个，电子申请做成的展示权限是什么？'),
    { role: 'assistant', text: '这是 Backlog 插件吗？' },
    { role: 'assistant', kind: 'summary', text: '需要确认插件。' },
  ] };
  assert.throws(() => report(thread), { code: 'CONTEXT_TOO_LONG' });
  const messages = investigationMessages(thread);
  assert.equal(messages.length, 5);
  assert.equal(messages.at(-1).text, thread.messages[4].text);
  assert.doesNotMatch(JSON.stringify(messages), /插件|整理业务问题/);
});

test('finding boundaries use the projected conversation including its label and preserve ordinary message limits', () => {
  const user = text => ({ role: 'user', text });
  const item = { kind: 'investigation', role: 'assistant', text: '调'.repeat(40000), runId: 'run' };
  const messages = [user('问'.repeat(12000)), item, user('补'.repeat(8000 - findingPrefix.length))];
  const result = () => conversationMessages({ messages });
  assert.equal(result()[1].finding, item.text);
  messages.at(-1).text += '多';
  assert.throws(result, { code: 'CONTEXT_TOO_LONG' });
  assert.equal(conversationMessages({ messages }, false).length, 2);
  messages[0].text += '多';
  assert.throws(() => conversationMessages({ messages }), /12000/);
  messages[0].text = '提问';
  item.text += '多';
  assert.throws(result, /40000/);
});

test('long chat automatically summarizes only the projected prefix and preserves the last question and local history', async () => {
  const cache = {};
  const rows = Array.from({ length: 137 }, (_, i) =>
    ({ role: i % 2 ? 'assistant' : 'user', text: String(i) + '问'.repeat(600) }));
  const original = structuredClone(rows);
  let calls = 0;
  const summarize = async batch => {
    calls++;
    assert.equal(batch[0].role, 'user');
    assert.ok(batch.length <= 120 && batch.reduce((n, r) => n + r.text.length, 0) <= 60000);
    return '已总结';
  };
  const result = await compactMessages(rows, summarize, cache);
  assert.ok(result.length <= 120);
  assert.equal(result[1].text, '已总结');
  assert.equal(result.at(-1), rows.at(-1));
  assert.deepEqual(rows, original);
  const count = calls;
  assert.deepEqual(await compactMessages(rows, summarize, cache), result);
  assert.equal(calls, count);
  rows[0].text = '已变化';
  await compactMessages(rows, summarize, cache);
  assert.ok(calls > count);
});

test('conversation and later searches retain the exchange without including it in the ticket', () => {
  const finding = { role: 'assistant', kind: 'investigation', runId: 'new', text: '已核实' };
  const thread = { messages: [{ role: 'user', text: '业务描述' }, finding,
    { role: 'assistant', text: '其他调查的回答', context: 'followup', followupFor: 'old' },
    { role: 'user', text: '请解释', context: 'followup', followupFor: 'new' }] };
  assert.deepEqual(conversationMessages(thread).map(m => m.finding ?? m.text), ['业务描述', '已核实', '请解释']);
  thread.messages.push({ role: 'assistant', text: '解释结论', context: 'grounded', followupFor: 'new' },
    { role: 'user', text: '那第二个呢？', context: 'business' });
  assert.deepEqual(investigationMessages(thread).map(m => m.finding ?? m.text),
    ['业务描述', '已核实', '请解释', '解释结论', '那第二个呢？']);
  assert.deepEqual(conversationMessages(thread, false).map(m => m.text), ['业务描述', '那第二个呢？']);
  assert.doesNotMatch(report(thread), /已核实|其他调查|请解释|解释结论/);
});
