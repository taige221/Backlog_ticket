import { imageCopy } from './image.js';
import { compactMessages, businessTurns, notes, legacyTurns, report, conversationMessages, investigationMessages } from './conversation-context.js';
import { checkScreenshots } from '../../src/core/limits.js';
import { conversationView } from './conversation-view.js';
import { closeBeforeRemoval, investigateConversation, restoreConversation } from './investigation.js';

const el = id => document.getElementById(id);
const uuid = () => crypto.randomUUID();
const blank = () => ({ id: uuid(), input: '', title: '', messages: [], pending: [], include: false });
const shots = thread => thread.messages.flatMap(m => m.images || []);
// Older clients saved a user turn before recognizing its images. A project
// switch could strand that turn in history with no way to remove a bad file.
function recoverImages(thread) {
  const unfinished = thread.messages.filter(row => !row.directImages && row.images?.some(file =>
    !row.notes?.some(note => note.name === file.name)));
  if (!unfinished.length) return false;
  thread.messages = thread.messages.filter(row => !unfinished.includes(row));
  thread.input = [...unfinished.map(row => row.text), thread.input].filter(Boolean).join('\n\n');
  thread.pending.unshift(...unfinished.flatMap(row => row.images));
  thread.pendingNotes = [...unfinished.flatMap(row => row.notes || []), ...(thread.pendingNotes || [])];
  return true;
}
export function conversation({ signal, on, capabilities, project, store, api, picker, namedImage, fields,
  openEditor, refreshDrafts, generateDraft }) {
  const panel = el('chat-panel'), chooser = el('model-search'), effort = el('model-effort');
  const chooserHome = chooser.parentElement;
  let thread = blank(), threads = [], controller, timer, status = '', error = '';
  let summaryCache = {};
  const copies = new WeakMap();
  async function copy(file) {
    if (!copies.has(file)) copies.set(file, await imageCopy(file));
    return copies.get(file);
  }
  let serial = 0, written = 0, saving = Promise.resolve();
  const model = () => capabilities.models?.find(m => m.id === picker.value);
  const checkThread = () => store.checkThread(thread);
  const pendingFollowup = () => thread.followup && (thread.input.trim() || thread.pending.length);
  // Explicit follow-ups reuse a finding without starting another search.
  const sendScope = () => capabilities.source && !thread.followup ? thread.sourceScope : null;
  const finding = () => {
    if (!capabilities.source) return;
    const item = thread.messages.findLast(m => m.kind === 'investigation' || m.kind === 'sourceRequest');
    if (item?.kind === 'investigation' && !item.warning) return item;
  };
  function render() {
    if (signal.aborted || panel.hidden) return;
    const last = thread.messages.at(-1);
    view.render({ thread, threads, status, error, busy: !!controller, model: model(), effort: effort.value,
      scope: sendScope(), legacy: legacyTurns(thread), canInclude: !!finding(),
      retry: last?.role === 'user' && last.kind !== 'clarification' && (last.kind !== 'sourceRequest' || capabilities.source) });
  }
  function notify(text) {
    status = text;
    render();
  }
  function failed(reason) {
    error = reason.message || '操作未完成，请重试。';
    render();
  }
  function persist() {
    clearTimeout(timer);
    if (serial === written) return saving;
    const target = thread, version = serial;
    const write = saving.catch(() => {}).then(async () => {
      if (version <= written) return;
      const snapshot = structuredClone(target);
      target.stamp = await store.saveThread(snapshot);
      written = version;
      const { id, title, updatedAt, stamp } = target;
      threads = [{ id, title, updatedAt, stamp }, ...threads.filter(t => t.id !== id)];
    });
    saving = write;
    return write;
  }
  function changed(revise = false) {
    if (revise) thread.revision = uuid();
    thread.updatedAt = Date.now();
    serial++;
    clearTimeout(timer);
    timer = setTimeout(() => persist().then(render, failed), 350);
  }
  function remember(mode) {
    return store.setWorkspace({ mode, id: thread.id });
  }
  function activate(mode) {
    panel.hidden = mode !== 'chat';
    document.body.classList.toggle('chatting', !panel.hidden);
    document.body.classList.toggle('chat-preview', mode === 'preview');
    if (!panel.hidden) render();
    else view.suspend();
  }
  async function select(id, task = signal) {
    await persist();
    const [saved, list] = await Promise.all([id && store.thread(id), store.threads()]);
    signal.throwIfAborted();
    threads = list;
    thread = saved || blank();
    summaryCache = {};
    error = '';
    if (recoverImages(thread)) {
      changed(true);
      error = '上次截图识别未完成，已恢复到输入框。可移除截图后重新发送。';
    }
    if (saved && capabilities.source) {
      try {
        const recovery = await recoverInvestigation(task);
        if (recovery?.pending) error = recovery.pending;
      } catch (reason) {
        // Stopping a read leaves the selected thread and its checkpoint intact.
        error = task.aborted ? '已停止等待。重新打开这段对话可继续核对调查结果。' : reason.message;
      }
    }
    await remember('chat');
    signal.throwIfAborted();
    activate('chat');
    el('chat-message').focus({ preventScroll: true });
  }
  async function run(action, label = '') {
    if (signal.aborted || controller || panel.hidden) return;
    controller = new AbortController();
    const task = AbortSignal.any([controller.signal, signal]);
    error = '';
    notify(label);
    try {
      await action(task);
    } catch (reason) {
      if (!signal.aborted) failed(task.aborted && reason.code !== 'STOP_UNCONFIRMED' ?
        new Error('已停止等待。已发出的模型请求可能仍会计费。') : reason);
    } finally {
      view.stream('');
      controller = null;
      notify('');
    }
  }
  function selection(source = false) {
    if (!model()) throw new Error('请先选择模型。');
    if (source && model().tools === false) throw new Error('请换用支持工具调用的模型再调查代码。');
    return { model: picker.value, reasoningEffort: effort.value };
  }
  const options = (task, beforeSend = checkThread) => ({ signal: task, beforeSend, onQueue(position) {
    if (!task.aborted) notify('AI 正在排队 · 第 ' + position + ' 位');
  } });
  async function recognizePending(task) {
    // Keep the entire turn editable until every image succeeds. Cache each
    // successful recognition with the still-pending file across reloads.
    for (const file of thread.pending) {
      if (thread.pendingNotes?.some(n => n.name === file.name)) continue;
      task.throwIfAborted();
      notify('正在识别截图「' + file.name + '」…');
      const { text } = await api.analyze(file, options(task));
      task.throwIfAborted();
      (thread.pendingNotes ??= []).push({ name: file.name, text });
      changed();
      await persist();
    }
  }
  // Text-only models and manual preview still use the existing image notes.
  // Direct visual chat never needs a second model to answer the question.
  async function fillNotes(task, turns) {
    if (!capabilities.vision) return;
    for (const row of turns) {
      if (!row.directImages) continue;
      for (const file of row.images) {
        if (row.notes?.some(n => n.name === file.name)) continue;
        notify('正在识别截图「' + file.name + '」…');
        const { text } = await api.analyze(file, options(task));
        task.throwIfAborted();
        (row.notes ??= []).push({ name: file.name, text });
        changed();
        await persist();
      }
    }
  }
  async function context(task, selected, source = false) {
    const project = () => source ? investigationMessages(thread, { compact: true }) :
      conversationMessages(thread, !!capabilities.source, { compact: true });
    let rows = project();
    if (!model().vision) {
      const visible = new Set(rows.flatMap(m => (m.images || []).map(i => i.name)));
      await fillNotes(task, thread.messages.filter(m => m.images?.some(file => visible.has(file.name))));
      rows = project();
    }
    const screenshots = async messages => {
      if (!model().vision) return;
      const names = new Set(messages.flatMap(m => (m.images || []).map(i => i.name)));
      if (!names.size) return;
      const pictures = [];
      for (const file of shots(thread)) {
        if (names.has(file.name)) pictures.push(await copy(file));
      }
      return pictures;
    };
    if (summaryCache.model !== selected.model) summaryCache = { model: selected.model };
    const messages = await compactMessages(rows, async batch => {
      notify('正在压缩较早的对话，原文保留在本机…');
      const result = await api.converse({ mode: 'summary', ...selected, messages: batch,
        pictures: await screenshots(batch) }, { ...options(task), onText: () => {} });
      return result.text;
    }, summaryCache);
    return { messages, pictures: await screenshots(messages) };
  }
  async function answer(task, kind, result) {
    view.stream('');
    task.throwIfAborted();
    picker.used(picker.value);
    thread.messages.push({ role: 'assistant', kind, time: Date.now(), ...result });
    if (kind === 'investigation') {
      const wasIncluded = thread.include;
      thread.include = false;
      thread.followup = false;
      changed(wasIncluded);
    } else changed(result.context !== 'followup');
    await persist();
  }
  async function ask(task, mode = 'chat', retry = false) {
    const scope = mode === 'chat' && !retry && sendScope();
    const selected = selection(!!scope);
    const followup = mode === 'chat' && (retry ? thread.messages.at(-1)?.context === 'followup' : thread.followup);
    const source = followup ? finding() : undefined;
    if (followup && !source) throw new Error('当前无法引用调查结论，请检查调查权限。');
    await persist();
    task.throwIfAborted();
    if (mode === 'chat' && !retry) {
      const text = thread.input.trim();
      if (!text && !thread.pending.length) return;
      const turn = { role: 'user', text, context: followup ? 'followup' : 'business',
        ...(scope && { kind: 'sourceRequest' }),
        ...(source?.runId && { followupFor: source.runId }) };
      // Validate the projected context before paid screenshot recognition.
      const projected = { messages: [...thread.messages, turn] };
      conversationMessages(projected, !!capabilities.source, { compact: true });
      if (scope) {
        notify('正在确认调查范围…');
        if (!await prepareInvestigation(task)) return;
        const { repositories } = await api.investigate({ op: 'catalog' }, task);
        const available = new Set(repositories.filter(r => ['ready', 'stale'].includes(r.status)).map(r => r.id));
        if (!available.size || (scope.mode === 'manual' && (!scope.repositories.length ||
            scope.repositories.some(id => !available.has(id))))) {
          throw new Error('调查范围已不可用，请重新选择仓库或切换为「不查源码」。');
        }
        task.throwIfAborted();
      }
      if (model().vision && thread.pending.length) {
        for (const file of thread.pending) await copy(file);
        turn.directImages = true;
      } else await recognizePending(task);
      task.throwIfAborted();
      thread.title ||= text.replace(/\s+/g, ' ').slice(0, 48) || '截图问题';
      thread.messages.push({ ...turn, time: Date.now(), images: thread.pending, notes: thread.pendingNotes });
      thread.followup = false;
      if (scope) thread.include = false;
      delete thread.pendingNotes;
      thread.pending = [];
      thread.input = '';
      changed(!followup);
      render();
      await persist();
      if (scope) return investigate(task, scope);
    }
    task.throwIfAborted();
    const input = await context(task, selected);
    notify(mode === 'summary' ? '正在总结对话…' : '正在思考…');
    const result = await api.converse({ mode, ...input, ...selected }, { ...options(task), onText: view.stream });
    // Source-informed replies stay in the conversation, outside ticket input.
    const prior = capabilities.source && thread.messages.findLast(m => m.kind === 'investigation' && !m.warning && m.runId);
    await answer(task, mode, { ...result, context: followup ? 'followup' : prior ? 'grounded' : 'business',
      ...(prior && { followupFor: prior.runId }) });
  }
  function recoverInvestigation(task, confirmStop) {
    return restoreConversation({ api, store, thread, task, confirmStop,
      save: result => answer(task, 'investigation', result) });
  }
  async function prepareInvestigation(task) {
    await checkThread();
    const recovery = await recoverInvestigation(task, message => confirm(message));
    if (recovery?.pending) throw new Error(recovery.pending);
    return !recovery?.restored;
  }
  async function inspect(task) {
    if (pendingFollowup()) throw new Error('还有未发送的追问。请先发送或取消追问，再重新调查。');
    selection(true);
    await persist();
    if (!await prepareInvestigation(task)) return;
    const { repositories } = await api.investigate({ op: 'catalog' }, task);
    task.throwIfAborted();
    view.scope(repositories, { selected: thread.sourceScope });
  }
  async function configure(task) {
    // Changing the setting never starts a model call or stops a previous run.
    const settings = { settings: true, selected: thread.sourceScope };
    let catalog;
    try {
      catalog = await api.investigate({ op: 'catalog' }, task);
    } catch (reason) {
      task.throwIfAborted();
      // Turning off source access must work even if the catalog is offline.
      return view.scope([], { ...settings, error: reason.message });
    }
    task.throwIfAborted();
    view.scope(catalog.repositories, settings);
  }
  async function investigate(task, scope) {
    await persist();
    await checkThread();
    const selected = selection(true);
    const { messages, pictures } = await context(task, selected, true);
    const body = { ...selected, mode: 'conversation', messages };
    const latest = thread.messages.findLast(m => m.kind === 'investigation');
    const reading = latest && !latest.warning ? latest.reading : undefined;
    task.throwIfAborted();
    await investigateConversation({ api, store, thread, task, body, selection: { ...scope, reading }, notify,
      stream: view.stream, pictures,
      save: result => answer(task, 'investigation', result) });
  }
  async function showEditor(id, preview = false) {
    await persist();
    signal.throwIfAborted();
    const mode = preview ? 'preview' : 'direct';
    await openEditor(id, { mode, id: thread.id }, () => activate(mode));
  }
  async function linkedDraft() {
    await checkThread();
    const id = await store.threadDraft(thread.id);
    const base = id && await store.load(id);
    if (id && !base) throw new Error('关联的草稿已删除，请重新打开对话。');
    return { id, base, language: base?.data.language || store.pref('language', 'zh-CN') };
  }
  async function preview(task) {
    await persist();
    const { id, base, language } = await linkedDraft();
    task.throwIfAborted();
    if (base) {
      const locked = await store.receipt(id) || await store.investigation(id);
      task.throwIfAborted();
      if (locked || base.data.chatRevision === thread.revision) return showEditor(id, true);
    }
    const included = thread.include && finding();
    if (base && !confirm('对话或工单语言有变化。确定更新草稿并保留之前的版本？取消可打开上次编辑的草稿。')) {
      return showEditor(id, true);
    }
    const selected = selection();
    const request = report(thread);
    await fillNotes(task, businessTurns(thread));
    notify('正在整理工单草稿…');
    const input = { ...selected, request, language, images: notes(thread), mode: 'draft', ordinary: true, format: fields.format };
    const beforeSend = () => store.checkPreview(thread, base);
    const turns = businessTurns(thread);
    const draft = await generateDraft({ thread, base, turns, input, options: options(task, beforeSend), conclusion: included?.text });
    task.throwIfAborted();
    picker.used(selected.model);
    await showEditor(draft.rootId, true);
  }

  const actions = {
    input(value) { thread.input = value; changed(); },
    attach(incoming) {
      if (controller) return;
      try {
        const all = [...shots(thread), ...thread.pending];
        checkScreenshots([...all, ...incoming]);
        const names = new Set(all.map(file => file.name.toLowerCase()));
        thread.pending.push(...incoming.map(file => namedImage(file, names)));
        error = '';
        changed();
        render();
      } catch (reason) { failed(reason); }
    },
    detach(index) {
      const [file] = thread.pending.splice(index, 1);
      thread.pendingNotes = thread.pendingNotes?.filter(n => n.name !== file.name);
      changed();
      render();
    },
    clarification(value) {
      thread.clarification = value;
      changed();
    },
    confirmLegacy: text => run(async () => {
      delete thread.clarification;
      if (text) thread.messages.push({ role: 'user', kind: 'clarification', time: Date.now(), text, context: 'business' });
      thread.reviewedThrough = thread.messages.length;
      changed(!!text);
      await persist();
    }),
    followup(value) {
      if (!value && pendingFollowup()) {
        if (!confirm('取消追问会丢弃本次未发送的文字和截图。确定取消吗？')) return;
        thread.input = '';
        thread.pending = [];
        delete thread.pendingNotes;
      }
      thread.followup = value && !!finding();
      error = '';
      changed();
      render();
      el('chat-message').focus();
    },
    send: () => run(task => ask(task)),
    retry: () => thread.messages.at(-1)?.kind === 'sourceRequest' ? actions.inspect() :
      run(task => ask(task, 'chat', true)),
    summarize: () => run(task => ask(task, 'summary')),
    configure: () => run(configure, '正在读取可用仓库…'),
    saveScope(scope) {
      thread.sourceScope = scope;
      // A setting alone should not create an empty entry in chat history.
      if (thread.stamp || thread.messages.length || thread.input || thread.pending.length) changed();
      error = '';
      render();
      el('chat-message').focus({ preventScroll: true });
    },
    inspect: () => run(inspect, '正在读取可用仓库…'),
    investigate: scope => run(task => investigate(task, scope), '正在确认调查范围…'),
    stop: () => controller?.abort(),
    include(value) { thread.include = value && !!finding(); changed(true); },
    preview: () => legacyTurns(thread).length ? view.reviewLegacy() : run(preview),
    newChat: () => run(() => select()),
    select: id => run(task => select(id, task)),
    remove: () => run(async task => {
      await persist();
      const handle = await store.threadRun(thread.id);
      task.throwIfAborted();
      const notice = handle ? '删除会一并停止这段对话中尚未结束的调查。' : '';
      if (!confirm(notice + '删除这段本机对话和对话中的截图？已生成的草稿会保留。')) return;
      if (handle) await closeBeforeRemoval({ api, store, thread, handle });
      task.throwIfAborted();
      await store.removeThread(thread);
      await select();
    }),
    refreshDrafts,
    directDraft: id => run(() => showEditor(id)),
    model() {
      picker.scope(!!sendScope());
      panel.append(chooser);
      el('find-model').click();
    },
    effort(value) {
      effort.value = value;
      effort.dispatchEvent(new Event('change'));
    },
  };
  const view = conversationView({ signal, on, capabilities, project, actions });
  on(chooser, 'close', () => { chooserHome.append(chooser); render(); });
  on('chat-direct', 'click', () => run(() => showEditor()));
  on(document, 'visibilitychange', () => { if (document.hidden) chooser.close(); });
  on(window, 'pagehide', () => controller?.abort());
  on(window, 'beforeunload', event => {
    if (serial === written) return;
    persist().catch(failed);
    event.preventDefault();
    event.returnValue = true;
  });
  function suspend() {
    chooser.close();
    view.suspend();
  }
  signal.addEventListener('abort', () => {
    if (serial !== written) persist().catch(() => {});
    suspend();
    chooser.remove();
    panel.hidden = true;
    document.body.classList.remove('chatting', 'chat-enabled', 'chat-preview');
  }, { once: true });
  document.body.classList.add('chat-enabled');
  return {
    flush: persist, suspend,
    async init(latest, restoring) {
      const saved = await store.workspace();
      signal.throwIfAborted();
      // A draft selection is not a preference for the direct editor. Only
      // resume that editor or its preview in the same browser history entry.
      const resume = store.resumeWorkspace || restoring;
      if (resume && saved?.mode === 'preview' && latest?.data.conversationId === saved.id) {
        thread.id = saved.id;
        activate('preview');
      } else if (!restoring && (!resume || saved?.mode !== 'direct')) await select(saved?.id);
    },
    async open(id) {
      await select(id || (await store.workspace())?.id);
    },
    direct() {
      if (!document.body.classList.contains('chat-preview')) return;
      activate('direct');
      remember('direct').catch(failed);
    },
  };
}
