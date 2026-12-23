import { checkSelection, localDocuments } from '../../src/core/documents.js';
import { documentType, issueList, maxRelatedIssues, parseIssueTargets } from '../../src/core/references.js';
import { commentCount, sourcePanel } from '../../src/core/source-panel.js';
import { sourceMaterial } from '../../src/core/editor-draft.js';

const el = id => document.getElementById(id);
const node = (tag, text) => {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
};
const stamp = time => new Date(time).toLocaleString('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const option = (item, id) => item.find(row => String(row.id) === id);
const formats = { markdown: 'Markdown', backlog: 'Backlog', plain: '纯文本' };
const singleIssue = /^(?:https:\/\/[^/]+\/view\/)?[a-zA-Z][\w]*-[1-9]\d*(?:#comment-[1-9]\d*)?$/;

function choose(select, value) {
  if ([...select.options].some(o => o.value === String(value))) select.value = String(value);
  else select.selectedIndex = 0;
}

function listOptions(id, items, empty) {
  const select = el(id);
  if (empty || !items.length) select.add(new Option(empty || '暂无选项', ''));
  for (const item of items) select.add(new Option(item.name, item.id));
  select.disabled = !items.length;
}

// File names are used in the project's image syntax. Keep every same-name paste identifiable.
function namedImage(file, names) {
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
  if (!ext || !file.size) throw new Error('请选择非空的 PNG、JPEG 或 WebP 图片。');
  const base = file.name.trim().replace(/[\\/\x00-\x1f\x7f\[\]()]/g, '_');
  const parts = /^(.+)\.(png|jpe?g|webp)$/i.exec(base);
  const stem = (parts?.[1] || base || '截图').slice(0, 225);
  const suffix = '.' + (parts?.[2] || ext);
  let name = stem + suffix;
  for (let i = 2; names.has(name); i++) name = stem + '-' + i + suffix;
  names.add(name);
  return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified });
}

export async function mountEditor({ project, fields, capabilities, store, api, preview, signal }) {
  signal.throwIfAborted();
  const editor = el('editor');
  editor.replaceChildren(el('editor-form').content.cloneNode(true));
  const desk = editor.querySelector('.desk');
  const feedback = editor.querySelector('.feedback');
  const panels = [el('recent'), el('new-draft'), el('draft-tools'), editor];
  const request = el('request'), title = el('draft-title'), body = el('draft-body');
  const currentType = () => option(fields.types, el('issue-type').value);
  const selectedFiles = new Set();
  const urls = [];
  let record, references = [], files = [], unknowns = [], imageNotes = [], sourceImageFiles = [];
  let releasePreview, controller, timer, fade, saving = Promise.resolve();
  let changes = 0, persisted = 0, selectedVersion = '';
  // Inputs for the next model call belong to the working copy. Only edits to the
  // ticket itself need a recovery version before AI replaces the current text.
  let ticketEdited = false;

  function on(target, event, handler) {
    (typeof target === 'string' ? el(target) : target).addEventListener(event, handler, { signal });
  }

  function notify(message, error = false) {
    if (signal.aborted) return;
    clearTimeout(fade);
    feedback.hidden = !message;
    feedback.classList.toggle('error', error);
    el('feedback-text').textContent = message;
    if (!error && !controller) fade = setTimeout(() => { feedback.hidden = true; }, 3500);
  }

  function lock(value) {
    for (const area of [desk, el('recent'), el('new-draft'), el('draft-tools')]) area.inert = value;
    editor.setAttribute('aria-busy', String(value));
  }

  // Only the active operation may unlock this project or replace the current document.
  async function run(action, cancellable = false) {
    if (controller || signal.aborted) return;
    controller = new AbortController();
    const task = AbortSignal.any([signal, controller.signal]);
    lock(true);
    notify('');
    el('stop-ai').hidden = !cancellable;
    try {
      await action(task);
    } catch (error) {
      if (signal.aborted) return;
      choose(el('version'), selectedVersion);
      choose(el('draft-picker'), record?.rootId ?? '');
      notify(task.aborted ? '已停止等待。已发出的模型请求可能仍会计费。' :
        (error.message || '操作未完成，请重试。'), true);
    } finally {
      if (!signal.aborted) {
        controller = null;
        lock(false);
        el('stop-ai').hidden = true;
        if (!feedback.classList.contains('error')) fade = setTimeout(() => { feedback.hidden = true; }, 3500);
      }
    }
  }

  function field(group, key, id) {
    // A transient upstream failure must not erase the last saved ID.
    return fields.unavailable?.includes(group) ? record?.data[key] ?? '' : el(id).value;
  }

  function snapshot(commit) {
    return {
      request: request.value, related: el('related').value, material: el('material').value,
      references, imageNotes, sourceImageFiles, instruction: el('instruction').value, unknowns,
      typeId: field('types', 'typeId', 'issue-type'), language: el('language').value,
      categoryId: field('categories', 'categoryId', 'category'), assigneeId: field('users', 'assigneeId', 'assignee'),
      summary: title.value, description: body.value, ticketEdited: !commit && ticketEdited, committed: commit,
    };
  }

  async function history() {
    const [roots, versions] = await Promise.all([store.list(), record ? store.versions(record.rootId) : []]);
    if (signal.aborted) return;
    const list = el('draft-list'), picker = el('draft-picker'), version = el('version');
    list.replaceChildren();
    picker.replaceChildren(new Option('本机草稿 · ' + roots.length, ''));
    el('draft-count').textContent = roots.length;
    if (!roots.length) list.append(node('p', '编辑后会自动保存在这里。'));
    for (const root of roots) {
      const text = root.title || '未命名草稿';
      const btn = node('button', '');
      btn.type = 'button';
      btn.value = root.rootId;
      btn.setAttribute('aria-current', String(root.rootId === record?.rootId));
      btn.append(node('span', text), node('small', stamp(root.updatedAt)));
      list.append(btn);
      picker.add(new Option(text, root.rootId));
    }
    choose(picker, record?.rootId ?? '');
    version.replaceChildren(new Option(versions.length ? '当前草稿 · ' + versions.length + ' 版' : '暂无历史版本', ''));
    const numbers = new Map(versions.map((item, i) => [item.revisionId, versions.length - i]));
    for (const item of versions) {
      const from = numbers.get(item.parentId);
      const branch = from && from + 1 !== numbers.get(item.revisionId) ? ' · 源自 v' + from : '';
      version.add(new Option('v' + numbers.get(item.revisionId) + ' · ' + stamp(item.updatedAt) + branch, item.revisionId));
    }
    choose(version, selectedVersion);
    version.disabled = !versions.length;
    el('remove-draft').disabled = !record;
  }

  function saveError(error) {
    if (signal.aborted) return;
    el('save-state').textContent = '尚未保存';
    el('save-error').hidden = false;
    el('save-error').textContent = '未能保存到本机。' + error.message + ' 请复制内容备份，或复制为新草稿后重试。';
  }

  // Capture form data before a navigation can clear the DOM. Read the stamp only once
  // prior writes have committed, so a slow save cannot revert a subsequent edit.
  function save(commit = false, copy = false) {
    clearTimeout(timer);
    const serial = changes;
    if (!commit && !copy && serial === persisted) return saving;
    const data = snapshot(commit), attachments = [...files];
    const write = saving.catch(() => {}).then(async () => {
      if (!copy && !commit && serial === persisted) return true;
      const base = !copy && record ? { rootId: record.rootId, revisionId: record.revisionId, stamp: record.stamp } : {};
      record = await store.save({ ...base, data, files: attachments }, { commit });
      persisted = serial;
      if (commit && changes === serial) ticketEdited = false;
      selectedVersion = '';
      if (signal.aborted) return true;
      el('save-error').hidden = true;
      if (changes === serial) el('save-state').textContent = '已保存到本机';
      await history().catch(() => notify('草稿已保存，暂时无法更新列表。', true));
      return true;
    });
    saving = write;
    write.catch(saveError);
    return write;
  }

  function changed(ticket = false) {
    if (ticket) ticketEdited = true;
    changes++;
    el('save-state').textContent = '正在保存…';
    clearTimeout(timer);
    timer = setTimeout(() => save(), 450);
  }

  function view(which) {
    desk.dataset.current = which;
    for (const btn of editor.querySelectorAll('[data-view]')) btn.setAttribute('aria-pressed', String(btn.dataset.view === which));
  }

  function render(show) {
    releasePreview?.();
    releasePreview = null;
    el('preview').replaceChildren();
    el('preview').hidden = !show;
    body.hidden = show;
    el('source-view').setAttribute('aria-pressed', String(!show));
    el('preview-view').setAttribute('aria-pressed', String(show));
    if (show) {
      if (!body.value) el('preview').textContent = '填写正文后可查看预览。';
      else releasePreview = preview(el('preview'), body.value, fields.format, files);
    }
  }

  function templateHint() {
    const type = currentType();
    editor.querySelector('.template-row').hidden = !type?.template && !type?.templateSummary;
    el('template-name').textContent = (type?.name || '') + ' · 项目模板';
  }

  const scope = () => ({ origin: new URL(fields.issueUrl).origin, project: project.key });
  const read = async (key, extra, task) => {
    const result = await api.reference(key, task, extra);
    task.throwIfAborted();
    return result;
  };
  function selectionChanged() {
    checkSelection([...sources.selected(), ...documents.selected()]);
    updateScope();
  }
  const documents = localDocuments(el('documents'), {
    run, changed: selectionChanged, allowText: capabilities.ai, vision: capabilities.ai && capabilities.vision,
  });
  const sources = sourcePanel(el('reference'), {
    run, scope, read, vision: capabilities.ai && capabilities.vision, allowText: capabilities.ai,
    update: (issues, focus) => { showReferences(issues, focus); updateScope(); changed(); },
    add: (link, task) => loadReference(link, task, true), changed: selectionChanged,
  });

  function showReferences(issues, focus) {
    references = issues;
    sourceImageFiles = sourceImageFiles.filter(file => issues.some(issue => issue.key === file.key));
    el('reference-count').textContent = issues.length
      ? '已关联 ' + issues.length + ' / ' + maxRelatedIssues + ' 张'
      : '可选 · 最多 ' + maxRelatedIssues + ' 张';
    sources.draw(issues, focus);
  }

  function showUnknowns(items) {
    unknowns = items || [];
    el('unknowns').hidden = !unknowns.length;
    el('unknowns').querySelector('ul').replaceChildren(...unknowns.map(item => node('li', item)));
  }

  function updateScope() {
    const draft = el('mode').value === 'draft';
    const reuse = !draft && el('reuse').checked;
    el('revision-brief').hidden = draft;
    const scope = draft ? ['描述'] : ['当前标题与正文', '修改要求'];
    if (reuse) scope.push('原描述');
    if (reuse || draft) {
      if (el('related').value.trim() || references.length || singleIssue.test(request.value.trim())) scope.push('关联工单的标题和正文');
      const count = commentCount(references);
      if (count) scope.push(count + ' 条已选评论');
      if (/#comment-\d+/.test(el('related').value) ||
          (!references.length && !el('related').value.trim() && singleIssue.test(request.value.trim()) &&
            request.value.includes('#comment-'))) scope.push('链接指定的评论');
      const selected = sources.selected().filter(file => !file.parts);
      const parts = [...sources.selected(), ...documents.selected()].flatMap(file => file.parts || []);
      const pages = parts.filter(item => item.dataUrl).length;
      if (parts.length > pages) scope.push((parts.length - pages) + ' 项文档文字或图表数据');
      if (pages) scope.push(pages + ' 张文档画面（逐张识图）');
      const images = selected.filter(file => file.image).length;
      if (images) scope.push(images + ' 张原票图片的压缩副本');
      if (selected.length > images) scope.push((selected.length - images) + ' 份原票文本附件');
      if (el('material').value.trim()) scope.push('补充资料');
    }
    if (selectedFiles.size) scope.push(selectedFiles.size + ' 张勾选截图的压缩副本');
    const excluded = !draft && !reuse && (commentCount(references) || sources.selected().length || documents.selected().length);
    el('send-scope').textContent = '将向模型发送' + scope.join('、') + '及工单类型、模板和分类。不查询源码。' +
      (excluded ? '本轮未勾选重用原始资料，已选评论和原票附件不会发送。本地文档也不会发送。' : '');
    el('generate').textContent = 'AI ' + el('mode').selectedOptions[0].text;
  }

  function clearImages() {
    el('files').replaceChildren();
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }

  function showFiles() {
    clearImages();
    el('file-count').textContent = files.length ? files.length + ' / 5 张' : '可粘贴或拖入截图';
    for (const file of files) {
      const li = node('li', ''), image = document.createElement('img'), caption = node('div', '');
      image.alt = file.name;
      image.src = URL.createObjectURL(file);
      urls.push(image.src);
      const download = node('a', file.name);
      download.href = image.src;
      download.download = file.name;
      download.title = '下载原图 ' + file.name;
      caption.append(download);
      if (capabilities.ai && capabilities.vision) {
        const label = node('label', '发送给 AI'), box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selectedFiles.has(file.name);
        box.dataset.file = file.name;
        label.className = 'check';
        label.prepend(box);
        caption.append(label);
      }
      const evidence = imageNotes.find(item => item.name === file.name);
      if (evidence) {
        const info = node('details', '');
        info.append(node('summary', '识别结果'), node('p', evidence.text));
        caption.append(info);
      }
      const remove = node('button', '移除');
      remove.type = 'button';
      remove.className = 'subtle';
      remove.setAttribute('aria-label', '移除 ' + file.name);
      remove.dataset.remove = file.name;
      li.append(image, caption, remove);
      el('files').append(li);
    }
    updateScope();
  }

  function showDraft(next, version = '') {
    signal.throwIfAborted();
    record = next;
    selectedVersion = version;
    changes = persisted = 0;
    const data = record?.data ?? {};
    ticketEdited = !!data.ticketEdited;
    const defaultType = fields.types.find(type => /^(task|任务|タスク)$/i.test(type.name));
    choose(el('issue-type'), data.typeId ?? defaultType?.id);
    choose(el('category'), data.categoryId ?? '');
    choose(el('assignee'), data.assigneeId ?? '');
    choose(el('language'), data.language || store.pref('language', 'zh-CN'));
    choose(el('model'), store.pref('model', ''));
    request.value = data.request || '';
    // Older versions kept the already-read key in the input.
    el('related').value = data.reference && data.related === data.reference.key ? '' : data.related || '';
    el('material').value = data.material || '';
    el('extra').open = !!data.material;
    el('instruction').value = data.instruction || '';
    title.value = data.summary || '';
    body.value = data.description || '';
    el('mode').value = title.value && body.value ? 'revise' : 'draft';
    el('reuse').checked = false;
    el('save-error').hidden = true;
    el('save-state').textContent = version ? '历史版本 · 修改后另存' : record ? '已保存到本机' : '仅本机保存';
    showUnknowns(data.unknowns);
    files = next?.files ?? [];
    selectedFiles.clear();
    imageNotes = data.imageNotes || [];
    sourceImageFiles = data.sourceImageFiles ?? [];
    documents.clear();
    sources.clear();
    showReferences(data.references ?? issueList(data.reference));
    showFiles();
    templateHint();
    render(false);
    view(record && (title.value || body.value) ? 'ticket' : 'sources');
  }

  async function openDraft(rootId, version = '') {
    await save();
    signal.throwIfAborted();
    // Protect an unversioned working copy before allowing edits to branch from an older snapshot.
    if (version && !selectedVersion && record && !record.data.committed) await save(true);
    signal.throwIfAborted();
    const next = rootId ? await store.load(rootId, version || undefined, version ? record?.stamp : undefined) : null;
    signal.throwIfAborted();
    if (rootId && !next) throw new Error('此草稿或版本已被删除，请刷新列表。');
    if (rootId) await store.select(rootId);
    signal.throwIfAborted();
    showDraft(next, version);
    await history();
  }

  function addFiles(incoming) {
    if (!incoming.length || controller) return;
    const docs = incoming.filter(file => documentType(file.name));
    if (docs.length) {
      addFiles(incoming.filter(file => !documentType(file.name)));
      view('sources');
      return run(task => documents.add(docs, task));
    }
    const all = [...files, ...incoming];
    if (all.length > 5 || all.reduce((sum, file) => sum + file.size, 0) > 10 * 1024 * 1024) {
      notify('本次未添加。截图最多 5 张，合计不能超过 10 MB。', true);
      return;
    }
    try {
      const names = new Set(files.map(item => item.name));
      const added = incoming.map(file => namedImage(file, names));
      files = [...files, ...added];
      if (capabilities.ai && capabilities.vision) added.forEach(file => selectedFiles.add(file.name));
      showFiles();
      if (!el('preview').hidden) render(true);
      changed();
      view('sources');
      notify(added.some((file, i) => file.name !== incoming[i].name)
        ? '已调整重名或含特殊字符的文件名。手动附图时请使用列表中的文件名。' : '截图已添加到本机草稿。');
    } catch (error) {
      notify(error.message, true);
    }
  }

  function editBody(value) {
    if (value.length > body.maxLength) throw new Error('合并后的正文超过 40000 字，请先精简。');
    body.value = value;
    render(false);
    view('ticket');
    changed(true);
  }

  async function copyText(text, fallback) {
    if (!text.trim()) return notify('请先填写要复制的内容。', true);
    try {
      await navigator.clipboard.writeText(text);
      if (!signal.aborted) notify('已复制到剪贴板。');
    } catch {
      if (signal.aborted) return;
      render(false);
      fallback.focus();
      fallback.select();
      notify('浏览器未允许复制，已选中可复制的内容，请手动复制。', true);
    }
  }

  async function loadReference(input, task, suggested = false) {
    if (!input) throw new Error('请填写本项目的工单编号或链接。');
    const targets = parseIssueTargets(input, scope());
    notify('正在读取关联工单与指定评论…');
    const review = await sources.load(targets, task, targets.find(item => item.commentIds.length)?.key);
    if (!suggested) el('related').value = '';
    updateScope();
    notify('已关联 ' + references.length + ' 张工单，已选 ' + commentCount(references) + ' 条评论。');
    return review;
  }

  async function generate(task) {
    const mode = el('mode').value;
    const initial = mode === 'draft';
    const sendOriginal = initial || el('reuse').checked;
    const previous = { summary: title.value, description: body.value };
    const type = currentType();
    const raw = request.value.trim();
    const related = el('related').value.trim();
    if (!initial && (!title.value.trim() || !body.value.trim())) {
      throw new Error('请先填写标题和正文，或改用「生成草稿」。');
    }
    const direct = !references.length && !related && singleIssue.test(raw);
    if (sendOriginal && (related || direct)) {
      const review = await loadReference(related || raw, task);
      // A pasted comment is now an explicit selection. Removing it must also remove it on the next revision.
      if (direct && raw.includes('#comment-')) {
        request.value = '';
        updateScope();
      }
      if (review) {
        view('sources');
        throw new Error(review);
      }
    }
    const input = {
      mode, request: initial ? raw : el('instruction').value.trim(),
      language: el('language').value, format: fields.format, issueType: type?.name || '',
      template: type?.template || '', templateSummary: type?.templateSummary || '',
      category: option(fields.categories, el('category').value)?.name, model: el('model').value,
      images: [],
    };
    const sourceFiles = sendOriginal ? sources.selected() : [];
    const evidence = [...sourceFiles, ...(sendOriginal ? documents.selected() : [])];
    checkSelection(evidence);
    const selections = evidence.flatMap(file => file.parts ? file.parts.map(part => ({
      name: file.name + ' · ' + part.label, id: file.id, url: file.url, image: !!part.dataUrl,
      text: part.text, dataUrl: part.dataUrl,
    })) : [file]);
    if (!initial) input.previous = previous;
    if (sendOriginal) {
      const tickets = references.map(({ key, url, summary, description }) => ({ key, url, summary, description }));
      if (tickets.length) input.reference = tickets.length === 1 ? tickets[0] : tickets;
      if (initial && direct && raw.includes('#comment-')) input.request = '';
      input.material = sourceMaterial([!initial && request.value.trim(), el('material').value.trim()].filter(Boolean).join('\n\n'), references,
        selections.filter(file => !file.image));
    }
    if (!input.request && !input.material && !input.reference && !selectedFiles.size && !selections.length &&
        (mode === 'draft' || mode === 'revise')) {
      throw new Error(initial ? '请填写描述、关联工单或勾选截图。' : '请填写修改要求或勾选补充资料。');
    }
    // Preserve the working copy even if the model fails or another tab edits this draft.
    await save(ticketEdited && !!(previous.summary || previous.description));
    task.throwIfAborted();
    const options = { signal: task, onQueue(position) {
      if (!task.aborted) notify('AI 正在排队 · 第 ' + position + ' 位');
    } };
    for (const file of selections.filter(file => file.image)) {
      notify('正在识别「' + file.name + '」…');
      const visual = file.dataUrl ? new File([Uint8Array.from(atob(file.dataUrl.split(',')[1]), c => c.charCodeAt(0))],
        'document.jpg', { type: 'image/jpeg' }) : new File([file.blob], file.name, { type: file.blob.type });
      const result = await api.analyze(visual, options);
      task.throwIfAborted();
      input.material = sourceMaterial(input.material, [], [{ ...file, text: result.text }]);
    }
    for (const file of files.filter(item => selectedFiles.has(item.name))) {
      notify('正在识别截图 ' + (input.images.length + 1) + ' / ' + selectedFiles.size + '…');
      let result;
      try { result = await api.analyze(file, options); }
      catch (error) { throw new Error('未能读取「' + file.name + '」。' + error.message + ' 可取消勾选后继续。'); }
      task.throwIfAborted();
      input.images.push({ name: file.name, text: result.text });
    }
    notify('正在整理工单草稿…');
    // Resolve image tags locally even on revisions without reuse. Never persist or resend preview bytes.
    const anchors = new Map();
    for (const { key, id, name, commentId, image } of [...(initial ? [] : sourceImageFiles), ...sourceFiles]) {
      if (image) anchors.set(key + '/' + id, { key, id, name, commentId, image });
    }
    const nextImages = [...anchors.values()];
    const delivery = { references: { issues: references, sourceFiles: nextImages },
      localNames: files.map(file => file.name) };
    const result = await api.generate(input, { ...options, delivery });
    task.throwIfAborted();
    title.value = result.summary;
    body.value = result.description;
    if (mode !== 'title') {
      sourceImageFiles = nextImages;
      showUnknowns(result.unknowns);
    }
    imageNotes = [...imageNotes.filter(row => !selectedFiles.has(row.name)), ...input.images];
    selectedFiles.clear();
    if (sendOriginal) { sources.deselect(); documents.deselect(); }
    el('mode').value = 'revise';
    el('instruction').value = '';
    el('reuse').checked = false;
    showFiles();
    render(false);
    view('ticket');
    changed(true);
    await save(true);
    if (!signal.aborted) notify('已保存新版本，请核对草稿内容。');
  }

  listOptions('issue-type', fields.types);
  listOptions('assignee', fields.users, '未指定');
  listOptions('category', fields.categories, '无分类');
  listOptions('model', capabilities.models || []);
  el('format').textContent = formats[fields.format] || '纯文本';
  el('preview-view').disabled = fields.format === 'plain';
  el('ai').hidden = !capabilities.ai;
  el('manual-note').hidden = capabilities.ai;
  if (!capabilities.ai || !capabilities.vision) el('file-hint').append(' 截图仅保存在本机。');
  if (fields.warnings?.length) {
    el('field-warning').textContent = fields.warnings.join(' ');
    el('field-warning').hidden = false;
  }
  if (fields.issueUrl && /^https:\/\//.test(fields.issueUrl)) {
    el('backlog').href = fields.issueUrl;
    el('backlog').hidden = false;
  }

  on('new-draft', 'click', async () => {
    await run(() => openDraft(null));
    if (!signal.aborted && !record) request.focus();
  });
  on('draft-list', 'click', event => {
    const item = event.target.closest('button');
    if (item) run(() => openDraft(item.value));
  });
  on('draft-picker', 'change', event => run(() => openDraft(event.target.value)));
  on('version', 'change', event => run(() => openDraft(record.rootId, event.target.value)));
  on('duplicate', 'click', () => run(async () => {
    await save(true, true);
    if (!signal.aborted) notify('已复制为独立草稿。');
  }));
  on('remove-draft', 'click', () => run(async () => {
    if (!record || !confirm('删除本机的整组草稿、所有版本和相关截图？删除后无法恢复。')) return;
    await save();
    signal.throwIfAborted();
    await store.remove(record.rootId, record.stamp);
    signal.throwIfAborted();
    showDraft(null);
    await history();
  }));
  on('save-version', 'click', () => run(async () => {
    await save(true);
    if (!signal.aborted) notify('已保存新版本。');
  }));
  for (const button of editor.querySelectorAll('[data-view]')) on(button, 'click', () => view(button.dataset.view));
  on('source-view', 'click', () => render(false));
  on('preview-view', 'click', () => render(true));
  on('copy-title', 'click', () => copyText(title.value, title));
  on('copy-body', 'click', () => copyText(body.value, body));
  on('copy-all', 'click', () => copyText([title.value, body.value].filter(Boolean).join('\n\n'), body.value ? body : title));
  on('apply-template', 'click', () => run(() => {
    const type = currentType();
    const summary = !title.value.trim() && type?.templateSummary;
    const description = !body.value.trim() && type?.template;
    if (!summary && !description) return notify('没有可填入的空白字段，已保留原稿。');
    if (summary?.length > title.maxLength || description?.length > body.maxLength) throw new Error('模板长度超过限制。');
    if (summary) title.value = summary;
    editBody(description || body.value);
  }));
  on('append-request', 'click', () => run(() => {
    if (!request.value.trim()) throw new Error('请先填写需求或问题描述。');
    editBody([body.value, request.value.trim()].filter(Boolean).join('\n\n'));
  }));
  on('read-reference', 'click', () => run(task => loadReference(el('related').value.trim(), task)));
  on('add-files', 'click', () => el('file-input').click());
  on('file-input', 'change', event => {
    addFiles([...event.target.files]);
    event.target.value = '';
  });
  on(editor, 'paste', event => {
    if (!event.clipboardData?.files.length) return;
    event.preventDefault();
    addFiles([...event.clipboardData.files]);
  });
  on(editor, 'dragover', event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  });
  on(editor, 'drop', event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
  });
  on('files', 'click', event => {
    const name = event.target.dataset.remove;
    if (!name) return;
    files = files.filter(file => file.name !== name);
    imageNotes = imageNotes.filter(note => note.name !== name);
    selectedFiles.delete(name);
    showFiles();
    if (!el('preview').hidden) render(true);
    if (body.value.includes(name)) notify('已移除截图，请检查正文中保留的图片引用。');
    changed();
  });
  on('files', 'change', event => {
    const { dataset, checked } = event.target;
    if (checked) selectedFiles.add(dataset.file);
    else selectedFiles.delete(dataset.file);
    updateScope();
  });
  on('generate', 'click', () => run(generate, true));
  on('stop-ai', 'click', () => controller?.abort());
  on(editor, 'input', event => {
    const id = event.target.id;
    if (id === 'issue-type') templateHint();
    if (id === 'language' || id === 'model') store.setPref(id, event.target.value);
    if (id === 'mode') el('reuse').checked = false;
    updateScope();
    if (id && !['file-input', 'mode', 'reuse', 'model'].includes(id)) {
      changed(['draft-title', 'draft-body', 'issue-type', 'category', 'assignee'].includes(id));
    }
  });
  on(window, 'beforeunload', event => {
    if (changes === persisted) return;
    save();
    event.preventDefault();
    event.returnValue = true;
  });
  signal.addEventListener('abort', () => {
    if (changes !== persisted) save();
    clearTimeout(fade);
    controller?.abort();
    releasePreview?.();
    clearImages();
    documents.clear();
    sources.clear();
    document.body.classList.remove('editing');
    for (const panel of panels) panel.hidden = true;
    for (const id of ['editor', 'draft-list', 'draft-picker', 'version', 'draft-count', 'save-state']) el(id).replaceChildren();
  }, { once: true });

  try {
    const latest = await store.load();
    signal.throwIfAborted();
    showDraft(latest);
    await history();
  } catch (error) {
    signal.throwIfAborted();
    if (!record) showDraft(null);
    saveError(error);
  }
  signal.throwIfAborted();
  for (const panel of panels) panel.hidden = false;
  lock(false);
  document.body.classList.add('editing');
  return { flush: () => save() };
}
