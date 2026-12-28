import { reply } from '../http.js';

// Only public answer text crosses this boundary. A partial answer is temporary
// until the caller has committed and sent the terminal result.
export function streamReply(run) {
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      const send = frame => {
        if (!closed) controller.enqueue(encoder.encode(JSON.stringify(frame) + '\n'));
      };
      try {
        const result = await run(delta => send({ delta }));
        send({ result });
      } catch (error) {
        const status = [400, 403, 409, 413, 429, 502, 504].includes(error.status) ? error.status : 503;
        send({ error: status, failure: error.modelFailure === 'truncated' ? 'truncated' : undefined });
      } finally {
        if (!closed) controller.close();
      }
    },
    cancel() { closed = true; },
  });
  const { headers } = reply('', 200, 'application/x-ndjson');
  headers.set('Cache-Control', 'private, no-store, no-transform');
  return new Response(stream, { headers });
}

// Chat completions SSE can split UTF-8, JSON, tool arguments and the usage
// receipt across arbitrary chunks. Never proxy provider frames or reasoning.
export async function readCompletion(response, limit, onText) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  const calls = [];
  // Streaming repeats the provider envelope for every token. Keep the same
  // content budget as JSON and independently bound the transport overhead.
  let payload = 0;
  let buffer = '', content = '', finish, usage, length = 0, done = false;
  const invalid = () => { throw Object.assign(new Error('Incomplete stream'), { status: 502, uncertain: true }); };
  async function event(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    if (!data) return;
    const frame = JSON.parse(data);
    if (frame.error) invalid();
    for (const field of [frame.usage, frame.choices?.[0]?.delta]) {
      if (!field) continue;
      for (const value of Object.values(field)) {
        if (value != null) payload += encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)).length;
      }
    }
    if (payload > limit) invalid();
    if (frame.usage) usage = frame.usage;
    const choice = frame.choices?.[0];
    if (!choice || choice.index > 0) return;
    const { delta = {}, finish_reason: reason } = choice;
    for (const item of delta.tool_calls ?? []) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index > 7) invalid();
      const call = calls[item.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (item.id) call.id = item.id;
      if (item.type && item.type !== 'function') invalid();
      call.function.name += item.function?.name ?? '';
      call.function.arguments += item.function?.arguments ?? '';
    }
    if (typeof delta.content === 'string' && delta.content && !calls.length) {
      content += delta.content;
      await onText(delta.content);
    }
    if (reason) finish = reason;
  }
  try {
    while (!done) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit * 32) invalid();
      const lines = (buffer + decoder.decode(part.value, { stream: true })).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        await event(line);
        if (done) break;
      }
    }
    if (!done) await event(buffer + decoder.decode());
    if (!done || !finish || calls.includes(undefined)) invalid();
    return { usage, choices: [{ finish_reason: finish, message: { role: 'assistant', content, tool_calls: calls } }] };
  } catch (error) {
    if (error.status) throw error;
    invalid();
  } finally {
    reader.cancel().catch(() => {});
  }
}
