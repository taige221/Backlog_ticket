import { effortLabels } from '../../src/core/reasoning.js';
import { renderMarkdown } from './preview.js';

const el = id => document.getElementById(id);
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, className) {
  const element = node('button', text, className);
  element.type = 'button';
  return element;
}

function listThreads(threads, selected) {
  const result = document.createDocumentFragment();
  const today = day.format(Date.now());
  let previous;
  for (const item of threads) {
    const group = day.format(item.updatedAt) === today ? '今天' : '更早';
    if (previous !== group) result.append(node('h3', group));
    previous = group;
    const link = button('', 'chat-thread');
    link.dataset.thread = item.id;
    link.title = item.title || '新对话';
    link.setAttribute('aria-current', String(item.id === selected));
    link.append(el('chat-history').querySelector('svg').cloneNode(true), node('span', link.title));
    result.append(link);
  }
  if (!threads.length) result.append(node('p', '暂无历史对话'));
  return result;
}

export function conversationView({ signal, on, capabilities, project, actions }) {
  const feed = el('chat-feed'), input = el('chat-message'), dialog = el('chat-modal');
  const content = el('chat-dialog-body'), mode = el('chat-effort');
  const photos = new Map();
  let state, renderedModel, renderedThreads, renderedThread, rows = [];
  const hint = capabilities.vision ?
    '截图的压缩副本发送给管理员配置的识图模型。所选对话模型接收对话内容和识图摘要。' :
    '对话内容发送给所选模型。';
  el('chat-intro').textContent = '可以直接提问' + (capabilities.vision ? '，也可以粘贴截图' : '') +
    '。' + (capabilities.source ? '需要核对实现时，可以选择调查源码。' : '');
  el('chat-add').hidden = !capabilities.vision;
  el('chat-investigate').hidden = !capabilities.source;

  function suspend() {
    dialog.close();
    content.replaceChildren();
    el('chat-dialog-title').textContent = '';
    el('chat-compose').classList.remove('dragging');
  }

  function open(title, ...children) {
    if (signal.aborted || document.body.classList.contains('checking-session') ||
      (el('chat-panel').hidden && !document.body.classList.contains('chat-preview'))) return;
    el('chat-dialog-title').textContent = title;
    content.replaceChildren(...children);
    dialog.classList.toggle('chat-lightbox', !!content.querySelector('img'));
    dialog.showModal();
    content.scrollTop = 0;
  }

  function threadClick(event) {
    const row = event.target.closest('[data-thread]');
    if (!row || state.busy) return;
    suspend();
    actions.select(row.dataset.thread);
  }

  on('chat-list', 'click', threadClick);
  on(content, 'click', threadClick);
  on('chat-history', 'click', () => open('本机对话', listThreads(state.threads, state.thread.id)));
  async function showDrafts() {
    const loading = node('p', '正在读取本机草稿…');
    open(project.name + ' · 本机草稿', loading);
    try { await actions.refreshDrafts(); }
    catch (error) { loading.textContent = error.message; return; }
    if (signal.aborted || !dialog.open || !content.contains(loading)) return;
    const rows = Array.from(el('draft-list').querySelectorAll('button'), source => {
      const row = button('', 'chat-draft');
      row.dataset.draft = source.value;
      row.append(node('span', source.title), node('small', source.querySelector('small')?.textContent));
      return row;
    });
    if (!rows.length) {
      content.replaceChildren(node('p', '暂无草稿'));
      return;
    }
    const search = node('input');
    search.id = 'chat-draft-search';
    search.type = 'search';
    search.autocomplete = 'off';
    search.placeholder = '搜索草稿';
    search.setAttribute('aria-label', search.placeholder);
    const empty = node('p', '没有匹配的草稿');
    empty.hidden = true;
    search.onkeydown = event => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        suspend();
      }
    };
    search.oninput = () => {
      const term = search.value.trim().toLowerCase();
      for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(term);
      empty.hidden = rows.some(row => !row.hidden);
    };
    content.replaceChildren(search, ...rows, empty);
    search.focus();
  }
  on('chat-drafts', 'click', showDrafts);
  function reviewLegacy() {
    if (state.busy || !state.legacy.length) return;
    const turns = node('div');
    turns.id = 'chat-legacy-turns';
    for (const message of state.legacy) {
      turns.append(node('p', (message.role === 'user' ? '你：' : 'Ticket AI：') + message.text));
    }
    const label = node('label', '补充已确认的业务内容');
    const field = node('textarea');
    field.id = 'chat-clarification';
    field.rows = 3;
    field.maxLength = 12000;
    field.value = state.thread.clarification ?? '';
    field.placeholder = '例如，把「后者」写成「验收时使用 xlsx 格式」。';
    label.append(field);
    const submit = button('', 'primary');
    submit.id = 'chat-confirm-legacy';
    const cancel = button('', 'outline');
    const labels = () => {
      submit.textContent = field.value.trim() ? '保存补充' : '已核对，无需补充';
      cancel.textContent = field.value ? '放弃补充' : '返回对话';
    };
    labels();
    field.oninput = () => {
      actions.clarification(field.value);
      labels();
    };
    submit.onclick = () => {
      const text = field.value.trim();
      suspend();
      actions.confirmLegacy(text);
    };
    const footer = node('div', '', 'chat-options');
    cancel.onclick = () => { if (field.value) actions.clarification(''); };
    cancel.dataset.cancel = '';
    footer.append(cancel, submit);
    open('核对旧对话', node('p', '旧版 AI 回复可能包含调查结论，不会自动发送。请把依赖这些回复的选择写完整。补充内容将作为你的消息保存在本机，下次发送或起票时使用。'),
      turns, label, footer);
  }
  on('chat-review-legacy', 'click', reviewLegacy);
  const editorBusy = () => el('editor').getAttribute('aria-busy') === 'true';
  on('preview-rail', 'click', event => {
    const target = event.target.closest('button');
    if (!target || editorBusy()) return;
    if (target.hasAttribute('data-drafts-preview')) showDrafts();
  });

  function scope(repositories, { settings = false, selected, error } = {}) {
    const label = node('label', '调查范围');
    const choice = node('select');
    choice.id = 'chat-scope-mode';
    if (settings) choice.add(new Option('不查源码', 'off'));
    choice.add(new Option('按需求自动选择', 'auto'));
    choice.add(new Option('手动选择仓库', 'manual'));
    if (selected) choice.value = selected.mode;
    label.append(choice);
    const list = node('div');
    list.id = 'chat-repositories';
    let available = 0;
    for (const repo of repositories) {
      const item = node('label'), box = node('input'), title = node('span', repo.label);
      box.type = 'checkbox';
      box.value = repo.id;
      box.disabled = !['ready', 'stale'].includes(repo.status);
      box.checked = !box.disabled && !!selected?.repositories.includes(repo.id);
      if (!box.disabled) available++;
      const status = box.disabled ? '暂不可用' : repo.status === 'stale' ? '可能过期' : '';
      const updated = repo.checkedAt ? '更新于 ' + new Date(repo.checkedAt * 1000).toLocaleString('zh-CN') : '';
      title.append(node('small', [repo.purpose, updated, status].filter(Boolean).join(' · ')));
      item.append(box, title);
      list.append(item);
    }
    const submit = button(settings ? '保存设置' : '开始调查', 'primary'), cancel = button('取消', 'outline');
    cancel.dataset.cancel = '';
    submit.id = settings ? 'chat-save-scope' : 'chat-start-investigation';
    const footer = node('div', '', 'chat-options');
    footer.append(cancel, submit);
    const explanation = node('p');
    const disclosure = '将向' + (state.model?.name || '所选模型') + '发送对话和相关源码片段，可能多轮调用。';
    const limit = node('p', '一次最多调查 12 个仓库，请缩小范围。', 'notice');
    limit.id = 'chat-scope-limit';
    const checked = () => Array.from(list.querySelectorAll('input:checked:not(:disabled)'), box => box.value);
    function update() {
      const off = choice.value === 'off', manual = choice.value === 'manual';
      const count = checked().length;
      list.hidden = off;
      limit.hidden = !manual || count <= 12;
      submit.disabled = !off && (!available || (manual && (!count || count > 12)));
      if (!available) explanation.textContent = error || '暂无可用仓库，请确认项目授权或稍后重试。';
      else if (off) explanation.textContent = '普通提问不查源码。仍可在回复后单独点击「调查代码」。';
      else explanation.textContent = (settings ? '仅对当前对话生效。每次发送新问题时，' : '') + disclosure;
    }
    choice.onchange = list.onchange = update;
    submit.onclick = () => {
      const mode = choice.value;
      const value = mode === 'off' ? null : { mode, repositories: mode === 'manual' ? checked() : [] };
      suspend();
      if (settings) actions.saveScope(value);
      else actions.investigate(value);
    };
    update();
    open(settings ? '调查源码' : '调查代码', label, list, explanation, limit, footer);
  }

  on(content, 'click', event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.hasAttribute('data-cancel')) suspend();
    if (target.dataset.draft) {
      suspend();
      if (document.body.classList.contains('chat-preview')) {
        const rows = Array.from(el('draft-list').querySelectorAll('button'));
        if (!editorBusy()) rows.find(row => row.value === target.dataset.draft)?.click();
      } else actions.directDraft(target.dataset.draft);
    }
  });
  on('chat-close', 'click', suspend);
  on(document, 'visibilitychange', () => { if (document.hidden) suspend(); });

  function gallery(files, pending = false) {
    const items = document.createDocumentFragment();
    for (const [index, file] of files.entries()) {
      if (!photos.has(file)) photos.set(file, URL.createObjectURL(file));
      const item = node('div', '', 'chat-photo');
      const preview = button('', 'chat-thumbnail'), image = node('img');
      image.alt = '';
      image.src = photos.get(file);
      preview.title = '查看 ' + file.name;
      preview.append(image, node('span', file.name));
      item.append(preview);
      if (pending) {
        const remove = button('×', 'chat-detach');
        remove.dataset.detach = index;
        remove.setAttribute('aria-label', '移除 ' + file.name);
        remove.disabled = state.busy;
        item.append(remove);
      }
      items.append(item);
    }
    return items;
  }

  on('chat-panel', 'click', event => {
    const remove = event.target.closest('.chat-detach');
    if (remove) actions.detach(Number(remove.dataset.detach));
    const thumb = event.target.closest('.chat-thumbnail');
    if (thumb) open(thumb.querySelector('span').textContent, thumb.querySelector('img').cloneNode());
  });

  function messageRow(message) {
    const assistant = message.role === 'assistant';
    const row = node('article', '', 'chat-row');
    const avatar = assistant ? el('chat-empty').querySelector('.chat-bot').cloneNode(true) :
      document.querySelector('#navigation .avatar').cloneNode(true);
    const body = node('div'), meta = node('div', '', 'chat-meta');
    const kind = message.context === 'followup' ? '调查追问' :
      { summary: '对话总结', investigation: '代码调查', sourceRequest: '调查源码', clarification: '业务补充' }[message.kind];
    meta.append(node('strong', assistant ? 'Ticket AI' : el('user').textContent));
    if (kind) meta.append(node('span', kind));
    const date = node('time', time.format(message.time));
    date.dateTime = new Date(message.time).toISOString();
    date.title = new Date(message.time).toLocaleString('zh-CN');
    meta.append(date);
    const content = node('div', message.text, 'chat-text');
    if (assistant) {
      content.classList.add('chat-markdown');
      renderMarkdown(content, message.text);
    }
    body.append(meta, content);
    if (message.report) body.append(node('p', message.report, 'chat-report'));
    if (message.warning) body.append(node('p', message.warning, 'notice'));
    if (message.images?.length) {
      const images = node('div', '', 'chat-images');
      images.append(gallery(message.images));
      body.append(images);
    }
    row.append(avatar, body);
    return row;
  }

  let partial, partialText = '', frame;
  function stream(delta) {
    if (!delta || signal.aborted) {
      cancelAnimationFrame(frame);
      partial?.remove();
      partial = frame = undefined;
      partialText = '';
      return;
    }
    partialText += delta;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
      if (!partial) {
        partial = messageRow({ role: 'assistant', time: Date.now(), text: '' });
        partial.classList.add('chat-stream');
        el('chat-messages').after(partial);
      }
      renderMarkdown(partial.querySelector('.chat-markdown'), partialText);
      if (bottom) feed.scrollTop = feed.scrollHeight;
    });
  }

  function sendState() {
    el('chat-send').disabled = state.busy || (!input.value.trim() && !state.thread.pending.length);
  }

  function render(next) {
    if (signal.aborted) return;
    state = next;
    const { threads, thread, busy, status, error, model, effort, retry, canInclude } = state;
    const { messages, pending, id } = thread;
    const messageCount = messages.length;
    const switched = renderedThread !== thread;
    const changed = switched || rows.length !== messageCount || rows.some((row, i) => row !== messages[i]);
    const hadScroll = feed.scrollTop;
    const keepBottom = feed.scrollHeight - hadScroll - feed.clientHeight < 10;
    const title = thread.title || '新对话';
    el('chat-title').textContent = title;
    el('chat-title').title = title;
    if (switched || threads !== renderedThreads) {
      el('chat-list').replaceChildren(listThreads(threads, id));
      renderedThreads = threads;
    }
    el('chat-list').inert = busy;
    el('chat-empty').hidden = !!messageCount;
    const active = new Set([...pending, ...messages.flatMap(message => message.images || [])]);
    for (const [file, url] of photos) {
      if (active.has(file)) continue;
      URL.revokeObjectURL(url);
      photos.delete(file);
    }
    // A queue status or local save must not reload images or announce the full chat again.
    if (changed) {
      const log = el('chat-messages');
      if (switched || rows.some((row, i) => row !== messages[i])) log.replaceChildren();
      log.append(...messages.slice(log.childElementCount).map(messageRow));
      rows = messages.slice();
      renderedThread = thread;
    }
    el('chat-pending').replaceChildren(gallery(pending, true));
    el('chat-next').hidden = busy || !messageCount;
    el('chat-legacy').hidden = !state.legacy.length;
    el('chat-followup').hidden = !canInclude || !!thread.followup;
    el('chat-followup-hint').hidden = !thread.followup || busy;
    el('chat-inclusion').hidden = !canInclude;
    el('chat-include').checked = !!(canInclude && thread.include);
    el('chat-summarize').disabled = busy || !messageCount;
    el('chat-remove').hidden = !threads.some(item => item.id === id);
    for (const key of ['new', 'remove', 'history', 'direct', 'drafts', 'add', 'model', 'effort']) {
      el('chat-' + key).disabled = busy;
    }
    el('chat-feedback').hidden = !(status || error || retry || busy);
    el('chat-status').textContent = status || (busy ? '正在处理…' : '');
    el('chat-error').textContent = error || '';
    el('chat-stop').hidden = !busy;
    el('chat-retry').hidden = busy || !retry;
    el('chat-retry').textContent = messages.at(-1)?.kind === 'sourceRequest' ? '重新选择调查范围' : '重试';
    const source = state.scope;
    const sourceLabel = !source ? '不查源码' : source.mode === 'auto' ? '自动选仓' : source.repositories.length + ' 个仓库';
    el('chat-source').hidden = !capabilities.source || !!thread.followup;
    el('chat-source').disabled = busy;
    el('chat-source').classList.toggle('active', !!source);
    el('chat-source').setAttribute('aria-label', '调查源码，' + sourceLabel);
    el('chat-source-label').textContent = sourceLabel;
    el('chat-send-label').textContent = source ? '发送并调查' : '发送';
    const imageHint = model?.vision ? '对话和截图的压缩副本直接发送给所选视觉模型。' : hint;
    const normalHint = imageHint + '对话保存在本浏览器。';
    el('chat-hint').textContent = source ? imageHint + '发送后会调查源码，相关代码片段将发送给所选模型，可能多轮调用。' :
      normalHint + (canInclude ? '可直接追问，模型会收到已有调查回答。' : '');
    el('chat-followup').textContent = source ? '仅本轮不查源码' : '仅对话内追问';
    el('chat-model').textContent = model?.name || '选择模型';
    el('chat-model').title = model?.id || '请选择模型';
    if (renderedModel !== model?.id) {
      renderedModel = model?.id;
      const levels = ['auto', ...(model?.efforts || [])];
      mode.replaceChildren(...levels.map(level => new Option(effortLabels[level] || level, level)));
    }
    el('chat-effort-label').hidden = !model?.efforts?.length;
    mode.value = effort || 'auto';
    el('chat-add').hidden = !canAttach();
    input.placeholder = (thread.followup ? '针对最近的调查结论提问' : messageCount ? '继续追问或补充问题' : '描述遇到的问题') +
      (canAttach() ? '，也可以粘贴或拖入截图…' : '…');
    if (input.value !== thread.input) input.value = thread.input;
    input.readOnly = busy;
    sendState();
    feed.scrollTop = changed || keepBottom ? feed.scrollHeight : hadScroll;
  }

  for (const [id, name] of Object.entries({ new: 'newChat', send: 'send', summarize: 'summarize',
    preview: 'preview', investigate: 'inspect', source: 'configure', model: 'model', retry: 'retry', stop: 'stop' })) {
    on('chat-' + id, 'click', () => actions[name]());
  }
  on('chat-remove', 'click', () => actions.remove(state.thread.id));
  on('chat-include', 'change', event => actions.include(event.target.checked));
  on('chat-followup', 'click', () => actions.followup(true));
  on('chat-exit-followup', 'click', () => actions.followup(false));
  on(mode, 'change', () => actions.effort(mode.value));
  on(input, 'input', () => {
    actions.input(input.value);
    sendState();
  });
  on(input, 'keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    el('chat-send').click();
  });

  const canAttach = () => capabilities.vision || state?.model?.vision;
  if (capabilities.vision || capabilities.models?.some(m => m.vision)) {
    on('chat-add', 'click', () => el('chat-files').click());
    on('chat-files', 'change', event => {
      const files = Array.from(event.target.files);
      event.target.value = '';
      if (files.length) actions.attach(files);
    });
    on('chat-panel', 'paste', event => {
      if (!event.clipboardData?.files.length) return;
      event.preventDefault();
      if (canAttach() && !state.busy) actions.attach(Array.from(event.clipboardData.files));
    });
  }
  on('chat-panel', 'dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (canAttach() && !state.busy) el('chat-compose').classList.add('dragging');
  });
  on('chat-panel', 'dragleave', event => {
    if (!event.currentTarget.contains(event.relatedTarget)) el('chat-compose').classList.remove('dragging');
  });
  on('chat-panel', 'drop', event => {
    event.preventDefault();
    el('chat-compose').classList.remove('dragging');
    if (canAttach() && !state.busy && event.dataTransfer.files.length) {
      actions.attach(Array.from(event.dataTransfer.files));
    }
  });

  signal.addEventListener('abort', () => {
    stream('');
    suspend();
    for (const url of photos.values()) URL.revokeObjectURL(url);
    photos.clear();
    for (const key of ['messages', 'list', 'title', 'pending', 'status', 'error', 'model', 'effort']) {
      el('chat-' + key).replaceChildren();
    }
    input.value = '';
    el('chat-files').value = '';
    el('chat-title').title = '';
    el('chat-model').title = '';
  }, { once: true });
  return { render, stream, scope, suspend, reviewLegacy };
}
