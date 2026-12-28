import { matchesAttempt, matchesLegacyReceipt, receiptPhase } from './receipt-state.js';
import { submissionFlow, imageManifest } from './submission-flow.js';
import { recoverReceipt, comparisonNote } from './receipt-recovery.js';
import { defaultSchedule } from '../../src/core/draft.js';

const el = id => document.getElementById(id);
function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}
function button(text, action) {
  const item = node('button', text);
  item.type = 'button';
  item.className = 'subtle';
  item.onclick = action;
  return item;
}

function deliveryOptions(fields, on, changed) {
  const from = el('start-date'), to = el('due-date'), picker = el('notify-user');
  const people = new Map(fields.users.map(row => [row.id, row.name]));
  const users = new Set(), excluded = new Set();
  let originals = [];
  const selected = () => originals.filter(file => !excluded.has(file.name));
  function caption() {
    el('submission-caption').textContent = '已选原图 ' + selected().length + ' / ' + originals.length + ' 张';
  }
  function drawUsers() {
    const prompt = new Option('添加成员', '');
    picker.replaceChildren(prompt);
    for (const [id, name] of people) if (!users.has(id)) picker.add(new Option(name, id));
    picker.disabled = picker.options.length < 2;
    if (picker.disabled) prompt.text = people.size ? '已全部选择' : '无可选成员';
    el('notify-users').replaceChildren(...Array.from(users, id => {
      const name = people.get(id) || '已失效的成员';
      const remove = button(name + ' ×', () => {
        users.delete(id);
        drawUsers();
        update();
      });
      remove.setAttribute('aria-label', '移除通知对象 ' + name);
      return remove;
    }));
  }
  function update() {
    caption();
    changed(true);
  }
  on(picker, 'change', () => {
    if (!picker.value) return;
    users.add(Number(picker.value));
    drawUsers();
    update();
  });
  on(from, 'input', update);
  on(to, 'input', update);
  return {
    selected,
    reset(data = defaultSchedule()) {
      from.value = data.startDate;
      to.value = data.dueDate;
      users.clear();
      excluded.clear();
      data.notifiedUserIds?.forEach(id => users.add(id));
      data.excluded?.forEach(name => excluded.add(name));
      drawUsers();
    },
    showFiles(files) {
      originals = files;
      for (const name of excluded) if (!files.some(file => file.name === name)) excluded.delete(name);
      const list = el('submission-files');
      list.replaceChildren();
      if (files.length) list.append(node('strong', '随工单上传的原图'));
      if (files.length > 5 || files.reduce((sum, file) => sum + file.size, 0) > 10 * 1024 * 1024) {
        list.append(node('p', '直接提交最多 5 张、合计 10 MiB。请在此选择随票上传的原图，或复制正文后在官网手动添加。'));
      }
      const controls = files.map(file => {
        const row = node('label', file.name);
        row.className = 'check';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = !excluded.has(file.name);
        box.onchange = () => {
          if (box.checked) excluded.delete(file.name);
          else excluded.add(file.name);
          update();
        };
        row.prepend(box);
        list.append(row);
        return box;
      });
      caption();
      return controls;
    },
    selection: () => ({ startDate: from.value, dueDate: to.value, notifiedUserIds: [...users], excluded: [...excluded] }),
  };
}

function showReview(content, files, preview, reviewWarning) {
  const { summary, description, format, issueType, category, priority, assignee, notifiedUsers,
    startDate, dueDate, titleWarning } = content;
  el('submission-summary').textContent = summary;
  const values = [
    ['工单类型', issueType], ['分类', category], ['优先级', priority], ['负责人', assignee],
    ['开始日期', startDate], ['截止日期', dueDate], ['通知对象', notifiedUsers.join('、')],
  ];
  el('submission-fields').replaceChildren(...values.flatMap(([label, value]) => [node('dt', label), node('dd', value || '未指定')]));
  el('submission-format').textContent = '提交原文 · ' + (format === 'backlog' ? 'Backlog' : 'Markdown');
  el('submission-description').textContent = description;
  el('submission-render').open = false;
  const attachments = el('submission-attachments');
  attachments.replaceChildren(node('strong', '原图附件 · ' + files.length + ' 张'));
  const urls = [];
  for (const [i, file] of files.entries()) {
    const item = document.createElement('div');
    const image = new Image();
    image.alt = file.name;
    image.src = URL.createObjectURL(file);
    urls.push(image.src);
    const info = node('span', (i + 1) + '. ' + file.name + ' · ' + file.size.toLocaleString() + ' 字节');
    info.append(node('small', 'SHA-256 ' + content.attachments[i].digest));
    item.append(image, info);
    attachments.append(item);
  }
  const warning = [reviewWarning, titleWarning].filter(Boolean).join(' ');
  el('submission-warning').hidden = !warning;
  el('submission-warning').textContent = warning;
  const cleanup = preview(el('delivery-preview'), description, format, files);
  return () => {
    for (const url of urls) URL.revokeObjectURL(url);
    cleanup();
  };
}

export function submissionPanel({ project, fields, store, api, preview, signal, run, notify, on,
  changed, save, snapshot, requireReviewedDraft, current, updateChoices }) {
  const form = el('delivery-form').content.cloneNode(true);
  const dialog = form.querySelector('dialog');
  const open = form.querySelector('#submit-preview');
  const status = form.querySelector('#submission-status');
  const actions = el('ticket').querySelector('.actions');
  el('editor').append(dialog);
  actions.append(open);
  el('ticket').querySelector('.ticket-fields').append(form);
  el('copy-body').className = 'outline';
  const hint = el('ticket').querySelector('.final-note');
  hint.textContent = '确认创建工单时才会上传所选原图并通知成员。';
  const options = deliveryOptions(fields, on, changed);
  const site = new URL(fields.issueUrl).origin;
  const prefix = site + '/view/';
  const keyPattern = new RegExp('^' + project.key + '-[1-9][0-9]*$');
  const channel = new BroadcastChannel(store.receiptChannel);
  const confirm = el('confirm-create'), close = el('dismiss-submit'), link = el('link-issue');
  const progress = el('submission-progress'), error = el('submission-error');
  const candidate = el('submission-candidate'), key = el('reconcile-key'), keyword = el('reconcile-title');
  const resultList = el('submission-results');
  const renew = el('renew-receipt');
  let busy = false, release, receipt, checking;

  function needRenewal(visible) {
    renew.hidden = !visible;
    el('read-candidate').hidden = el('search-candidates').hidden = visible;
  }
  on(renew, 'click', () => perform(async () => {
    const values = { key: key.value, keyword: keyword.value };
    await checkReceipt(values);
  }));

  function matches(record, attempt) {
    return current()?.rootId === attempt.rootId && matchesAttempt(record, attempt.token);
  }

  function issueLink(id) {
    if (!keyPattern.test(id)) throw new Error('无法确认工单编号，请先核对。');
    const item = node('a', id + ' ↗');
    item.href = prefix + id;
    item.target = '_blank';
    item.rel = 'noopener noreferrer';
    return item;
  }

  function display(record) {
    if (checking && !matches(record, checking)) dismiss();
    receipt = record;
    status.hidden = !record;
    open.hidden = hint.hidden = el('delivery-options').hidden = !!record;
    updateChoices();
    status.replaceChildren();
    if (!record) return;
    const phase = receiptPhase(record);
    const created = phase === 'created';
    status.classList.toggle('success', created);
    if (phase === 'preparing' || phase === 'cancelling') {
      status.append(node('strong', record.cancelling ? '取消提交准备尚未确认' : '正在准备提交'));
      status.append(node('p', record.cancelling
        ? '创建请求尚未发出。请在连接恢复后重试取消，再重新预览。'
        : '如果其他标签页仍在提交，请等待。若准备已中断，可以取消本次准备后重新预览。'));
      const cancel = button(record.cancelling ? '重试取消' : '取消本次准备', () => run(() => checkReceipt()));
      cancel.id = 'check-receipt';
      status.append(cancel);
      return;
    }
    status.append(node('strong', created ? '此草稿已关联工单' : '创建结果待核对'));
    if (record.key && keyPattern.test(record.key)) status.append(' ', issueLink(record.key));
    if (created) status.append(node('p', '所有历史版本共享此结果，后续编辑不会更新 Backlog。'));
    else {
      status.append(node('p', '本机已停止重复提交。请先查收回执，勿手动再建。'));
      const check = button('核对结果', () => run(() => checkReceipt()));
      check.id = 'check-receipt';
      status.append(check);
    }
  }

  async function refresh() {
    const id = current()?.rootId;
    const record = id && await store.receipt(id);
    if (!signal.aborted && id === current()?.rootId) display(record);
  }
  channel.onmessage = event => {
    if (event.data === current()?.rootId) refresh().catch(e => notify(e.message, true));
  };

  // Acknowledgements only retire proof of non-creation. They can be replayed
  // after a lost response, across sign-ins and even after deleting the draft.
  async function acknowledge(rootId, token) {
    try {
      const response = await api.acknowledgeSubmission(rootId, token);
      if (response.state === 'acknowledged') await store.acknowledged(token);
    } catch { /* Keep the committed marker for the next connection. */ }
  }
  async function retryAcknowledgements() {
    for (const { rootId, token } of await store.acknowledgements().catch(() => [])) {
      if (signal.aborted) return;
      await acknowledge(rootId, token);
    }
  }
  on(window, 'online', retryAcknowledgements);
  void retryAcknowledgements();

  async function finish(id, result, token) {
    const record = await store.finishSubmission(id, result, token);
    if (!record && !result) void acknowledge(id, token);
    if (signal.aborted) return;
    channel.postMessage(id);
    if (id === current()?.rootId) display(record);
    return record;
  }

  async function cancelPreparation(record, token) {
    try {
      await store.endPreparation(record, token, false);
      const result = await api.releasePreview(record.rootId, token).catch(() => null);
      if (result?.state !== 'released') {
        throw new Error('取消提交准备尚未确认，创建请求未发出。请在连接恢复后重试取消。');
      }
      await store.finishCancellation(record.rootId, token);
    } finally {
      if (!signal.aborted) {
        channel.postMessage(record.rootId);
        if (current()?.rootId === record.rootId) await refresh();
      }
    }
  }

  function dismiss() {
    dialog.close();
    needRenewal(false);
    if (checking) {
      checking = null;
      key.value = keyword.value = '';
      resultList.replaceChildren();
      clearCandidate();
    }
    release?.();
    release = confirm.onclick = link.onclick = null;
    if (!signal.aborted && open.hidden) status.scrollIntoView({ block: 'nearest' });
  }
  on(dialog, 'cancel', event => { event.preventDefault(); if (!busy) dismiss(); });
  on(close, 'click', dismiss);
  signal.addEventListener('abort', () => {
    channel.close();
    dismiss();
  }, { once: true });

  function review(checking) {
    if (document.body.classList.contains('checking-session')) {
      dismiss();
      throw new Error('请在确认登录状态后重新预览或核对。');
    }
    el('submission-title').textContent = checking ? '核对创建结果' : '提交预览';
    el('submission-site').textContent = project.name + ' · ' + project.key + ' · ' + site + ' · ' + el('user').textContent;
    el('submission-review').hidden = confirm.hidden = checking;
    el('reconcile').hidden = !checking;
    close.textContent = checking ? '关闭' : '返回修改';
    confirm.textContent = '确认创建工单';
    error.hidden = link.hidden = true;
    progress.textContent = checking ? '关联只保存回执，不修改 Backlog 工单。' : '确认后将在此项目创建真实工单，所选成员可能收到通知。';
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('.review-content').scrollTop = 0;
    el('submission-title').focus();
  }

  async function perform(action) {
    if (busy || !dialog.open || signal.aborted) return;
    const attempt = checking;
    busy = true;
    error.hidden = true;
    const controls = [...dialog.querySelectorAll('button, input')];
    for (const control of controls) control.disabled = true;
    try {
      await action();
    } catch (reason) {
      if (signal.aborted || (attempt && attempt !== checking)) return;
      if (dialog.open) {
        if (attempt && ['RECOVERY_EXPIRED', 'RECEIPT_CHANGED'].includes(reason.code)) {
          clearCandidate();
          resultList.replaceChildren();
          needRenewal(true);
        }
        error.textContent = reason.message;
        error.hidden = false;
        progress.textContent = '';
      } else notify(reason.message, true);
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }

  function input() {
    const { summary, description, typeId, categoryId, assigneeId, delivery } = snapshot();
    const { startDate, dueDate, notifiedUserIds } = delivery;
    return {
      summary, description, typeId: Number(typeId) || null, categoryId: Number(categoryId) || null,
      assigneeId: Number(assigneeId) || null, startDate, dueDate, notifiedUserIds, format: fields.format,
    };
  }

  const forPreview = submissionFlow({ store, api, signal, guardSubmission, cancelPreparation,
    publish(id, record) {
      channel.postMessage(id);
      if (record && current()?.rootId === id) display(record);
    },
  });

  async function prepare() {
    requireReviewedDraft();
    const data = input();
    if (!data.summary.trim() || !data.description.trim()) throw new Error('请先填写标题和正文。');
    if (!data.typeId || fields.unavailable?.length) throw new Error('项目字段加载不完整，请刷新权限后再提交。');
    if (el('ticket').querySelector('option[data-retired]:checked')) throw new Error('工单字段已失效，请重新选择后提交。');
    if (data.startDate && data.dueDate && data.startDate > data.dueDate) throw new Error('截止日期不能早于开始日期。');
    await guardSubmission(() => save());
    signal.throwIfAborted();
    const record = current();
    const { rootId } = record;
    const files = options.selected();
    if (files.length > 5 || files.reduce((sum, file) => sum + file.size, 0) > 10 * 1024 * 1024) {
      throw new Error('直接提交最多上传 5 张原图，合计不超过 10 MiB。请调整随票上传的原图。');
    }
    notify('正在核对项目、成员与原图…');
    await guardSubmission(() => store.checkDraft(record));
    const request = { rootId, input: { ...data, attachments: await imageManifest(files) } };
    const response = await api.preview({ ...request, reserveBeforeCreate: true });
    signal.throwIfAborted();
    notify('');
    if (response.state === 'pending') return observePending(rootId);
    if (response.state === 'created') return finish(rootId, response);
    const { content, token, expires } = response;
    if (response.state !== 'preview' || !token || !content || !Number.isFinite(expires)) throw new Error('预览无效，请重新预览。');
    release = showReview(content, files, preview, record.data.reviewWarning);
    review(false);
    const send = forPreview({ record, request, files, response,
      progress(message) { progress.textContent = message; },
      invalidate() {
        confirm.hidden = true;
        confirm.onclick = null;
      },
      unchanged() {
        signal.throwIfAborted();
        if (!dialog.open) throw new Error('登录状态未确认，请重新预览。');
        const selected = options.selected();
        if (current() !== record || JSON.stringify(input()) !== JSON.stringify(data) ||
            files.length !== selected.length || files.some((file, i) => file !== selected[i])) {
          throw new Error('草稿已更改，请重新预览。');
        }
      },
    });
    confirm.onclick = () => perform(async () => {
      const { existing, sending, result } = await send();
      if (signal.aborted) return;
      dismiss();
      if (existing) return existing.state === 'pending' ? observePending(rootId) : finish(rootId, existing);
      if (result?.state === 'rejected') {
        await finish(rootId, null, token);
        throw new Error(result.message || '创建未通过，请修改后重新预览。');
      }
      if (result?.state === 'pending' || (result?.state === 'created' &&
          keyPattern.test(result.key) && result.url === prefix + result.key)) {
        try { await finish(rootId, result, token); }
        catch {
          if (!signal.aborted) display({ ...sending, key: result.key });
          throw new Error('未能保存回执。请核对 Backlog，切勿重复提交。');
        }
      }
    });
  }
  on(open, 'click', () => run(prepare));

  async function observePending(rootId) {
    // A delayed preview is not evidence. Inspect the live claim again
    // before offering recovery when the original tab left no local record.
    const snapshot = await store.receiptSnapshot(rootId);
    if (signal.aborted || current()?.rootId !== rootId) return;
    if (snapshot.record) return display(snapshot.record);
    const result = await api.status({ rootId, inspect: true });
    signal.throwIfAborted();
    if (result.state === 'created') return finish(rootId, result);
    if (result.state !== 'pending' || !result.token) return notify('提交状态已变化，请核对后重新预览。', true);
    const restored = await guardSubmission(() => store.recoverSubmission(rootId, snapshot, result));
    if (!signal.aborted) {
      if (restored) channel.postMessage(rootId);
      await refresh();
    }
  }

  async function guardSubmission(action) {
    try {
      return await action();
    } catch (reason) {
      // A sender can save an edit and exit before broadcasting the claim.
      // Preserve unsaved local edits while making recovery available.
      if (!signal.aborted && ['ReceiptError', 'ConflictError'].includes(reason.name)) {
        await refresh();
        if (receipt && reason.name === 'ConflictError') {
          throw new Error('其他标签页已修改这份草稿并有提交记录。请保留未保存的内容，先核对提交状态。');
        }
      }
      throw reason;
    }
  }

  async function checkReceipt(values) {
    const { rootId } = current();
    let record = receipt;
    if (!record || record.state !== 'pending') return refresh();
    if (['preparing', 'cancelling'].includes(receiptPhase(record))) {
      await cancelPreparation(current(), record.token);
      if (!signal.aborted) notify('准备提交时中断，创建请求尚未发出。请重新预览。');
      return;
    }
    notify('正在查询提交回执…');
    if (!record.token) {
      const snapshot = await store.receiptSnapshot(rootId);
      if (current()?.rootId !== rootId || !matchesLegacyReceipt(snapshot.record, record.at)) return refresh();
      const result = await api.status({ rootId, inspect: true, at: record.at });
      signal.throwIfAborted();
      if (result.state === 'created') return finish(rootId, result);
      record = await guardSubmission(() => store.recoverSubmission(rootId, snapshot, result));
      signal.throwIfAborted();
      if (!record) return refresh();
      channel.postMessage(rootId);
      if (current()?.rootId !== rootId) return;
      display(record);
    }
    const { token, content } = record;
    const { response, attempt } = await recoverReceipt({ rootId, record, store, signal, matches, refresh, api });
    notify('');
    if (response.state === 'created') return finish(rootId, response);
    if (['idle', 'rejected'].includes(response.state)) {
      await finish(rootId, null, token);
      notify(response.message || '已确认本次未创建。请重新预览后再提交。');
      return;
    }
    if (response.state !== 'pending') throw new Error('未找到可靠回执，请先在 Backlog 核对，勿重复创建。');
    const { manual, ...pending } = response;
    const saved = await finish(rootId, pending, token);
    signal.throwIfAborted();
    if (!matches(saved, attempt)) return;
    checking = { ...attempt, manual };
    key.value = values?.key ?? response.key ?? '';
    keyword.value = values?.keyword ?? (content?.summary || input().summary);
    needRenewal(false);
    resultList.replaceChildren();
    candidate.replaceChildren();
    review(true);
    if (!content && receipt?.recovered) {
      progress.textContent = '旧回执缺少原始提交内容，请在 Backlog 人工核对后再关联。不会重复创建。';
    } else if (receipt?.recovered) {
      progress.textContent = '服务端回执已过期，请按本机提交记录核对并关联已有工单。不会重复创建。';
    }
  }

  function clearCandidate() {
    candidate.replaceChildren();
    link.hidden = true;
    if (renew.hidden) error.hidden = true;
    link.onclick = null;
  }
  async function reconcile(params) {
    const attempt = checking;
    async function verify() {
      const record = attempt && await store.receipt(attempt.rootId);
      signal.throwIfAborted();
      if (!attempt || attempt !== checking || !matches(record, attempt)) {
        await refresh();
        throw new Error('提交记录已变化，请重新核对。');
      }
    }
    await verify();
    const result = await api.reconcile({ ...attempt, ...params });
    signal.throwIfAborted();
    if (result.state === 'created') {
      // Session checks may close the dialog while a confirmed association
      // completes. Save that terminal result against the original claim
      // even when there is no longer a dialog to render it into.
      await finish(attempt.rootId, result, attempt.token);
      return;
    }
    await verify();
    return result;
  }
  function showCandidate(result, updated = false) {
    const { issue, matches, proof } = result;
    if (result.state !== 'candidate' || !issue || !proof) throw new Error('工单详情无效，请重新核对。');
    const title = node('h3', issue.summary);
    const dates = node('p', '创建人 ' + issue.creator + ' · 创建于 ' + issue.created + ' · 更新于 ' + issue.updated);
    const { text, warning } = comparisonNote(matches);
    const note = node('p', text);
    note.className = warning ? 'notice' : 'hint';
    const files = issue.attachments.map(file => file.name + '（' + file.size + ' 字节）');
    candidate.replaceChildren(issueLink(issue.key), title, dates, node('pre', issue.description),
      node('p', '原图附件 · ' + (files.join('、') || '无')), note);
    if (updated) {
      error.textContent = '工单已更新，请重新核对。';
      error.hidden = false;
    }
    link.hidden = !matches.creator;
    link.onclick = () => perform(async () => {
      const next = await reconcile({ key: issue.key, proof, confirm: true });
      signal.throwIfAborted();
      if (next) showCandidate(next, true);
    });
    candidate.scrollIntoView({ block: 'nearest' });
  }
  function readCandidate() {
    return perform(async () => {
      clearCandidate();
      const value = key.value.trim();
      const id = (value.startsWith(prefix) ? value.slice(prefix.length) : value).toUpperCase();
      if (!keyPattern.test(id)) throw new Error('请输入当前项目的工单编号或同站点详情链接。');
      const result = await reconcile({ key: id });
      signal.throwIfAborted();
      if (result) showCandidate(result);
    });
  }
  on(key, 'input', clearCandidate);
  on('read-candidate', 'click', readCandidate);
  on('search-candidates', 'click', () => perform(async () => {
    clearCandidate();
    resultList.replaceChildren();
    if (!keyword.value.trim()) throw new Error('请填写工单标题或关键词。');
    const result = await reconcile({ keyword: keyword.value.trim() });
    signal.throwIfAborted();
    if (!result) return;
    if (result.state !== 'results') throw new Error('无法查询工单，请稍后重试。');
    if (!result.issues.length) {
      resultList.append(node('p', '未找到匹配的工单，仍保留待核对状态。'));
      if (receipt?.recovered && !receipt.key) {
        resultList.append(node('p', '搜索结果可能不完整。请在 Backlog 按创建人和日期人工核对。已创建时请在下方关联工单。只有确认未创建后，才可关闭窗口，在「更多草稿操作」中复制为新草稿。原稿继续保留提交保护。'));
      }
    }
    for (const issue of result.issues) {
      resultList.append(button([issue.key, issue.summary, issue.created].join(' · '), () => {
        key.value = issue.key;
        return readCandidate();
      }));
    }
  }));
  // A hidden modal still makes the rest of the page inert. Allow permission
  // refresh on transient failures without losing the unsaved editor.
  return { ...options, refresh, suspend: dismiss };
}
