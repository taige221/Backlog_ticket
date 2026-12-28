import { waitForQueue } from './ai-task.js';
import { stopUnconfirmed } from './errors.js';
import { editorDraft } from '../../src/core/editor-draft.js';
import { issueList } from '../../src/core/references.js';

const el = id => document.getElementById(id);
const stamp = seconds => seconds ? new Date(seconds * 1000).toLocaleString('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '尚未核对';
const range = repositories => repositories?.map(r => r.label + '（' + (r.unread ? '未读取正文' : stamp(r.checkedAt)) + '）').join('、');
const usage = ({ rounds = 0, tools = 0, tokens = 0, reads = 0, cost = 0 } = {}) =>
  `${rounds} 轮 · ${tools} 次检索 · ${tokens} tokens · 读取 ${reads} 行` +
  (cost > 0 ? ' · 模型用量 $' + cost.toFixed(5) : '');
const describe = state => [range(state.repositories), usage(state.usage)].filter(Boolean).join(' · ');

// The two flows use identical step IDs, polling and lost-response reconciliation.
// Only a user-confirmed recovery in the editor may replay an unknown paid step.
async function driveInvestigation({ api, task, id, input, start, retry, notify, rejected, beforeStep, stream, pictures }) {
  const get = () => api.investigate({ op: 'status', id }, task);
  let state, step;
  if (start) {
    try { state = await api.investigate({ op: 'start', id, input, ...start }, task); }
    catch (error) {
      if ([400, 403, 404, 412, 413, 429].includes(error.status)) { await rejected?.(); throw error; }
      task.throwIfAborted();
      state = await get();
    }
  } else state = await get();
  for (;;) {
    task.throwIfAborted();
    if (state.id !== id) throw new Error('调查任务不匹配，请刷新后重试。');
    const details = describe(state);
    if (!['ready', 'waiting', 'running'].includes(state.status) &&
        !(state.status === 'unknown' && retry === state.version)) return { state, details };
    notify([state.message || (state.status === 'waiting' ? 'AI 正在排队' : '正在调查'), details].join(' · '));
    if (state.status === 'waiting' || state.status === 'running') await waitForQueue(task);
    if (state.status === 'running') { state = await get(); continue; }
    if (step?.version !== state.version || state.status === 'unknown') {
      step = { op: 'step', id, version: state.version, requestId: crypto.randomUUID() };
      if (state.status === 'unknown') step.retry = true;
    }
    retry = undefined;
    if (beforeStep) await beforeStep();
    try {
      state = await api.investigate(pictures && !state.toolStep ? { ...step, pictures } : step, task, stream);
      stream?.('');
    }
    catch (error) {
      task.throwIfAborted();
      if ([400, 403, 404, 413, 429].includes(error.status)) throw error;
      // Never replay a model call blindly. Reconcile one lost response
      // with the checkpoint before allowing any further step.
      state = await get();
      if (state.version === step.version && state.status === 'ready') throw error;
    }
  }
}

function conversationResult(state) {
  const warning = state.needsReview || !state.repositories?.some(repo => !repo.unread) ?
    state.message || '未取得充分的代码依据，请人工核对。' : '';
  // Completed runs saved before the protocol change used description.
  const text = state.result?.text ?? state.result?.description;
  if (typeof text !== 'string' || !text.trim()) throw new Error('未收到有效的调查回答，请重试。');
  return {
    runId: state.id, text, ...(state.result.reading && { reading: state.result.reading }),
    report: '静态调查，未运行验证 · ' + describe(state), warning,
  };
}

// An expired checkpoint may return 400 to an acknowledgement while its
// content-free tombstone is still readable. Do not drop a live run on 400.
async function cleanupConfirmed(api, id, complete, error, signal) {
  if ([403, 404].includes(error.status)) return true;
  if (!complete || error.status !== 400) return false;
  const state = await api.investigate({ op: 'status', id }, signal).catch(() => null);
  signal?.throwIfAborted();
  return state?.id === id && ['expired', 'acked', 'cancelled'].includes(state.status);
}

// Only recovery can interrupt a cleanup retry. An explicit stop must outlive
// the cancelled model request and the tab that started it.
async function closeChat(api, store, threadId, id, complete, recoverySignal) {
  // Start both operations in the same turn. On pagehide the browser may
  // tear down the page before IndexedDB finishes, even for a keepalive fetch.
  const stopping = !complete && store.stopThreadRun(threadId, id).catch(() => {});
  try {
    await api.closeConversationInvestigation(id, complete, recoverySignal);
  } catch (error) {
    recoverySignal?.throwIfAborted();
    if (!await cleanupConfirmed(api, id, complete, error, recoverySignal)) {
      if (complete) return { pending: '调查结果已保存，清理尚未确认。请在网络恢复后重试调查。' };
      throw stopUnconfirmed('停止请求未确认，已发出的模型请求可能仍会计费。请在网络恢复后重新打开对话。');
    }
  } finally {
    // Settle the marker before reporting a failed stop or clearing a confirmed one.
    if (stopping) await stopping;
  }
  await store.forgetThreadRun(threadId, id);
}

export async function closeBeforeRemoval({ api, store, thread, handle }) {
  await store.checkThread(thread);
  const saved = thread.messages.some(m => m.kind === 'investigation' && m.runId === handle.id);
  const result = await closeChat(api, store, thread.id, handle.id, saved);
  if (result?.pending) throw new Error('尚未确认调查资料清理，请在网络恢复后重试删除。');
}

export async function restoreConversation({ api, store, thread, task, save, confirmStop }) {
  const handle = await store.threadRun(thread.id);
  task.throwIfAborted();
  if (!handle) return;
  const { id } = handle;
  if (handle.stopping) return closeChat(api, store, thread.id, id, false, task);
  if (thread.messages.some(m => m.kind === 'investigation' && m.runId === id)) {
    await store.checkThread(thread);
    return closeChat(api, store, thread.id, id, true, task);
  }
  // Recovery is read-only on the model side. Never step or rerun a paid job.
  let state;
  try { state = await api.investigate({ op: 'status', id }, task); }
  catch (error) {
    task.throwIfAborted();
    if (![403, 404].includes(error.status)) throw error;
    await store.forgetThreadRun(thread.id, id);
    return;
  }
  task.throwIfAborted();
  if (state.id !== id) throw new Error('调查任务不匹配，请刷新后重试。');
  if (state.status !== 'done') {
    if (['ready', 'waiting', 'running', 'unknown'].includes(state.status)) {
      const notice = state.status === 'unknown' ? '上轮调查结果未知，重新调查可能再次计费。' :
        '上轮调查尚未结束，可能仍在其他标签页运行。';
      if (!confirmStop) return { pending: notice };
      await store.checkThreadRun(thread, id);
      task.throwIfAborted();
      if (!confirmStop(notice + '确定停止上轮调查并重新选择范围吗？')) return { pending: notice };
      return closeChat(api, store, thread.id, id, false);
    }
    await store.forgetThreadRun(thread.id, id);
    return;
  }
  if (handle.stamp !== thread.stamp) {
    await store.forgetThreadRun(thread.id, id);
    throw new Error('对话已经变更，未将上次调查自动写入新版本。');
  }
  await store.checkThreadRun(thread, id);
  task.throwIfAborted();
  await save(conversationResult(state));
  await closeChat(api, store, thread.id, id, true, task);
  return { restored: true };
}

export async function investigateConversation({ api, store, thread, task, body, selection, notify, save, stream, pictures }) {
  const id = crypto.randomUUID();
  await store.beginThreadRun(thread, { id });
  const checkThread = () => store.checkThreadRun(thread, id);
  let retain = false;
  try {
    const { state } = await driveInvestigation({
      api, task, id, input: body, start: selection, notify, beforeStep: checkThread, stream, pictures,
    });
    if (state.status === 'unknown') throw new Error('本轮结果未知，已停止。重新调查可能再次计费。');
    if (state.status !== 'done') throw new Error(state.message ||
      (state.status === 'choose' ? '请手动选择调查范围后重新发起。' : '调查已停止或过期。'));
    retain = true;
    await checkThread();
    await save(conversationResult(state));
    await closeChat(api, store, thread.id, id, true);
  } catch (error) {
    // A lost status response may hide a completed result. Re-read on
    // recovery instead of cancelling an unobserved success.
    if (!task.aborted && (error.code === 'RESULT_UNKNOWN' || error.status >= 500)) retain = true;
    throw error;
  } finally {
    if (!retain) await closeChat(api, store, thread.id, id, false);
  }
}

export function investigationPanel({ store, api, signal, on, run, notify, current, save, apply, updateScope, view }) {
  const mode = el('investigation-mode'), list = el('repository-list'), hint = el('repository-hint');
  const resume = el('resume-investigation'), discard = el('discard-investigation');
  const notice = el('investigation-recovery'), summary = el('investigation-summary');
  let generation = 0, catalog, pending, retryVersion;

  function clearSelection() {
    generation++;
    mode.value = 'off';
    list.hidden = true;
    list.replaceChildren();
    hint.textContent = '';
    catalog = undefined;
  }
  function reset(report) {
    clearSelection();
    notice.hidden = true;
    summary.hidden = !report;
    summary.textContent = report || '';
    pending = retryVersion = undefined;
  }
  function scope() {
    const plain = ['title', 'translate'].includes(el('mode').value);
    el('investigation').hidden = plain;
    if (plain && mode.value !== 'off') clearSelection();
    if (mode.value === 'off') return '';
    const names = [...list.querySelectorAll('input:checked')].map(item => item.dataset.label);
    const target = mode.value === 'auto' ? '按需求自动选仓' : names.join('、') || '请勾选仓库';
    return '源码调查 · ' + target + '。将向模型发送相关源码片段，可能多轮调用。';
  }
  async function loadCatalog() {
    const seq = ++generation;
    catalog = undefined;
    list.replaceChildren();
    list.hidden = true;
    const auto = mode.value === 'auto';
    hint.textContent = mode.value === 'off' ? '' : '正在读取可用仓库…';
    updateScope();
    if (mode.value === 'off') return;
    try {
      const { repositories } = await api.investigate({ op: 'catalog' });
      if (signal.aborted || seq !== generation) return;
      catalog = repositories.filter(r => ['ready', 'stale'].includes(r.status));
      hint.textContent = !catalog.length ? '暂无可用仓库，请确认授权或等待更新。' :
        auto ? '仅在以下范围内选择。范围不明确时会请你手动选择。' : '选择本次需要调查的仓库。';
      for (const r of repositories) {
        const label = document.createElement(auto ? 'div' : 'label');
        label.className = 'check';
        if (!auto) {
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.value = r.id;
          box.dataset.label = r.label;
          box.disabled = !catalog.includes(r);
          label.append(box);
        }
        const name = document.createElement('span'), meta = document.createElement('small');
        name.textContent = r.label;
        const status = !catalog.includes(r) ? '暂不可用' : r.status === 'stale' ? '可能过期' : '';
        meta.textContent = [r.purpose, '更新于 ' + stamp(r.checkedAt), status].filter(Boolean).join(' · ');
        name.append(meta);
        label.append(name);
        list.append(label);
      }
      list.hidden = !repositories.length;
    } catch (error) {
      if (!signal.aborted && seq === generation) hint.textContent = error.message;
    }
  }
  function choice() {
    if (pending) throw new Error('此草稿有未完成的调查，请先继续或停止。');
    if (mode.value === 'off') return null;
    if (!catalog?.length) throw new Error(hint.textContent || '请等待仓库信息加载完成。');
    const repositories = [...list.querySelectorAll('input:checked')].map(item => item.value);
    if (mode.value === 'manual' && !repositories.length) throw new Error('请至少选择一个可用仓库。');
    if (repositories.length > 12) throw new Error('一次最多调查 12 个仓库，请缩小范围。');
    return { mode: mode.value, repositories };
  }
  function interrupted(message, version) {
    if (signal.aborted) return;
    retryVersion = version;
    notice.hidden = false;
    el('investigation-note').textContent = message;
    resume.textContent = pending.saved ? '重新确认保存' : pending.stopping ? '重试停止' :
      version !== undefined ? '确认重试本轮' : '继续调查';
    discard.hidden = !!(pending.saved || pending.stopping);
  }
  async function forget() {
    await store.forgetInvestigation(pending.rootId, pending.id);
    pending = undefined;
    notice.hidden = true;
  }
  async function close() {
    if (!pending.saved && !pending.stopping) {
      const marker = await store.stopInvestigation(pending.rootId, pending.id).catch(() => null);
      // Try the server even if this browser can no longer write to IndexedDB.
      Object.assign(pending, marker ?? { stopping: true });
    }
    const op = pending.saved ? 'ack' : 'cancel';
    try {
      await api.investigate({ op, id: pending.id });
    } catch (error) {
      // A saved result can expire or be cancelled in a second tab before ack.
      if (!await cleanupConfirmed(api, pending.id, pending.saved, error)) {
        interrupted(pending.saved ? '已保存新版本，尚未确认回收调查资料。' : '停止请求未确认，请重试停止。');
        return;
      }
    }
    await forget();
  }
  // Keep only the editor metadata needed to validate and merge the result on
  // reload. No tool messages, local documents or binary attachments go here.
  function restoreContext(record, context) {
    const { data, files } = record;
    const issues = data.references ?? issueList(data.reference);
    const input = { ...context.input };
    if (input.mode !== 'draft') input.previous = { summary: data.summary, description: data.description };
    if (context.sendOriginal) {
      input.reference = issues;
      input.material = data.material;
    }
    const delivery = { references: { issues, sourceFiles: context.nextImages }, localNames: files.map(file => file.name) };
    return { ...context, input, delivery };
  }
  async function advance(task, context, start, retry) {
    const { id } = pending;
    notice.hidden = true;
    notify('正在确认调查范围…');
    try {
      task.throwIfAborted();
      if (pending.saved || pending.stopping) {
        const saved = pending.saved;
        await close();
        if (!pending) notify(saved ? '已确认保存。' : '已停止调查，原稿已保留。');
        return;
      }
      if (current()?.stamp !== pending.stamp) throw new Error('原稿已经更改，无法用旧调查覆盖。请停止后重新调查。');
      const { input, finish } = editorDraft(context.input, context.delivery);
      const { state, details } = await driveInvestigation({ api, task, id, input, start, retry, notify, rejected: forget,
        beforeStep: () => store.checkInvestigation(pending),
      });
      if (state.status === 'done') {
        const needsReview = state.needsReview === true;
        const result = finish(state.result, { needsReview });
        await store.checkDraft(current());
        task.throwIfAborted();
        const warning = needsReview ? state.message || '待人工核对。请检查草稿中的事实和依据。' : '';
        const report = [!needsReview && state.message, details].filter(Boolean).join(' · ');
        const saved = await apply(task, context, result, { id, report, warning });
        if (signal.aborted) return;
        pending.saved = saved;
        if (saved) resetReport(report);
        await close();
        return;
      }
      if (state.status === 'unknown') {
        interrupted('本轮结果未知，继续可能再次计费。' + details, state.version);
        return;
      }
      await forget();
      if (signal.aborted) return;
      if (state.status === 'choose') {
        view('sources');
        mode.value = 'manual';
        await loadCatalog();
      }
      notify(state.message || (state.status === 'choose' ? '请手动选择调查范围后重新发起。' :
        '调查已停止或过期，原稿已保留。'), true);
    } catch (error) {
      if (!signal.aborted && pending?.id === id) {
        if (task.aborted) {
          await close();
          if (pending?.stopping) throw stopUnconfirmed('停止请求未确认，请重试停止。');
        } else if ([403, 404].includes(error.status)) await close();
        else interrupted(error.message || '调查已暂停，请核对进度。');
      }
      throw error;
    }
  }
  function resetReport(report) {
    summary.textContent = report;
    summary.hidden = false;
    clearSelection();
    updateScope();
  }
  async function restore(task, retry) {
    const record = current();
    if (!record) return;
    const handle = await store.investigation(record.rootId);
    task.throwIfAborted();
    if (!handle) { pending = undefined; notice.hidden = true; return; }
    pending = { ...handle, rootId: record.rootId };
    const closing = handle.saved || handle.stopping;
    if (!closing && record.data.chatReview) {
      interrupted('请先核对旧版草稿中的调查追问和附件，再继续调查。');
      return;
    }
    el('stop-ai').hidden = !!closing;
    await advance(task, closing ? null : restoreContext(record, handle.context), null, retry);
  }
  on(mode, 'change', loadCatalog);
  on(list, 'change', updateScope);
  on(resume, 'click', () => run(async task => { await save(); await restore(task, retryVersion); }, true));
  on(discard, 'click', () => run(async () => {
    await close();
    if (!pending) notify('已停止调查，原稿已保留。');
  }));
  return {
    reset, scope, choice, restore,
    async beforeRemove(rootId) {
      const handle = await store.investigation(rootId);
      if (!handle) return true;
      if (handle.id !== pending?.id) throw new Error('已有调查，请切回当前草稿或刷新后核对。');
      await close();
      return !pending;
    },
    async start(task, selection, context) {
      const record = current();
      const { mode, format, language, template, images, ordinary, model, reasoningEffort } = context.input;
      const handle = { id: crypto.randomUUID(), context: {
        input: { mode, format, language, template, images, ordinary, model, reasoningEffort },
        nextImages: context.nextImages, sendOriginal: context.sendOriginal, compare: context.compare,
      } };
      await store.beginInvestigation(record, handle);
      pending = { ...handle, rootId: record.rootId, stamp: record.stamp };
      await advance(task, context, selection);
    },
  };
}
