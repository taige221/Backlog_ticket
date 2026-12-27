import { deprecatedFields } from './evidence.js';
import { revisionParts } from './draft-review.js';
import { viewPictures } from './screenshot-tools.js';
import { documentPreview } from './documents.js';
import { attachmentKind, documentType, attachmentParent, maxComments, maxRelatedIssues, suggestedLinks } from './references.js';

export const commentCount = issues => issues.reduce((sum, issue) => sum + (issue.comments?.length || 0), 0);

// Keep previews for the part of the typed list that is still selected. A partially
// entered identifier is handled by the caller before replacing any selections.
export function splitTargets(issues, targets) {
  const retained = [], pending = [];
  for (const { key, commentIds } of targets) {
    const issue = issues.find(item => item.key === key);
    if (!issue) {
      pending.push({ key, commentIds });
      continue;
    }
    const selected = new Map((issue.comments || []).map(row => [row.id, row]));
    const comments = commentIds.map(id => selected.get(id)).filter(Boolean);
    const added = commentIds.filter(id => !selected.has(id));
    retained.push({ ...issue, comments });
    if (added.length) pending.push({ key, commentIds: added });
  }
  return { retained, pending };
}

// Panel actions can happen before all typed tickets or comments have been read.
// Keep the typed order, but never re-add a ticket or comment removed from the panel.
export function panelTargets(targets, before, after) {
  const groups = new Map(targets.map(({ key }) => [key, new Set()]));
  for (const { key } of before) if (!after.some(issue => issue.key === key)) groups.delete(key);
  for (const { key, comments } of after) groups.set(key, new Set(comments.map(row => row.id)));
  for (const { key, commentIds } of splitTargets(before, targets).pending) {
    for (const id of commentIds) groups.get(key)?.add(id);
  }
  return [...groups].map(([key, ids]) => ({ key, commentIds: [...ids] }));
}

// Build the full selection before replacing the current one, even when adding comments to an existing issue.
export async function loadSources(issues, targets, read) {
  const keys = new Set([...issues, ...targets].map(item => item.key));
  if (keys.size > maxRelatedIssues) throw new Error('最多关联 ' + maxRelatedIssues + ' 张工单，已关联 ' + issues.length + ' 张。');
  const next = [...issues];
  for (const { key, commentIds, refresh } of targets) {
    const index = next.findIndex(item => item.key === key);
    const selected = next[index]?.comments || [];
    const ids = new Set([...selected.map(row => row.id), ...commentIds]);
    if (commentCount(next) - selected.length + ids.size > maxComments) throw new Error('最多选择 ' + maxComments + ' 条评论。');
    // Pasting a comment (even the same one) refreshes the whole ticket selection.
    if (index >= 0 && !refresh && !ids.size) continue;
    let target = key;
    try {
      const item = await read(key);
      const comments = [];
      for (const id of ids) {
        target = key + '#comment-' + id;
        comments.push(await read(key, { kind: 'comment', id }));
      }
      next[index < 0 ? next.length : index] = { ...item, comments };
    } catch (error) {
      throw new Error(target + ' 读取失败。' + error.message, { cause: error });
    }
  }
  return next;
}

// Page reads replace matching selections, never select new comments or discard off-page ones.
export function mergeCommentPage(issue, result) {
  const available = new Set(result.attachments.map(file => file.id));
  const latest = new Map(result.comments.map(row => [row.id, row]));
  const comments = (issue.comments || []).map(row => {
    if (latest.has(row.id)) return latest.get(row.id);
    const lost = row.attachmentIds.filter(id => !available.has(id));
    if (!lost.length) return row;
    return { ...row, attachmentIds: row.attachmentIds.filter(id => available.has(id)),
      missingAttachmentIds: [...(row.missingAttachmentIds || []), ...lost] };
  });
  return { ...issue, comments, attachments: result.attachments };
}

function changesSince(before, after) {
  const changes = [], review = [];
  if (before.summary !== after.summary || before.description !== after.description) review.push('标题或正文已更新');
  const previous = new Map((before.comments || []).map(row => [row.id, row]));
  for (const row of after.comments || []) {
    const old = previous.get(row.id);
    if (!old) changes.push('已选评论 #' + row.id);
    else if (old.content !== row.content || old.updated !== row.updated || old.created !== row.created ||
        old.attachmentIds.join() !== row.attachmentIds.join() || old.inferred !== row.inferred ||
        old.missingAttachmentIds?.join() !== row.missingAttachmentIds?.join()) {
      review.push('评论 #' + row.id + ' 已更新');
    }
  }
  // Older saved drafts only know the chosen attachments, not the original catalogue.
  if (!Array.isArray(before.attachments)) return { changes, review };
  const old = before.attachments, files = after.attachments || [];
  for (const file of files) {
    const was = old.find(item => item.id === file.id);
    if (!was) changes.push('新增附件 ' + file.name);
    else if (was.size !== file.size || was.name !== file.name) changes.push('附件已变更 ' + file.name);
  }
  for (const file of old) {
    if (!files.some(item => item.id === file.id)) changes.push('移除附件 ' + file.name);
  }
  return { changes, review };
}

const node = (tag, text = '') => {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
};
function button(text, handler) {
  const element = node('button', text);
  element.type = 'button';
  element.className = 'subtle';
  element.addEventListener('click', handler);
  return element;
}
function checkbox(text, checked, change) {
  const label = node('label', text);
  const box = node('input');
  box.type = 'checkbox';
  box.checked = checked;
  box.addEventListener('change', () => change(box.checked));
  label.className = 'check';
  label.prepend(box);
  return label;
}

// Limit impact hints to explicit citations and exact technical terms that changed.
// A matching field can also be used by unrelated APIs, so never replace it here.
export function affectedDraft(draft, key, parts) {
  if (!draft?.description) return [];
  const cited = new Set(['issue:' + key]);
  const keywords = text => new Set((text || '').match(/\b(?:[a-z]\w*[A-Z]\w*|[A-Z]\w*_[A-Z0-9_]+)\b/g) || []);
  const changed = new Set();
  for (const part of parts) {
    if (part.source) cited.add(part.source);
    const prior = keywords(part.before), next = keywords(part.after);
    const oldTerms = deprecatedFields(part.after);
    for (const word of prior) if (!next.has(word) || oldTerms.has(word)) changed.add(word);
    for (const word of next) if (!prior.has(word)) changed.add(word);
  }
  const hits = new Set();
  for (const row of draft.review || []) {
    if (row.anchor && row.ids?.some(id => cited.has(id)) && draft.description.includes(row.anchor)) hits.add(row.anchor);
  }
  for (const line of [draft.summary, ...draft.description.split('\n')]) {
    if ([...keywords(line)].some(term => changed.has(term))) hits.add(line.trim());
  }
  return [...hits];
}

function showDelta(key, parts, owner, draft) {
  const dialog = node('dialog');
  dialog.className = 'dr-dialog source-delta';
  dialog.setAttribute('aria-label', '查看方案变更');
  const bar = node('div'), title = node('strong', key + ' · 关联资料变更');
  const close = button('关闭', () => dialog.close());
  bar.className = 'dr-bar';
  title.className = 'dr-heading';
  close.className = 'dr-button';
  bar.append(title, close);
  const content = node('div');
  content.className = 'dr-changes';
  content.append(node('p', '核对标题、参数、示例和验收点后再修订。现有草稿会保留。'));
  for (const part of parts) {
    const section = node('section');
    section.append(node('h4', part.label));
    for (const [label, text] of [['上次读取', part.before], ['当前资料', part.after]]) {
      const cell = node('div');
      cell.append(node('small', label), node('p', text || '（空）'));
      section.append(cell);
    }
    content.append(section);
  }
  const affected = affectedDraft(draft, key, parts);
  if (affected.length) {
    const list = node('ul');
    for (const text of affected) list.append(node('li', text));
    content.append(node('h4', '草稿中需核对的内容'), list);
  }
  dialog.append(bar, content);
  dialog.onclose = () => dialog.remove();
  owner.append(dialog);
  dialog.showModal();
}

// The panel keeps previews and unselected comments in memory only. The caller owns the saved selection.
export function sourcePanel(container, { run, read, update, add, changed, scope, vision, getDraft, allowText = true }) {
  const pages = new Map();
  const previews = new Map();
  const notices = new Map(), deltas = new Map();
  const pendingDocuments = new WeakSet();
  let current = [];
  let lifetime = new AbortController();

  function release(index) {
    const file = previews.get(index);
    if (file.doc && !pendingDocuments.has(file.doc)) file.doc.close();
    if (file.preview) URL.revokeObjectURL(file.preview);
    previews.delete(index);
  }

  function clear(key) {
    for (const [index, file] of previews) if (!key || file.key === key) release(index);
    if (key) {
      pages.delete(key);
      notices.delete(key);
      deltas.delete(key);
    } else {
      lifetime.abort();
      lifetime = new AbortController();
      pages.clear();
      notices.clear();
      deltas.clear();
      current = [];
    }
  }

  function reconcile(before, after, refresh) {
    const { changes, review } = changesSince(before, after);
    if (review.length) {
      const diff = revisionParts(before, after).filter(part => part.changed);
      for (const row of after.comments || []) {
        const old = before.comments?.find(comment => comment.id === row.id);
        if (old && old.content !== row.content) diff.push({
          label: '评论 #' + row.id, source: 'comment:' + row.id, before: old.content || '', after: row.content || '',
        });
      }
      if (diff.length) deltas.set(after.key, diff);
    }
    for (const [index, value] of previews) {
      if (value.key !== after.key) continue;
      const fresh = after.attachments?.find(file => file.id === value.id);
      if (fresh && fresh.name === value.name && fresh.size === value.size) continue;
      if (value.selected || value.doc?.selected().length) review.push('已取消选择 ' + value.name);
      release(index);
    }
    const message = [...review, ...changes].join('，');
    if (message || refresh) notices.set(after.key, message || '已刷新，已选资料没有变化。');
    return review;
  }

  async function load(targets, task, focus) {
    const next = await loadSources(current, targets, (key, extra) => read(key, extra, task));
    // If the comment list was open, refresh its first page too. Commit nothing on partial failure.
    const refreshedPages = new Map();
    for (const [index, issue] of next.entries()) {
      if (issue === current[index] || !pages.get(issue.key)?.loaded) continue;
      const page = await read(issue.key, { kind: 'comments' }, task);
      refreshedPages.set(issue.key, { loaded: true, comments: page.comments, before: page.before });
      next[index] = mergeCommentPage(issue, page);
    }
    task?.throwIfAborted();
    const affected = [];
    for (const issue of next) {
      const before = current.find(row => row.key === issue.key);
      if (!before || before === issue) continue;
      if (refreshedPages.has(issue.key)) pages.set(issue.key, refreshedPages.get(issue.key));
      else pages.delete(issue.key);
      const review = reconcile(before, issue, true);
      if (review.length) affected.push({ key: issue.key, review });
    }
    update(next, affected[0]?.key || focus);
    // An explicit read already gives the user a chance to review. An implicit read
    // during generation must stop before any text or vision request is sent.
    if (affected.length) {
      const detail = affected.map(({ key, review }) => key + '：' + review.join('，')).join('。');
      return detail + '。本次未发送给 AI，请核对关联资料后再次生成。';
    }
  }

  function selected() {
    return [...previews.values()].filter(file => file.selected || file.doc?.selected().length).map(file => {
      const issue = current.find(item => item.key === file.key);
      return { ...file, ...(file.doc && { parts: file.doc.selected() }), url: issue.url + (file.commentId ? '#comment-' + file.commentId : '') };
    });
  }

  // A background job may outlive the panel. Keep its selected readers usable until the
  // selection is either restored or discarded, without retaining unselected previews.
  function snapshot() {
    const files = selected();
    const documents = files.filter(file => file.doc);
    for (const { doc } of documents) pendingDocuments.add(doc);
    return { issues: current, files, release() {
      for (const { key, id, doc } of documents) {
        if (pendingDocuments.delete(doc) && previews.get(key + '/' + id)?.doc !== doc) doc.close();
      }
    } };
  }

  // Object URLs from the previous view were revoked.
  function restore(files) {
    for (const file of files) {
      previews.set(file.key + '/' + file.id, { ...file, preview: file.image ? URL.createObjectURL(file.blob) : undefined });
    }
  }

  function draw(issues, focus) {
    const opened = new Set([...container.querySelectorAll('details[open]')].map(el => el.dataset.issue));
    for (const issue of current) if (!issues.some(item => item.key === issue.key)) clear(issue.key);
    current = issues;
    const count = commentCount(issues);
    container.replaceChildren(...issues.map(issue => {
      const { key, summary, description, comments = [], attachments = [] } = issue;
      const card = node('div'), details = node('details');
      details.dataset.issue = key;
      details.open = opened.has(key) || key === focus;
      const page = pages.get(key);
      const heading = node('summary', key + ' · ' + summary);
      const note = (comments.length ? '已选 ' + comments.length + ' 条评论' : '查看评论') +
        (attachments.length ? ' · ' + attachments.length + ' 个附件' : '');
      const expand = button(note, () => { details.open = !details.open; });
      expand.classList.add('source-toggle');
      const original = node('a', '打开原票 ↗');
      original.href = scope(issue).origin + '/view/' + key;
      original.target = '_blank';
      original.rel = 'noopener noreferrer';
      details.append(heading, node('p', description || '原票正文为空'), original);
      details.append(button('刷新关联资料', () => run(task =>
        load([{ key, commentIds: [], refresh: true }], task, key))));
      if (notices.has(key)) details.append(node('p', notices.get(key)));
      if (deltas.has(key)) details.append(button('查看方案变更', () => showDelta(key, deltas.get(key), card, getDraft?.())));
      const links = suggestedLinks(description, scope(issue)).filter(link => {
        const [other, id] = link.split('#comment-');
        return !issues.some(item => item.key === other && (!id || item.comments?.some(c => c.id === Number(id))));
      });
      for (const link of links) details.append(button('＋ 关联 ' + link, () => run(task => add(link, task))));
      const rows = new Map(comments.map(item => [item.id, item]));
      for (const item of page?.comments || []) if (!rows.has(item.id)) rows.set(item.id, item);
      const selectComment = (row, enabled) => run(() => {
        if (enabled && count >= maxComments) {
          draw(issues);
          throw new Error('最多选择 ' + maxComments + ' 条评论。');
        }
        if (!enabled) pages.set(key, { ...page, comments: [...rows.values()] });
        const chosen = enabled ? [...comments, row] : comments.filter(item => item.id !== row.id);
        update(issues.map(item => item.key === key ? { ...issue, comments: chosen } : item), key);
      });
      for (const row of rows.values()) {
        const block = node('div');
        block.className = 'source-item';
        const time = Date.parse(row.updated || row.created);
        const date = Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN') : '';
        const link = node('a', '#comment-' + row.id);
        link.href = scope(issue).origin + '/view/' + key + '#comment-' + row.id;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        block.append(checkbox('用作资料 ' + date, comments.some(item => item.id === row.id),
          enabled => selectComment(row, enabled)), link, node('p', row.content || '仅附件'));
        const names = attachments.filter(file => row.attachmentIds.includes(file.id)).map(file => file.name);
        if (names.length) block.append(node('small', '附件 · ' + names.join('、')));
        if (row.missingAttachmentIds?.length) {
          block.append(node('small', '原附件已删除或不可用 · ID ' + row.missingAttachmentIds.join('、')));
        }
        details.append(block);
      }
      if (!page?.loaded || page.before) {
        details.append(button(page?.loaded ? '加载更早评论' : '读取评论', () => run(async task => {
          const result = await read(key, { kind: 'comments', id: page?.before }, task);
          const next = mergeCommentPage(issue, result);
          const byId = new Map((page?.comments || []).map(row => [row.id, row]));
          for (const row of result.comments) byId.set(row.id, row);
          pages.set(key, { loaded: true, comments: [...byId.values()], before: result.before });
          reconcile(issue, next, false);
          update(issues.map(item => item.key === key ? next : item), key);
        })));
      } else details.append(node('small', rows.size ? '已读到最早的评论' : '没有文字或附件评论'));
      if (attachments.length) details.append(node('h4', '原票附件 · 勾选后仅供参考'));
      for (const file of attachments) {
        const kind = attachmentKind(file);
        const index = key + '/' + file.id;
        const value = previews.get(index);
        const block = node('div');
        block.className = 'source-item';
        const candidates = [...rows.values()];
        // A refreshed first page may no longer contain a previously loaded older comment.
        if (value?.commentId && !rows.has(value.commentId)) {
          candidates.push({ id: value.commentId, attachmentIds: [file.id], inferred: value.inferred });
        }
        const parent = attachmentParent(candidates, file.id);
        if (value) {
          value.commentId = parent?.id;
          value.inferred = parent?.inferred;
        }
        block.append(node('small', file.name + ' · ID ' + file.id + ' · ' + Math.ceil(file.size / 1024) + ' KB' +
          (parent ? ' · #comment-' + parent.id : '')));
        if (!kind) block.append(node('small', '请在原票查看此格式或大小的附件'));
        else if (!value) block.append(button('读取附件', () => run(async task => {
          if (previews.size >= 15) throw new Error('最多同时预览 15 个附件，请先关闭其他预览。');
          const blob = await read(key, { kind: 'attachment', id: file.id }, task);
          if (blob.size !== file.size || (kind === 'document' ? blob.type !== documentType(file.name) :
            kind === 'text' ? blob.type !== 'text/plain' : !blob.type.startsWith('image/'))) {
            throw new Error('附件与工单快照不一致，请移除后重新读取该工单。');
          }
          const content = kind === 'document' ?
            { doc: await documentPreview(file, blob, { run, changed, allowText, vision }, task) } :
            kind === 'text' ? { text: await blob.text() } : { preview: URL.createObjectURL(blob) };
          task?.throwIfAborted();
          previews.set(index, { ...file, ...content, key, blob, image: kind === 'image' });
          draw(issues, key);
        })));
        else {
          if (value.doc) block.append(value.doc.root);
          else if (value.image) {
            const img = node('img');
            img.alt = file.name;
            img.src = value.preview;
            const open = () => {
              const pictures = [...previews.values()].filter(item => item.image);
              viewPictures(pictures.map(item => ({ name: item.name, src: item.preview })), pictures.indexOf(value), false, lifetime.signal);
            };
            img.onclick = open;
            block.append(img, button('放大 / 对比', open));
          } else block.append(node('p', value.text));
          if (!value.doc && (value.image ? vision : allowText)) {
            block.append(checkbox('发送给 AI', !!value.selected, checked => run(() => {
              value.selected = checked;
              try { changed(); }
              catch (error) { value.selected = false; draw(issues, key); throw error; }
            })));
          }
          block.append(button('关闭预览', () => {
            release(index);
            draw(issues, key);
            changed();
          }));
        }
        details.append(block);
      }
      const remove = button('移除', () => update(issues.filter(item => item.key !== key)));
      remove.setAttribute('aria-label', '移除 ' + key);
      const main = node('div');
      main.className = 'source-main';
      main.append(details, expand);
      card.append(main, remove);
      return card;
    }));
  }

  function deselect() {
    if (!selected().length) return;
    for (const file of previews.values()) {
      file.selected = false;
      file.doc?.deselect();
    }
    draw(current);
  }

  function skip(part) {
    for (const file of previews.values()) {
      if (file.image && file.blob === part) file.selected = false;
      else if (!file.doc?.skip(part)) continue;
      draw(current, file.key);
      return true;
    }
    return false;
  }

  return { draw, clear, selected, deselect, load, snapshot, restore, skip, hasChanges: () => deltas.size > 0,
    acceptChanges: () => deltas.clear(), previewImages: () => [...previews.values()].filter(file => file.image) };
}
