import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDraftPrompt } from '../src/core/prompt.js';
import { createModelRequest, sourceTools, appendModelResponse, appendToolResult } from '../src/core/model.js';
import { parseModelDraft, validateDraft, formatDraft, assertDraftWording } from '../src/core/draft.js';
import { matchesTemplateStructure } from '../src/core/templates.js';

const promptOptions = {
  report: '翻译成日文', language: 'ja', textFormattingRule: 'markdown',
  ticketRules: '工单规则', writingRules: '写作规则', images: [],
};

test('共享提示只取旧稿票面字段，不带本机附件路径、调查证据和未选择的关联资料', () => {
  const previous = {
    summary: '导出异常', category: 'QA', description: '## 現象\nCSV 日期不一致', unknowns: ['日期口径'],
    attachments: ['/private/LOCAL_ONLY.png'], source: { evidence: ['LOCAL_ONLY'] },
    references: { material: 'LOCAL_ONLY' },
  };
  const prompt = buildDraftPrompt({ ...promptOptions, previous, translating: true });
  const input = JSON.parse(prompt.request);
  assert.deepEqual(input.previousDraft, { summary: '【QA】导出异常', description: previous.description, unknowns: previous.unknowns });
  assert.deepEqual(input.requiredHeadings, ['## 現象']);
  assert.doesNotMatch(prompt.request, /LOCAL_ONLY/);
  assert.match(prompt.instructions, /日本語/);
  assert.match(prompt.instructions, /本次无代码工具/);
  const { body } = createModelRequest({ name: 'fixture', protocol: 'chat-completions' }, prompt);
  assert.equal(Object.hasOwn(body, 'tools'), false);
});

for (const protocol of ['responses', 'chat-completions']) {
  test(`共享协议支持序列化后续接工具结果并解析终稿（${protocol}）`, () => {
    const responses = protocol === 'responses';
    const model = { protocol, name: 'fixture', apiKey: 'LOCAL_ONLY', baseUrl: 'https://test.invalid' };
    const prompt = buildDraftPrompt({ ...promptOptions, snapshot: { revision: 'v1' } });
    const request = createModelRequest(model, prompt, { tools: sourceTools(400) });
    assert.equal(request.endpoint, responses ? 'responses' : 'chat/completions');
    assert.doesNotMatch(JSON.stringify(request), /LOCAL_ONLY|test\.invalid/);
    const call = { name: 'search_code', arguments: '{"query":"csvDate"}' };
    const result = appendModelResponse(request, responses
      ? { output: [{ type: 'function_call', call_id: 'a', ...call }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: call }] } }] });
    assert.deepEqual(result.calls, [{ id: 'a', ...call }]);

    const resumed = JSON.parse(JSON.stringify(request));
    appendToolResult(resumed, result.calls[0].id, ['export.js']);
    const history = responses ? resumed.body.input : resumed.body.messages;
    assert.deepEqual(history.at(-1), responses
      ? { type: 'function_call_output', call_id: 'a', output: '["export.js"]' }
      : { role: 'tool', tool_call_id: 'a', content: '["export.js"]' });
    const text = JSON.stringify({ summary: '日付の相違', description: ['## 現象', { orderedSteps: ['一覧を開く', 'CSV を出力する'] }], unknowns: [] });
    const answer = appendModelResponse(resumed, responses
      ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] });
    assert.deepEqual(answer.calls, []);
    const draft = validateDraft({ ...parseModelDraft(answer.text, 'markdown'), version: 1, attachments: [], language: 'ja' });
    assertDraftWording(draft.description, 'markdown');
    assert.ok(matchesTemplateStructure(draft.description, '## 現象', 'markdown'));
    assert.match(formatDraft(draft), /1\. 一覧を開く\n2\. CSV を出力する/);
  });
}
