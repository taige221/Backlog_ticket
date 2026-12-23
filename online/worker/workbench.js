import { reply, deny } from '../http.js';
import { digest } from './cookies.js';
import { aiCapabilities, prepareAnalyze, prepareGenerate } from './ai.js';
import { fields, reference } from './metadata.js';
import { reserve, cancel, execute } from './queue.js';

// Stable through sign-ins and key rotation. This label partitions browser data, never authorizes a request.
export const partition = (env, user) => digest(JSON.stringify([env.TICKET_ENV, env.BACKLOG_ORIGIN, user.id]));
export const capabilities = env => ({ draft: true, source: false, create: false, ...aiCapabilities(env) });

async function read(req, limit) {
  if (!req.body || Number(req.headers.get('Content-Length')) > limit) return null;
  const reader = req.body.getReader();
  const decode = new TextDecoder('utf-8', { fatal: true });
  let size = 0, bytes;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      // A single-chunk body needs no copy. Decode larger images only once, after bounding the stream.
      if (!bytes) bytes = value;
      else {
        if (bytes.length < size) {
          const all = new Uint8Array(limit);
          all.set(bytes);
          bytes = all;
        }
        bytes.set(value, size - value.byteLength);
      }
    }
    const data = JSON.parse(decode.decode(bytes?.subarray(0, size)));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : false;
  } catch { return false; }
}

export async function handleDraft(req, env, { user, hash }, project, operation) {
  const actor = await partition(env, user);
  if (actor !== req.headers.get('X-Ticket-Partition')) return deny(409);
  if (operation === 'fields') return reply(await fields(env, user, project));
  // Five 40,000-character CJK issue bodies alone can occupy 600,000 UTF-8 bytes.
  const limit = operation === 'generate' ? 1024 * 1024 : operation === 'analyze' ? 320 * 1024 : 2048;
  const body = await read(req, limit);
  if (!body) return deny(body === null ? 413 : 400);
  if (operation === 'reference') {
    const result = await reference(env, user, project, body.input, body);
    if (body.kind !== 'attachment') return reply(result);
    const { headers } = reply('');
    headers.set('Content-Type', result.type);
    return new Response(result.bytes, { headers });
  }
  const scope = {
    actor, project: project.id, session: hash,
    environment: env.TICKET_ENV, site: env.BACKLOG_ORIGIN, origin: env.PUBLIC_ORIGIN,
    userId: user.id, projectKey: project.key, remoteId: project.backlogProjectId,
  };
  const { job, action, input } = body;
  if (operation === 'queue' || operation === 'cancel') {
    if (Object.keys(body).some(key => key !== 'job' && key !== 'action')) return deny(400);
    if (operation === 'cancel') {
      await cancel(env.DB, scope, job, action);
      return reply({ ok: true });
    }
    const caps = capabilities(env);
    if (action === 'generate' ? !caps.ai : !caps.vision) return deny(503);
    const slot = await reserve(env.DB, scope, job, action);
    return slot ? reply(slot) : deny(429);
  }
  const editor = operation === 'generate' && req.headers.get('X-Ticket-Editor') === '1';
  if (Object.keys(body).some(key => key !== 'job' && key !== 'input')) return deny(400);
  const call = operation === 'generate' ? prepareGenerate(env, input, { editor, projectKey: project.key }) : prepareAnalyze(env, input);
  return reply(await execute(env.DB, scope, job, operation, call, Number(env.AI_DAILY_LIMIT || 0)));
}
