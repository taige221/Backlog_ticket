import { el } from './editor-view.js';

// Keep styling commands on the ordinary text-edit path, including autosave,
// conflict detection and protection against overwriting manual edits.
function formatSelection(command) {
  const field = el('draft-body');
  if (field.hidden || field.disabled || field.readOnly) return;
  const { value, selectionStart: start, selectionEnd: end } = field;
  const text = value.slice(start, end);
  const mark = { bold: '**', italic: '*', strike: '~~', code: '`' }[command];
  let replacement, offset, length;
  if (mark) {
    replacement = mark + text + mark;
    offset = mark.length;
    length = text.length;
  } else if (command === 'link') {
    replacement = '[' + text + '](https://)';
    offset = text ? text.length + 3 : 1;
    length = text ? 8 : 0;
  } else {
    const newline = start && value[start - 1] !== '\n' ? '\n' : '';
    const prefix = i => command === 'number' ? i + 1 + '. ' : command === 'quote' ? '> ' : '- ';
    replacement = newline + text.split('\n').map((line, i) => prefix(i) + line).join('\n');
    offset = text ? newline.length : replacement.length;
    length = replacement.length - offset;
  }
  field.focus();
  if (value.length - text.length + replacement.length > field.maxLength) {
    field.setCustomValidity('正文长度已达上限，请缩短后再设置格式。');
    field.reportValidity();
    field.setCustomValidity('');
    return;
  }
  // Native insertion records an undo step and fires input itself.
  // setRangeText alone bypasses the browser's edit history.
  if (!document.execCommand?.('insertText', false, replacement)) {
    field.setRangeText(replacement, start, end);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  field.setSelectionRange(start + offset, start + offset + length);
}

export function workbenchNav({ on, signal, fields, capabilities, history, updateScope }) {
  const dialog = el('draft-dialog');
  const search = el('draft-search'), list = el('draft-list'), empty = el('draft-empty');
  const editor = el('editor');
  const busy = () => editor.getAttribute('aria-busy') === 'true';
  const close = () => dialog.close();

  function filter() {
    const term = search.value.trim().toLocaleLowerCase();
    for (const row of list.querySelectorAll('button')) {
      row.hidden = !row.textContent.toLocaleLowerCase().includes(term);
    }
    empty.hidden = !term || !!list.querySelector('button:not([hidden])') || !list.querySelector('button');
    empty.textContent = '没有匹配的草稿';
  }

  // A pending autosave can replace the rows while the user is searching.
  const updates = new MutationObserver(filter);
  function resetSearch() {
    updates.disconnect();
    search.value = '';
  }

  async function browse() {
    if (busy() || document.body.classList.contains('checking-session') || document.querySelector('dialog[open]')) return;
    // The conversation owns the transition out of a thread, including saving
    // pending questions and checking whether a linked draft is still current.
    if (!el('chat-panel').hidden) return el('chat-drafts').click();
    if (document.body.classList.contains('chat-preview')) {
      return document.querySelector('[data-drafts-preview]').click();
    }
    search.value = '';
    list.hidden = true;
    empty.textContent = '正在读取本机草稿…';
    empty.hidden = false;
    dialog.showModal();
    try {
      await history();
      if (signal.aborted || !dialog.open) return;
      filter();
      updates.observe(list, { childList: true });
      list.hidden = false;
      list.scrollTop = 0;
    } catch (error) {
      if (!signal.aborted) empty.textContent = error.message || '未能读取草稿，请重试。';
    }
  }
  on('search-drafts', 'click', browse);
  on('browse-drafts', 'click', browse);
  on('close-drafts', 'click', close);
  on(dialog, 'close', () => { if (!dialog.open) resetSearch(); });
  on(search, 'input', () => { if (!list.hidden) filter(); });
  on(search, 'keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      close();
    }
  });
  on(list, 'click', event => { if (event.target.closest('button')) close(); });
  on(document, 'keydown', event => {
    if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) ||
        event.isComposing || event.altKey || event.shiftKey || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    browse();
  });
  on(document, 'visibilitychange', () => { if (document.hidden) close(); });
  signal.addEventListener('abort', () => { close(); resetSearch(); }, { once: true });

  // These are local shortcuts. Generation still requires an explicit click
  // after reviewing the materials, the model and the sending scope.
  const switchTo = view => editor.querySelector('[data-view="' + view + '"]').click();
  function materials(id) {
    switchTo('sources');
    if (id === 'material') el('extra').open = true;
    el('sources').scrollIntoView({ block: 'start' });
    el(id).focus();
  }
  on('organize-ticket', 'click', () => {
    const mode = el('mode');
    if (el('draft-body').value.trim()) {
      // Keep the existing opt-in for reusing sources on a revision.
      if (mode.value === 'draft') el('reuse').checked = true;
      mode.value = 'organize';
    } else {
      mode.value = 'draft';
    }
    updateScope();
    materials(mode.value === 'draft' ? 'request' : 'instruction');
  });
  on('jump-related', 'click', () => materials('related'));
  on('jump-material', 'click', () => materials('material'));
  on('attach-ticket', 'click', () => el('add-files').click());
  on('back-ticket', 'click', () => {
    switchTo('ticket');
    editor.scrollTop = 0;
    el('draft-title').focus({ preventScroll: true });
  });
  on('return-chat', 'click', () => el('open-chat').click());
  el('organize-ticket').hidden = !capabilities.ai;
  el('priority-row').hidden = !capabilities.create;
  el('format-tools').hidden = fields.format !== 'markdown';
  on('format-tools', 'click', event => {
    const button = event.target.closest('[data-format]');
    if (button) formatSelection(button.dataset.format);
  });
}
