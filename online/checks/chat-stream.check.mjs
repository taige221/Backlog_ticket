import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCompletion, streamReply } from '../worker/chat-stream.js';

const frame = (delta, finish_reason) =>
  'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\r\n\r\n';
const done = 'data: [DONE]\n\n';
const fragmented = text => new Response(new ReadableStream({
  start(controller) {
    for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  },
}));

test('stream handles split UTF-8 and late usage and only exposes public content', async () => {
  const received = [];
  const result = await readCompletion(fragmented(': heartbeat\n\n' +
    frame({ reasoning: 'private', content: '**左' }) + frame({ content: '侧**' }, 'stop') +
    'data: {"choices":[],"usage":{"total_tokens":123}}\n\n' + done), 4096, d => received.push(d));
  assert.deepEqual(received, ['**左', '侧**']);
  assert.equal(result.choices[0].message.content, '**左侧**');
  assert.equal(result.usage.total_tokens, 123);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('split tool arguments remain internal and are reconstructed before validation', async () => {
  const tool = (fn, id) => ({ tool_calls: [{ index: 0, id, function: fn }] });
  const result = await readCompletion(fragmented(
    frame(tool({ name: 'read_file', arguments: '{"fileId":' }, 'call_1')) +
    frame(tool({ arguments: '1}' }), 'tool_calls') + done), 4096, assert.fail);
  assert.deepEqual(result.choices[0].message.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"fileId":1}' } },
  ]);
});

test('incomplete or oversized streams never become finished answers or expose provider errors', async () => {
  const prefix = frame({ content: 'answer' }, 'stop');
  for (const [body, limit] of [[prefix, 4096], [prefix + done, 5], [done, 4096],
    ['data: {"error":{"message":"private"}}\n\n' + done, 4096]]) {
    const response = streamReply(emit => readCompletion(fragmented(body), limit, emit));
    const output = await response.text();
    assert.match(output, /"error":502/);
    assert.doesNotMatch(output, /"result"|private/);
  }
});
