// Keep decisions with the draft. A source ID is resolved only against the caller's
// current selection, never against an address or a label supplied by the model.
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = 'dr-' + className;
  if (text != null) el.textContent = text;
  return el;
}

function button(text, action, style = 'button') {
  const el = node('button', style, text);
  el.type = 'button';
  el.addEventListener('click', action);
  return el;
}

function unique(text, needle) {
  if (!needle?.trim()) return false;
  const index = text.indexOf(needle);
  return index >= 0 && text.indexOf(needle, index + 1) < 0;
}

const stale = '正文已修改或片段重复，待重新核对。为保护手改内容，请直接编辑正文。';

// Pin the whole line around the original model span. The span can still be
// unique after a user inserts a negation or changes a condition beside it.
function contextOf(text, anchor) {
  if (!unique(text, anchor)) return null;
  const start = text.indexOf(anchor), end = start + anchor.length;
  const next = text.indexOf('\n', end);
  return [text.slice(text.lastIndexOf('\n', start - 1) + 1, start),
    text.slice(end, next < 0 ? text.length : next).replace(/\r$/, '')];
}

export function bindReview(description, rows = []) {
  return rows.map(row => {
    if (row.context !== undefined) return row;
    const context = contextOf(description, row.anchor);
    // Do not duplicate large paragraphs for every annotation.
    return { ...row, context: context && context[0].length + context[1].length <= 1024 ? context : null };
  });
}

function matchesLine(text, row) {
  const context = contextOf(text, row.anchor);
  if (!context) return false;
  if (row.context !== undefined) {
    return row.context?.[0] === context[0] && row.context?.[1] === context[1];
  }
  // Drafts from before context tracking can safely replace a standalone item.
  if (row.unlinked && row.decision && row.anchor.startsWith('\n\n')) return !context[1];
  return /^\s*(?:(?:\d+[.)]|[+*-]+|#{1,6})\s+)?$/.test(context[0]) && !context[1].trim();
}

// Reusing a source ID must not make the new contents evidence for an old
// paragraph. Retain the old claim with an explicit warning, never a new link.
export function mergeReview({ previous, proposed, description, previousSources = [], sources = [], refreshed = false }) {
  const old = new Map(previousSources.map(s => [s.id, s]));
  const next = new Map(sources.map(s => [s.id, s]));
  const partial = description !== proposed.description;
  const fresh = bindReview(proposed.description, proposed.review).filter(row => !partial || matchesLine(description, row));
  const retained = (previous.review || []).filter(row => row.anchor && description.includes(row.anchor) &&
    !fresh.some(item => item.anchor === row.anchor)).map(row => {
    if (!refreshed || row.outdated) return row;
    const changed = row.ids.some(id => {
      if (id.startsWith('image:')) return false;
      const before = old.get(id), after = next.get(id);
      // The comment text already includes the canonical issue URL and timestamp.
      return !before || !after || before.text !== after.text ||
        (!id.startsWith('comment:') && before.url !== after.url);
    });
    return changed ? { ...row, outdated: true } : row;
  });
  const review = [...retained, ...fresh];
  const unknowns = partial ? [...new Set([...previous.unknowns, ...proposed.unknowns].filter(q =>
    description.includes(q) || review.some(row => row.question === q && !row.decision)))] : proposed.unknowns;
  return { review, unknowns };
}

// This is also used for the preview. No global search-and-replace or new
// generated draft is involved. Undo stores only the exact replaced fragment.
export function reviewChange({ description, unknowns, review }, index, kind, value = '') {
  const row = review[index], { anchor, question, decision } = row;
  const undo = kind === 'undo';
  const adding = !anchor && row.unlinked && !decision;
  if (row.outdated || (!adding && !matchesLine(description, row))) throw new Error(stale);
  if (!question || (undo ? typeof decision?.previous !== 'string' || !Number.isInteger(decision.position) : decision)) {
    throw new Error('请重新核对这条待确认事项。');
  }
  let replacement;
  if (undo) replacement = decision.previous;
  else if (kind === 'keep') {
    const addressed = description.includes(question);
    replacement = addressed ? anchor : anchor + (anchor ? ' ' : '') + question;
  } else {
    replacement = (kind === 'suggestion' ? row.suggestion : value)?.trim();
    if (!replacement) throw new Error('请先填写要写入正文的内容。');
  }
  if (adding && description) replacement = '\n\n' + replacement;
  const offset = adding ? description.length : description.indexOf(anchor);
  const next = description.slice(0, offset) + replacement + description.slice(offset + anchor.length);
  if (next.length > 40_000) throw new Error('应用后正文超过 40,000 字，请先精简。');
  if (!undo && !unique(next, replacement)) throw new Error('新文字与其他段落重复，请自行填写更具体的表述，以便准确撤销。');
  const pending = unknowns.slice(), position = pending.indexOf(question);
  const updated = { ...row, anchor: replacement };
  if (undo) {
    delete updated.decision;
    if (position < 0 && decision.position >= 0) pending.splice(decision.position, 0, question);
    if (position >= 0 && decision.position < 0) pending.splice(position, 1);
  } else {
    updated.decision = { kind, previous: anchor, position };
    if (kind === 'keep' && position < 0) pending.push(question);
    if (kind !== 'keep' && position >= 0) pending.splice(position, 1);
  }
  return { description: next, unknowns: pending, review: review.map((item, i) => i === index ? updated : item) };
}

function addEvidence(section, ids, sources, onImage) {
  if (!ids?.length) return;
  const links = node('div', 'links'), detail = node('div', 'source');
  detail.hidden = true;
  let selected;
  for (const id of new Set(ids)) {
    const source = sources.get(id);
    if (!source) {
      links.append(node('span', 'warning', '资料已移除，待重新核对'));
      continue;
    }
    const { label, image, text, url } = source;
    if (image && onImage) {
      links.append(button(label, () => onImage(id), 'source-button'));
      continue;
    }
    const show = button(label, () => {
      const close = selected === show;
      selected?.setAttribute('aria-expanded', 'false');
      selected = close ? null : show;
      detail.hidden = close;
      detail.replaceChildren();
      if (close) return;
      show.setAttribute('aria-expanded', 'true');
      if (text) detail.append(node('div', 'text', text));
      if (url) {
        let target;
        try { target = new URL(url); } catch { /* Keep the local excerpt even for a missing or invalid link. */ }
        if (target?.protocol === 'https:' && !target.username && !target.password) {
          const link = node('a', '', '查看原票 ↗');
          link.href = target.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          detail.append(link);
        }
      }
      if (!detail.childElementCount) detail.append(node('span', 'warning', '暂无可预览的内容，请重新读取资料。'));
    }, 'source-button');
    show.setAttribute('aria-expanded', 'false');
    links.append(show);
  }
  section.append(links, detail);
}

function addChoices(section, state, index, { onChange, getDescription }) {
  const { decision, suggestion, anchor, question, unlinked } = state.review[index];
  const pending = !decision || decision.kind === 'keep';
  section.classList.add(pending ? 'dr-pending' : 'dr-decided');
  const status = !decision ? '待确认' : pending ? '已保留待确认' : '已确认';
  section.append(node('strong', 'question', status + ' · ' + question));
  if (!onChange) return;
  const actions = node('div', 'actions'), preview = node('div', 'preview');
  const error = node('div', 'warning');
  error.setAttribute('role', 'alert');
  preview.hidden = true;
  section.append(actions, preview, error);

  function start(kind) {
    const custom = kind === 'custom';
    const adding = !anchor && unlinked;
    const changed = () => getDescription && getDescription() !== state.description;
    const input = node('textarea', 'answer');
    const outcome = node('div', 'text');
    const apply = button(kind === 'undo' ? '确认撤销' : '应用到正文', () => {
      if (!section.isConnected) return;
      if (changed()) { error.textContent = stale; return; }
      let next;
      try { next = reviewChange(state, index, kind, input.value); }
      catch (reason) { error.textContent = reason.message; return; }
      onChange(next);
    }, 'apply');
    function refresh() {
      error.textContent = '';
      apply.disabled = true;
      outcome.textContent = '';
      if (changed()) { error.textContent = stale; return; }
      if (custom && !input.value.trim()) return;
      try {
        const result = reviewChange(state, index, kind, input.value);
        const [before, after] = contextOf(state.description, anchor) || ['', ''];
        const replacement = result.review[index].anchor;
        outcome.textContent = replacement ? before + replacement + after : '删除本次追加的文字';
        apply.disabled = false;
      } catch (reason) {
        error.textContent = reason.message;
      }
    }
    const back = button('取消', () => {
      preview.hidden = true;
      preview.replaceChildren();
      actions.hidden = false;
      error.textContent = '';
      actions.querySelector('button')?.focus();
    });
    actions.hidden = true;
    preview.hidden = false;
    preview.replaceChildren();
    if (custom) {
      input.rows = 2;
      input.maxLength = 40_000;
      input.placeholder = '填写完整表述，保留必要的编号或格式';
      input.setAttribute('aria-label', '自行填写正文');
      input.addEventListener('input', refresh);
      preview.append(input);
    }
    const confirm = node('div', 'actions');
    confirm.append(back, apply);
    preview.append(node('span', 'label', adding ? '追加到正文末尾' : '替换后'), outcome, confirm);
    refresh();
    (custom ? input : apply.disabled ? back : apply).focus();
  }
  if (decision) actions.append(button('撤销', () => start('undo')));
  else {
    if (suggestion) actions.append(button('采用建议', () => start('suggestion'), 'apply'));
    actions.append(button('自行填写', () => start('custom')), button('保留待确认', () => start('keep')));
  }
}

export function renderReview(container, options) {
  const { description = '', review = [], sources = [], unknowns = [], onImage } = options;
  const rows = [...review];
  for (const question of unknowns) {
    if (question && !rows.some(row => row.question === question)) {
      // Old drafts have no source map. An unlocated item may be appended
      // explicitly, but must never replace an unrelated part of the draft.
      const anchor = description.includes(question) ? question : '';
      rows.push({ question, anchor, ids: [], unlinked: !anchor });
    }
  }
  container.hidden = !rows.length;
  container.replaceChildren();
  if (!rows.length) return;
  const panel = node('div', 'review');
  const lookup = new Map(sources.map(source => [source.id, source]));
  panel.append(node('strong', 'heading', rows.some(row => row.ids?.length) ? '正文依据与核对' : '待确认事项'));
  rows.forEach((row, index) => {
    const section = node('section', 'item');
    const linked = matchesLine(description, row);
    if (row.anchor && row.anchor !== row.question) section.append(node('div', 'anchor', row.anchor));
    if (row.outdated) {
      section.append(node('div', 'warning', '依据已更新或已移除，待重新核对。此段保留了原稿内容。'));
      if (row.question) section.append(node('div', 'question', row.question));
    } else if (!linked && (!row.unlinked || row.decision)) {
      section.append(node('div', 'warning', stale));
      if (row.question) section.append(node('div', 'question', row.question));
    } else {
      addEvidence(section, row.ids, lookup, onImage);
      if (row.question) addChoices(section, { description, review: rows, unknowns }, index, options);
    }
    panel.append(section);
  });
  container.append(panel);
}

// Enhance the rendered preview only. Never serialize controls or evidence IDs
// into Markdown, clipboard text or the final delivery preview.
export function decoratePreview(container, { review = [], sources = [], onImage, reviewContainer, description }) {
  for (const previous of container.querySelectorAll('.dr-inline')) previous.remove();
  if (!review.length) return;
  const clean = text => text.replace(/[`*]/g, '').trim().replace(/\s+/g, ' ');
  const blocks = [...container.querySelectorAll('p,li,td,pre,dd')].filter(el =>
    !el.closest('.ticket-image') && !el.querySelector('p,li,td,pre,dd'));
  const candidates = blocks.map(el => ({ el, text: clean(el.textContent) }));
  const byId = new Map(sources.map(item => [item.id, item]));
  review.forEach((row, i) => {
    const { ids = [], question, anchor, decision } = row;
    if (!anchor?.trim() || row.outdated || (description != null && !matchesLine(description, row))) return;
    const match = candidates.filter(item => item.text.includes(clean(anchor)));
    if (match.length !== 1 || !unique(match[0].text, clean(anchor))) return;
    const controls = node('span', 'inline');
    function locate(index) {
      const section = reviewContainer?.querySelectorAll('.dr-item')[i];
      const control = index === undefined ? section?.querySelector('.dr-actions button') :
        section?.querySelectorAll('.dr-links button')[index];
      if (control && index !== undefined && control.getAttribute('aria-expanded') !== 'true') control.click();
      (control || section)?.scrollIntoView({ block: 'center' });
      control?.focus({ preventScroll: true });
    }
    ids.map(id => byId.get(id)).filter(Boolean).forEach((source, index) => {
      const label = source.image ? source.label.split(' · ')[0] : source.label;
      const view = button(label, () => source.image && onImage ? onImage(source.id) : locate(index));
      view.title = source.label;
      controls.append(view);
    });
    if (question && (!decision || decision.kind === 'keep')) controls.append(button('待确认', () => locate(), 'pending-link'));
    if (controls.childElementCount) match[0].el.append(controls);
  });
}

function blocks(body) {
  const result = [];
  const backlog = /^(?:\++\s|\{code[}:]|\*{2,6}\s)/m.test(body);
  let fence, previous;
  for (const line of body.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const text = line.trim();
    if (fence) {
      previous.text += line;
      if (fence.test(text)) { fence = null; previous = null; }
      continue;
    }
    if (!text && result.length) {
      result.at(-1).text += line;
      previous = null;
      continue;
    }
    const start = /^(`{3,}|~{3,})/.exec(text);
    if (start) fence = new RegExp('^' + start[1][0] + '{' + start[1].length + ',}$');
    if (/^\{code(?::[^}]*)?\}$/.test(text)) fence = /^\{\/code\}$/;
    let kind = '正文';
    if (fence) kind = '代码段';
    else if (/^\|/.test(text)) kind = '表格';
    else if (backlog && /^\*{1,6}\s/.test(text)) kind = '小标题';
    else if (/^(?:\d+[.)]|[+-]+|\*)\s/.test(text)) kind = '列表';
    else if (/^(?:#{1,6}\s|\*{1,6}\S)/.test(text)) kind = '小标题';
    else if (previous?.kind === '列表' && /^\s/.test(line)) kind = '列表';
    if (!previous || kind !== previous.kind || kind === '小标题' || fence) {
      previous = { kind, text: '' };
      result.push(previous);
    }
    previous.text += line;
  }
  return result;
}

// Use common paragraphs as anchors. Bound the matrix for large pasted files.
function matches(left, right) {
  const n = left.length, m = right.length;
  const result = [];
  if (n * m <= 300_000 && n && m) {
    const width = m + 1;
    const length = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; --i) {
      for (let j = m - 1; j >= 0; --j) {
        const p = i * width + j;
        length[p] = left[i] === right[j] ? 1 + length[p + width + 1] :
          Math.max(length[p + 1], length[p + width]);
      }
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (left[i] === right[j]) result.push([i++, j++]);
      else if (length[i * width + j + 1] > length[(i + 1) * width + j]) ++j;
      else ++i;
    }
  }
  result.push([n, m]);
  return result;
}

export function revisionParts(before, after) {
  const parts = [];
  function add(label, oldText, newText) {
    parts.push({ label, before: oldText, after: newText, changed: oldText !== newText });
  }
  function pair(a, b) {
    if (a?.kind === '列表' && b?.kind === '列表') {
      // An unchanged numbering scheme allows independent edits to individual
      // steps. Keep continuations and nested items with their parent.
      const split = text => text.split(/(?=^(?:\d+[.)]|[+*-])\s)/m);
      const oldItems = split(a.text), newItems = split(b.text);
      const marker = text => /^\S+/.exec(text)?.[0];
      if (oldItems.length === newItems.length && oldItems.every((v, i) => marker(v) === marker(newItems[i]))) {
        oldItems.forEach((item, i) => add('列表第 ' + (i + 1) + ' 项', item, newItems[i]));
        return;
      }
    }
    add((b || a).kind, a?.text || '', b?.text || '');
  }
  add('标题', before.summary, after.summary);
  const left = blocks(before.description), right = blocks(after.description);
  if (left.length + right.length > 1000) {
    add('正文', before.description, after.description);
    return parts;
  }
  const text = block => block.text.trimEnd();
  let i = 0, j = 0;
  for (const [x, y] of matches(left.map(text), right.map(text))) {
    while (i < x || j < y) pair(i < x ? left[i++] : null, j < y ? right[j++] : null);
    if (x < left.length) pair(left[i++], right[j++]);
  }
  // When a paragraph is appended or removed, present its separator as part
  // of the same change instead of a second visually identical before/after.
  for (let i = 2; i < parts.length; i++) {
    const previous = parts[i - 1], current = parts[i];
    if (!previous.changed || previous.before.trimEnd() !== previous.after.trimEnd()) continue;
    const key = !current.before ? 'after' : !current.after ? 'before' : null;
    if (!key) continue;
    const common = key === 'after' ? previous.before : previous.after;
    if (!previous[key].startsWith(common)) continue;
    current[key] = previous[key].slice(common.length) + current[key];
    previous[key] = common;
    previous.changed = false;
  }
  return parts;
}

export function selectedRevision(parts, selected) {
  const value = (part, i) => selected.has(i) ? part.after : part.before;
  const summary = value(parts[0], 0);
  let description = '';
  parts.forEach((part, index) => {
    if (!index) return;
    const text = value(part, index);
    if (text && description && !description.endsWith('\n') && !/^\r?\n/.test(text)) description += '\n\n';
    description += text;
  });
  return { summary, description };
}

export async function chooseRevision(before, after, { signal, warning } = {}) {
  if (signal?.aborted) return null;
  if (before.summary === after.summary && before.description === after.description) return after;
  const parts = revisionParts(before, after);
  const dialog = node('dialog', 'dialog');
  dialog.setAttribute('aria-label', '查看变更');
  const heading = node('div', 'bar'), body = node('div', 'changes'), footer = node('div', 'bar');
  const status = node('span', 'label');
  status.setAttribute('role', 'status');
  const selected = new Set();
  const toggles = [];
  function update() {
    status.textContent = '已选 ' + selected.size + ' / ' + toggles.length + ' 处变更';
  }
  parts.forEach((part, index) => {
    if (!part.changed) return;
    const row = node('label', 'revision');
    const check = node('input');
    check.type = 'checkbox';
    const title = node('span', 'toggle');
    const name = part.label + ' · ' + (part.before ? part.after ? '修改' : '删除' : '新增');
    const action = node('span');
    title.append(check, node('strong', '', name), action);
    check.setAttribute('aria-label', '采用变更 ' + (toggles.length + 1) + ' ' + name);
    function toggle(checked) {
      check.checked = checked;
      if (checked) selected.add(index);
      else selected.delete(index);
      action.textContent = checked ? '采用修订' : '保留原文';
      row.classList.toggle('dr-selected', checked);
    }
    toggles.push(toggle);
    toggle(true);
    check.addEventListener('change', () => { toggle(check.checked); update(); });
    const pair = node('span', 'pair');
    for (const key of ['before', 'after']) {
      const col = node('span', key);
      col.append(node('span', 'label', key === 'before' ? '原文' : '修订后'),
        node('span', 'text', part[key] || '（空）'));
      pair.append(col);
    }
    row.append(title, pair);
    body.append(row);
  });
  function selectAll(value) {
    for (const toggle of toggles) toggle(value);
    update();
  }
  update();
  heading.append(node('strong', 'heading', '查看变更'), button('全部采用', () => selectAll(true)),
    button('全部保留', () => selectAll(false)));
  return new Promise((resolve, reject) => {
    function finish(value) {
      signal?.removeEventListener('abort', cancel);
      dialog.removeEventListener('close', cancel);
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    }
    const cancel = () => finish(null);
    footer.append(status, button('取消', cancel), button('应用所选变更', () => {
      const result = selectedRevision(parts, selected);
      if (result.description.length > 40_000) {
        status.textContent = '合并后超过 40,000 字，请减少内容。';
        return;
      }
      finish(result);
    }, 'apply'));
    if (warning) body.prepend(node('p', 'warning', warning));
    dialog.append(heading, body, footer);
    dialog.addEventListener('close', cancel);
    dialog.addEventListener('cancel', event => { event.preventDefault(); cancel(); });
    document.body.append(dialog);
    try { dialog.showModal(); }
    catch (error) { dialog.remove(); reject(error); return; }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
