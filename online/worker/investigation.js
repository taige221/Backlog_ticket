import { chatPictures } from './ai.js';
import { readingMarker, reuseReading } from './chat-reading.js';
import { digest } from './cookies.js';
import { withCatalog } from './model-catalog.js';
import { reserve, execute, cancelInvestigation, cancelWaiting } from './queue.js';
import { investigationSources, sourceCatalog, sourceGuard, pinnedCheck } from './source-d1.js';
import { createInvestigation, investigationModel, modelRound, receiveTools, reportDraft, safeSourceText, toolExcerpts } from './investigation-model.js';
import { createRun, readRun, claimRun, saveRun, endRun, sweepRuns, cancelBeforeStart, executionGuard } from './investigation-store.js';

const operations = {
  catalog: [], start: ['id', 'input', 'mode', 'repositories', 'reading'], step: ['id', 'version', 'requestId', 'retry', 'pictures'],
  status: ['id'], ack: ['id'], cancel: ['id'],
};
const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
function reject(status = 400) {
  throw Object.assign(new Error('Investigation request rejected'), { status });
}

function budget(env) {
  const limit = (name, fallback) => {
    const n = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1) reject(503);
    return n;
  };
  return {
    rounds: limit('SOURCE_MAX_ROUNDS', 12), tools: limit('SOURCE_MAX_TOOLS', 32),
    reads: limit('SOURCE_MAX_READS', 100000), tokens: limit('SOURCE_MAX_TOKENS', 160000),
    seconds: limit('SOURCE_MAX_SECONDS', 1200),
  };
}

// Only count actual D1 metadata. This budget covers source access and queries,
// separate from the queue and checkpoint bookkeeping.
function metered(db, usage) {
  function record(result) {
    usage.reads += result.meta.rows_read;
    return result;
  }
  function wrap(raw) {
    return {
      raw, bind: (...values) => wrap(raw.bind(...values)),
      all: async () => record(await raw.all()),
      first: async () => record(await raw.all()).results[0] ?? null,
      run: async () => record(await raw.run()),
    };
  }
  return {
    prepare: text => wrap(db.prepare(text)),
    batch: async group => (await db.batch(group.map(s => s.raw))).map(record),
  };
}

const messages = {
  unknown: '本轮模型结果未知，继续可能再次计费。',
  choose: '请根据需求选择要调查的仓库后重新开始。未选范围尚未核实。',
  expired: '调查已过期，请使用本地输入重新开始。',
  waiting: '正在等待模型名额。',
  failed: '本轮未能安全完成，未更新草稿。请检查调查范围或缩小需求后重新开始。',
};
const stopped = '已达到本次调查预算，请缩小调查范围后重新开始。';
const chatMessages = {
  failed: '本轮调查未能返回可用的回答。请重试或更换模型。',
  choose: '未取得可核对的源码正文。请补充画面或控件原文，或手动选择相关仓库。',
  conversation_format: '模型返回的回答格式无效，请重新调查或更换模型。',
  conversation_disclosure: '回答包含不能直接展示的内容。请移除敏感信息或外部链接后重试。',
};
const reviewMessages = {
  checking: '正在核对草稿中的事实、依据和格式。',
  correcting: '草稿未通过核验，正在修订。修订后会重新核验。',
  truncated: '核验输出连续被截断，原稿已保留。请缩小调查范围或更换模型后重新调查。',
  rejected: '草稿未通过证据或格式核验，已保留原稿。请补充关键条件或资料后重新调查。',
};

function reviewWarning(reason) {
  const message = {
    unsupported: '部分结论缺少可核实的依据，请对照原始资料确认。',
    invalid_reference: '部分结论的源码引用无法核实，请确认实际行为。',
    condition: '触发条件尚未核实，请检查各场景下的实际行为。',
    scope: '适用范围尚未核实，请检查各操作入口的区别。',
    missing: '草稿可能遗漏需求，请核对场景和验收条件。',
    format: '请检查模板章节、正文和表格格式。',
    language: '请检查界面文案和工单语言。',
    truncated: '核验回复被截断，请检查草稿中的事实和依据。',
    original: '自动修订未完成，已保留首稿。请检查事实依据和格式。',
    report: '模型未提供完整草稿，已按起票资料整理。请补充细节并核对模板。',
    unchanged: '模型未提供完整修订稿，已保留原文。请核对修改要求。',
  }[reason];
  return '待人工核对。' + (message || '自动核验未完成，请检查草稿中的事实和依据。');
}

// Return an explicit projection, never a checkpoint, lease, provider response,
// search term, context fragment or model-generated status message.
function view(run, status = run?.status) {
  if (!run) reject(403);
  const data = run.data;
  const { rounds = 0, tokens = 0, tools = 0, reads = 0, cost = 0 } = data?.usage ?? {};
  const needsReview = status === 'done' && !!data?.reviewReason;
  const message = needsReview ? reviewWarning(data.reviewReason) : data?.limited ? stopped :
    (['ready', 'failed'].includes(status) && reviewMessages[data?.reviewPhase]) ||
    (data?.chat && chatMessages[data.chatFailure || status]) || messages[status];
  const repositories = (data?.selected ?? []).map(({ id, label, checkedAt }) => ({
    id, label, checkedAt, ...(data.unread?.includes(id) && { unread: true }),
  }));
  return {
    id: run.id, version: run.version, status, repositories,
    usage: { rounds, tokens, tools, reads, cost },
    ...(data?.state?.chat && data.state.calls?.length && { toolStep: true }),
    ...(message && { message }), ...(needsReview && { needsReview }), ...(status === 'done' && { result: data.result }),
  };
}

async function release(db, token) {
  if (token) await db.prepare('DELETE FROM source_leases WHERE token=?').bind(token).run();
}

export async function sweepInvestigations(db) {
  await sweepRuns(db);
  await db.prepare(`DELETE FROM source_leases WHERE expires<=unixepoch() OR
    (token GLOB 'p4:*' AND expires<unixepoch()+7140 AND NOT EXISTS
      (SELECT 1 FROM investigations WHERE data IS NOT NULL AND expires>unixepoch()
       AND json_extract(data,'$.token')=source_leases.token))`).run();
}

function validSelection(rows, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 12 || new Set(ids).size !== ids.length ||
      ids.some(id => !rows.some(repo => repo.id === id && repo.status !== 'expired'))) reject(403);
}

async function pin(env, scope, data) {
  const db = env.DB;
  const ids = data.state.repositories;
  validSelection(data.allowed, ids);
  const lease = await investigationSources(db, scope, ids);
  data.token = lease.token;
  data.selected = lease.snapshots.map(row => ({ ...row, label: data.allowed.find(r => r.id === row.id).label }));
  await reuseReading(env, scope, data);
  return lease;
}

async function authorize(db, scope, data, usage) {
  if (!data?.token) return null;
  const check = pinnedCheck(db, scope, data.selected.map(r => r.id), data.token);
  function verify(result) {
    if (usage) usage.reads += result.meta.rows_read;
    check.verify(result);
  }
  verify(await check.statement.all());
  return { statement: check.statement, verify };
}

async function start(env, scope, body, editor) {
  const { id, input, mode, repositories, reading } = body;
  if (reading !== undefined && (input?.mode !== 'conversation' || typeof reading !== 'string' || reading.length > 3960)) reject();
  if (!['auto','manual'].includes(mode) || !Array.isArray(repositories) ||
      (mode === 'auto' && repositories.length) || !['draft','revise','conversation'].includes(input?.mode)) reject();
  const hash = await digest(JSON.stringify(reading ? [mode, repositories, input, reading] : [mode, repositories, input]));
  const prior = await readRun(env.DB, scope, id, 'start');
  if (prior) {
    if (prior.status === 'cancelled' && prior.hash === '') return view(prior);
    if (prior.hash !== hash) reject();
    await authorize(env.DB, scope, prior.data);
    return view(prior);
  }
  const catalog = await sourceCatalog(env.DB, scope);
  if (mode === 'manual') validSelection(catalog, repositories);
  const allowed = catalog.filter(r => r.status !== 'expired' && (mode === 'auto' || repositories.includes(r.id)));
  if (!allowed.length) reject(403);
  const state = createInvestigation(env, input, {
    projectKey: scope.projectKey, projectName: scope.projectName, repositories: allowed, mode,
  });
  // Preserve the start client's formatting contract across resumes. Legacy
  // checkpoints lack this flag and still use the server-side editor.
  if (editor && input.mode !== 'conversation') state.editor = true;
  const data = { state, allowed, ...(reading && { reading }), usage: { rounds: 0, tokens: 0, cost: 0, tools: 0, reads: 0 }, pending: [] };
  if (mode === 'manual') await pin(env, scope, data);
  let saved;
  try {
    saved = await createRun(env.DB, scope, { id, hash, data });
    if (saved.data !== data) await authorize(env.DB, scope, saved.data);
    return view(saved);
  } catch (error) {
    // An ambiguous D1 transport failure may have committed the new run.
    // Leave its pin to the orphan sweep until we can prove it is unused.
    if (!saved && [400, 409, 413, 429].includes(error.status)) await release(env.DB, data.token);
    throw error;
  } finally {
    if (saved && saved.data?.token !== data.token) await release(env.DB, data.token);
  }
}

// One stable, private reservation per session and round. Never let browser
// request IDs select or consume a regular draft's queue slot.
async function jobFor(scope, run) {
  const key = JSON.stringify(['investigate', scope.session, run.id, run.version,
    run.status === 'unknown' ? run.requestId : '']);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  const hex = Array.from(bytes.subarray(0,16), n => n.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8), hex.slice(8,12), '4'+hex.slice(13,16), '8'+hex.slice(17,20), hex.slice(20)].join('-');
}

function over(run, limit, beforeModel = false) {
  const u = run.data.usage;
  return u.reads > limit.reads || u.tools > limit.tools || u.tokens > limit.tokens ||
    u.rounds > limit.rounds || (beforeModel && (u.rounds >= limit.rounds || u.tokens >= limit.tokens)) ||
    Date.now() / 1000 - run.created > limit.seconds;
}

async function step(env, scope, body, previous, onText) {
  const db = env.DB, data = previous.data;
  if (previous.version !== body.version ||
      !(previous.status === 'ready' || (previous.status === 'unknown' && body.retry)) ||
      (previous.requestId === body.requestId && !data?.state?.calls?.length)) {
    await authorize(db, scope, data);
    return view(previous);
  }
  const source = metered(db, data.usage);
  const limit = budget(env);
  const { state, usage } = data;
  const model = !state.calls?.length;
  let images;
  // Tool-only steps deliberately leave the original input and history in D1.
  if (model) {
    env = await withCatalog(env);
    const selection = investigationModel(env, state);
    if (body.pictures !== undefined) {
      if (!state.chat) reject();
      const validated = chatPictures(body.pictures, state.input.messages, selection);
      images = validated.map(({ url }, i) => ({ url, name: body.pictures[i].name }));
    }
  }
  const lease = !model && data.token
    ? await investigationSources(source, scope, data.selected.map(r => r.id), data.token)
    : null;
  const check = model ? await authorize(db, scope, data, usage) : null;
  const job = model && await jobFor(scope, previous);
  if (model && !over(previous, limit, true)) {
    if (!check) {
      const allowed = await sourceCatalog(source, scope);
      if (data.allowed.some(r => !allowed.some(a => a.id === r.id && a.status !== 'expired'))) reject(403);
    }
    const slot = await reserve(db, scope, job, 'generate', { investigation: previous });
    if (!slot?.ready) return view(previous, 'waiting');
  }
  const { claimed, run } = await claimRun(db, scope, { ...body, model }, previous);
  if (!claimed) {
    if (job && run?.status !== 'running') await cancelWaiting(db, scope, job, 'generate');
    await authorize(db, scope, run?.data);
    return view(run);
  }
  let status = 'ready', limited = false, rejected = false, chatFailure;
  try {
    if (over(run, limit, model) || (!model && usage.tools + state.calls.length - data.pending.length > limit.tools)) {
      limited = true;
    } else if (model) {
      const ids = (data.selected ?? data.allowed).map(r => r.id);
      await execute(db, scope, job, 'generate', async () => {
        const firstDraft = state.fallback;
        try {
          // Screen complete lines, including earlier chunks, before publishing.
          // Check the live pinned grant during streaming and again at commit.
          let text = '', sent = 0, checked = 0;
          const emit = state.chat && check && onText ? async delta => {
            text += delta;
            const end = text.lastIndexOf('\n') + 1;
            if (end <= sent || text.length > 40000 || Date.now() - checked < 350 || !safeSourceText(text, state.paths)) return;
            // An explicit revocation must end the run and discard its private
            // state, never look like an interrupted provider stream.
            const grant = await check.statement.all();
            try { check.verify(grant); } catch { reject(403); }
            checked = Date.now();
            onText(text.slice(sent, end));
            sent = end;
          } : undefined;
          await modelRound(env, state, { images, onText: emit });
        } catch (error) {
          if (state.chat) {
            // Only a definite, unusable answer can trigger one new claim.
            // Keep no rejected model content and never replay a network error.
            if (state.restate || !['conversation_disclosure', 'conversation_format'].includes(error.modelFailure) ||
                state.usage.rounds >= limit.rounds || state.usage.tokens >= limit.tokens) throw error;
            state.restate = true;
            return;
          }
          // Deliver only an already screened draft. Complete the normal
          // post-call grant check, budget check and conditional save below.
          const invalidAudit = state.candidate && error.status === 502 && !error.uncertain;
          if (!error.verification && !invalidAudit) throw error;
          const draft = state.candidate ?? state.fallback;
          state.result = draft ?? reportDraft(env, state);
          if (!state.result) throw error;
          if (!draft) rejected = state.input.previous ? 'unchanged' : 'report';
          else rejected = draft === firstDraft ? 'original' : error.reason || 'invalid_review';
        } finally {
          // A timeout or malformed response still consumes a provider attempt.
          state.usage.rounds = usage.rounds + 1;
        }
      }, Number(env.AI_DAILY_LIMIT || 0), [executionGuard(run), sourceGuard(scope, ids, data.token)], check);
      if (state.choose) status = 'choose';
      // pin() already reads back all grants and new leases atomically.
      else if (!check) await pin({ ...env, DB: source }, scope, data);
      if (state.result) status = 'done';
    } else {
      if (!lease || state.calls.length > 8) reject();
      const results = await lease.run(state.calls.slice(data.pending.length));
      usage.tools += results.length;
      if (data.pending.length + results.length === state.calls.length) {
        receiveTools(state, data.pending.concat(results));
        data.pending = [];
      } else data.pending.push(...toolExcerpts(state, results, data.pending.length));
    }
    if (lease) await lease.check();
  } catch (error) {
    status = model && (error.uncertain || error.status === 504) ? 'unknown' : 'failed';
    if (state.chat && ['conversation_format', 'conversation_disclosure'].includes(error.modelFailure)) {
      chatFailure = error.modelFailure;
    }
    if (error.verification === true) rejected = error.reason || 'invalid_review';
    if (error.status === 429) {
      limited = true;
      await cancelWaiting(db, scope, job, 'generate');
    }
  }
  // Account for a billed response even when its draft or tool call was rejected.
  if (model) Object.assign(usage, state.usage);
  limited ||= over(run, limit);
  if (limited && status !== 'unknown') status = 'failed';
  // Drop prompt, file excerpts and raw provider context as soon as possible.
  let next = data;
  if (status === 'done') {
    if (state.chat) {
      const reading = await readingMarker(env, scope, data);
      if (reading) state.result.reading = reading;
    }
    const unread = state.repositories.filter(id => !state.readRepositories.includes(id));
    next = { selected: data.selected, token: data.token, usage, result: state.result, unread,
      ...(rejected && { reviewReason: rejected }) };
  } else if (status === 'failed' || status === 'choose') {
    // Only a fixed reason code survives. Never retain reviewer text or source.
    next = { usage, limited, ...(state.chat && { chat: true, chatFailure }), ...(rejected && {
      reviewPhase: rejected === 'truncated' ? 'truncated' : 'rejected', reviewReason: rejected,
    }) };
  } else if (state.fix || state.candidate) data.reviewPhase = state.fix ? 'correcting' : 'checking';
  let saved;
  try {
    saved = await saveRun(db, scope, run, { data: next, status });
  } catch (error) {
    if (error.status !== 413) throw error;
    saved = await saveRun(db, scope, run, { status: 'failed', data: { usage, limited: true } });
  }
  if (saved?.data?.token !== data.token) await release(db, data.token);
  return view(saved);
}

export async function investigate(env, scope, body, editor = false, onText) {
  const { op, id } = body;
  if (typeof op !== 'string' || !Object.hasOwn(operations, op) || Object.keys(body).some(k => k !== 'op' && !operations[op].includes(k)) ||
      (op !== 'catalog' && !uuid(id)) || (op === 'step' && (!uuid(body.requestId) ||
        !Number.isSafeInteger(body.version) || body.version < 0 ||
        (body.retry !== undefined && typeof body.retry !== 'boolean')))) reject();
  try {
    if (op === 'catalog') return { repositories: await sourceCatalog(env.DB, scope) };
    if (op === 'start') return await start(env, scope, body, editor);
    let run = await readRun(env.DB, scope, id, op);
    if (!run && op === 'cancel') run = await cancelBeforeStart(env.DB, scope, id);
    if (!run) reject(403);
    if (op === 'cancel' || op === 'ack') {
      if (op === 'ack' && run.status !== 'done' && run.status !== 'acked') reject();
      const ended = await endRun(env.DB, scope, id, op);
      if (op === 'cancel') await cancelInvestigation(env.DB, scope, id);
      if (!ended?.data) await release(env.DB, run.data?.token);
      return view(ended);
    }
    if (op === 'step') return await step(env, scope, body, run, onText);
    await authorize(env.DB, scope, run.data);
    return view(run);
  } catch (error) {
    if (error.code === 'SOURCE_DENIED' || error.status === 403) reject(403);
    if (error.status === 409) reject();
    throw error;
  }
}
