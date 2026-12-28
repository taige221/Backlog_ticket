import { streamReply } from './chat-stream.js';
import { reply, deny } from '../http.js';
import { aiClientVersion } from '../ai-limits.js';
import { digest } from './cookies.js';
import { aiCapabilities, prepareAnalyze, prepareGenerate } from './ai.js';
import { fields, reference } from './metadata.js';
import { submission } from './submission.js';
import { reserve, cancel, execute } from './queue.js';
import { investigate } from './investigation.js';
import { withCatalog } from './model-catalog.js';

// Stable through sign-ins and key rotation. This label partitions browser data, never authorizes a request.
export const partition = (env, user) => digest(JSON.stringify([env.TICKET_ENV, env.BACKLOG_ORIGIN, user.id]));
export function capabilities(env) {
  const ai = aiCapabilities(env);
  return { draft: true, source: ai.ai && env.ALLOW_SOURCE === 'true', create: env.ALLOW_CREATE === 'true', ...ai };
}

async function read(req, limit, binary = false) {
  // A binary POST can still be streaming from Pages. Read only to the
  // boundary before rejecting it, so an early close doesn't hide the 413.
  const length = Number(req.headers.get('Content-Length'));
  if (!req.body || (!binary && length > limit)) return null;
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
          const all = new Uint8Array(binary && length >= size && length <= limit ? length : limit);
          all.set(bytes);
          bytes = all;
        }
        bytes.set(value, size - value.byteLength);
      }
    }
    if (binary) return bytes?.subarray(0, size) ?? false;
    const data = JSON.parse(decode.decode(bytes?.subarray(0, size)));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : false;
  } catch { return false; }
}

export async function handleDraft(req, env, { user, hash }, project, operation) {
  const actor = await partition(env, user);
  if (actor !== req.headers.get('X-Ticket-Partition')) return deny(409);
  if (operation === 'fields') return reply(await fields(env, user, project));
  const submit = ['preview', 'upload', 'create', 'status', 'reconcile'].includes(operation);
  if (submit && env.ALLOW_CREATE !== 'true') return deny();
  // Five 40,000-character CJK issue bodies alone can occupy 600,000 UTF-8 bytes.
  const streaming = req.headers.get('Accept') === 'application/x-ndjson' && ['generate', 'investigate'].includes(operation);
  const limit = streaming ? 4 * 1024 * 1024 : submit ? (operation === 'upload' ? 10 * 1024 * 1024 : 320 * 1024)
    : ['generate','investigate'].includes(operation) ? 1024 * 1024 : operation === 'analyze' ? 320 * 1024 : 2048;
  const body = await read(req, limit, operation === 'upload');
  if (!body) return deny(body === null ? 413 : 400);
  // A tab may still have a legacy draft in memory without opening IndexedDB.
  if (streaming) {
    const step = operation === 'investigate' && body.op === 'step';
    if (!step && (operation !== 'generate' || !['chat', 'summary'].includes(body.input?.mode))) return deny(400);
    // The extra bytes are only for transient compressed screenshots.
    const plain = step ? { ...body, pictures: undefined } : { ...body, input: { ...body.input, pictures: undefined } };
    if (new TextEncoder().encode(JSON.stringify(plain)).length > 1024 * 1024) return deny(413);
  }
  // Check both sides of the queue and each paid investigation step. Allow
  // cancellation and receipt recovery even while old tabs are being retired.
  if ((['queue', 'generate', 'analyze'].includes(operation) ||
      (operation === 'investigate' && ['start', 'step'].includes(body.op))) &&
      req.headers.get('X-Ticket-Client') !== aiClientVersion) {
    return reply({ error: 'client_outdated' }, 412);
  }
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
    userId: user.id, projectKey: project.key, projectName: project.name, remoteId: project.backlogProjectId,
  };
  if (operation === 'investigate') {
    // Older tabs expect a ticket draft in response to a chat investigation.
    if (body.op === 'start' && body.input?.purpose === 'conversation') return reply({ error: 'client_outdated' }, 412);
    if (body.op === 'start') env = await withCatalog(env);
    if (!capabilities(env).source && !['ack', 'cancel'].includes(body.op)) return deny(503);
    if (streaming) return streamReply(onText => investigate(env, scope, body, false, onText));
    return reply(await investigate(env, scope, body, req.headers.get('X-Ticket-Editor') === '1'));
  }
  if (submit) {
    try {
      return reply(await submission(env, user, project, scope, operation, body, req.headers));
    } catch (error) {
      if (error.status === 422) {
        // create() converts all post-claim failures to pending. Only an
        // explicit pre-send rejection may unlock the matching local attempt.
        const code = error.code || 'SUBMISSION_INVALID';
        return reply({ message: error.message, code, ...(operation === 'create' && { outcome: 'not_sent' }) }, 422);
      }
      throw error;
    }
  }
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
  if (operation === 'generate') env = await withCatalog(env);
  if (Object.keys(body).some(key => key !== 'job' && key !== 'input')) return deny(400);
  const call = operation === 'generate' ? prepareGenerate(env, input, {
    editor, projectKey: project.key, projectName: project.name,
  }) : prepareAnalyze(env, input);
  if (streaming) {
    return streamReply(onText => execute(env.DB, scope, job, operation, () => call(onText), Number(env.AI_DAILY_LIMIT || 0)));
  }
  try {
    return reply(await execute(env.DB, scope, job, operation, call, Number(env.AI_DAILY_LIMIT || 0)));
  } catch (error) {
    if (operation !== 'generate' || error.status !== 502) throw error;
    // Never forward provider errors, model text or validation details.
    const failure = ['truncated', 'draft_format', 'conversation_format'].includes(error.modelFailure) ? error.modelFailure : 'upstream';
    return reply({ failure }, 502);
  }
}
