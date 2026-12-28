import { checkSelection, localDocuments } from '../../src/core/documents.js';
import { localText, documentType, issueList, maxRelatedIssues, parseIssueTargets } from '../../src/core/references.js';
import { commentCount, sourcePanel } from '../../src/core/source-panel.js';
import { commentMaterial } from '../../src/core/editor-draft.js';
import { categorySummary } from '../../src/core/fields.js';
import { checkScreenshots } from '../../src/core/limits.js';
import { viewPictures } from '../../src/core/screenshot-tools.js';
import { chooseRevision, decoratePreview, renderReview } from '../../src/core/draft-review.js';
import { evidenceSources, contractWarnings } from '../../src/core/evidence.js';
import { submissionPanel } from './submission.js';
import { investigationPanel } from './investigation.js';
import { modelPicker } from './model-picker.js';
import { conversation } from './conversation.js';
import { workbenchNav } from './workbench-nav.js';
import { el, node, option, choose, listOptions, restoreFields } from './editor-view.js';
import { draftSession } from './draft-session.js';
import { renderHistory } from './draft-history.js';
import { attachmentGallery, namedImage } from './draft-attachments.js';
import { categorySuggestions, prepareEvidence, recognizeEvidence, imageDelivery } from './draft-generation.js';
import { proposeRevision } from './draft-review.js';
import { chatDraftGenerator } from './chat-draft.js';

const formats = { markdown: 'Markdown', backlog: 'Backlog', plain: '纯文本' };
const singleIssue = /^(?:https:\/\/[^/]+\/view\/)?[a-zA-Z][\w]*-[1-9]\d*(?:#comment-[1-9]\d*)?$/;

export async function mountEditor({ project, fields, capabilities, store, api, preview, signal }) {
  signal.throwIfAborted();
  const editor = el('editor');
  editor.replaceChildren(el('editor-form').content.cloneNode(true));
  const desk = editor.querySelector('.desk');
  const feedback = editor.querySelector('.feedback');
  const panels = [el('recent'), el('new-draft'), el('draft-tools'), editor];
  const request = el('request'), title = el('draft-title'), body = el('draft-body');
  const currentType = () => option(fields.types, el('issue-type').value);
  const defaultType = fields.types.find(type => /^(task|任务|タスク)$/i.test(type.name)) || fields.types[0];
  const currentCategory = () => option(fields.categories, el('category').value)?.name;
  let previousCategory;
  const { categoryOptions, suggestedCategory } = categorySuggestions(fields, title.maxLength);
  const suggestCategory = mode => !field('categories', 'categoryId', 'category') && !el('category').value &&
    ['draft', 'organize', 'revise'].includes(mode);
  const selectedFiles = new Set();
  // A name already quoted by a ticket must not silently become a link to a new file.
  const retiredImages = new Set();
  function usedNames() {
    const linked = session.record?.data.chatImages?.map(image => image.name) || [];
    return new Set([...files.map(file => file.name), ...retiredImages, ...linked].map(name => name.normalize().toLowerCase()));
  }
  function unlinkImage(name) {
    if (body.value.includes(name) || review.some(row => row.ids?.includes('image:' + name))) retiredImages.add(name);
    reviewSources = reviewSources.filter(row => row.id !== 'image:' + name);
    imageNotes = imageNotes.filter(note => note.name !== name);
  }
  let references = [], files = [], unknowns = [], imageNotes = [], sourceImageFiles = [];
  let annotations = [], review = [], reviewSources = [], warnings = [];
  let analyzed = new WeakMap(), failedImage = null, sourcesChanged = false;
  const selectedShots = () => files.filter(file => selectedFiles.has(file.name));
  const selection = () => [...sources.selected(), ...documents.selected()];
  const reuseSources = () => el('mode').value === 'draft' || el('reuse').checked;
  let releasePreview, controller, fade;
  let investigationReport = '', reviewWarning = '';
  // Saving a recovery copy clears the dirty flag, not the user's authorship.
  let protectEdits = false;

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
    el('open-chat').disabled = value;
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
      choose(el('version'), session.selectedVersion);
      choose(el('draft-picker'), session.record?.rootId ?? '');
      notify(error.code === 'STOP_UNCONFIRMED' ? error.message :
        task.aborted ? '已停止等待。已发出的模型请求可能仍会计费。' :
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
    return fields.unavailable?.includes(group) ? session.record?.data[key] ?? '' : el(id).value;
  }

  function snapshot(commit) {
    const { conversationId, chatRevision, chatImages, chatVersion, chatReview, language } = session.record?.data ?? {};
    const revision = language === el('language').value ? chatRevision : null;
    return {
      ...(conversationId && { conversationId, chatRevision: revision, chatImages, chatVersion }),
      ...(chatReview && { chatReview }),
      request: request.value, related: el('related').value, material: el('material').value,
      annotations, retiredImages: [...retiredImages], review, warnings, sourcesChanged, ordinary: el('ordinary').checked,
      references, imageNotes, sourceImageFiles, instruction: el('instruction').value, unknowns,
      typeId: field('types', 'typeId', 'issue-type'), language: el('language').value,
      categoryId: field('categories', 'categoryId', 'category'), assigneeId: field('users', 'assigneeId', 'assignee'),
      delivery: submission?.selection() ?? session.record?.data.delivery,
      ...(investigationReport && { investigationReport }), reviewWarning,
      summary: title.value, description: body.value, ticketEdited: !commit && session.ticketEdited, protectEdits, committed: commit,
    };
  }

  function history() {
    return renderHistory({ store, session, signal, submission });
  }

  function saveError(error) {
    if (signal.aborted) return;
    el('save-state').textContent = '尚未保存';
    el('save-error').hidden = false;
    el('save-error').textContent = '未能保存到本机。' + error.message + ' 请复制内容备份，或复制为新草稿后重试。';
  }

  const session = draftSession({
    store, signal, snapshot, getFiles: () => files, saveError,
    onSaving() { el('save-state').textContent = '正在保存…'; },
    async onSaved(latest) {
      el('save-error').hidden = true;
      if (latest) el('save-state').textContent = '已保存到本机';
      await history().catch(() => notify('草稿已保存，暂时无法更新列表。', true));
    },
  });
  const { save, changed, selectDraft } = session;

  function view(which) {
    desk.dataset.current = which;
    for (const btn of editor.querySelectorAll('[data-view]')) btn.setAttribute('aria-pressed', String(btn.dataset.view === which));
  }

  // Desktop stacks the two panes. On a phone switching tabs also needs
  // to reveal the saved field when it is below the visible area.
  function revealDraftSources() {
    if (signal.aborted || desk.dataset.current !== 'sources' || !editor.getClientRects().length) return;
    if (request.value.trim()) el('sources').scrollIntoView({ block: 'start' });
    else if (references.length || el('related').value.trim()) el('related').scrollIntoView({ block: 'center' });
    else el('material').scrollIntoView({ block: 'center' });
  }

  function render(show) {
    releasePreview?.();
    releasePreview = null;
    el('preview').replaceChildren();
    el('preview').hidden = !show;
    body.hidden = show;
    el('title-preview').textContent = show ? title.value : '';
    el('source-view').setAttribute('aria-pressed', String(!show));
    el('preview-view').setAttribute('aria-pressed', String(show));
    if (show) {
      if (!body.value) el('preview').textContent = '填写正文后可查看预览。';
      else {
        releasePreview = preview(el('preview'), body.value, fields.format, files);
        decoratePreview(el('preview'), { review, description: body.value, sources: currentSources(), onImage: openSourceImage,
          reviewContainer: el('unknowns') });
        for (const image of el('preview').querySelectorAll('.ticket-image[data-file-index] img')) {
          const index = Number(image.parentElement.dataset.fileIndex);
          image.tabIndex = 0;
          image.setAttribute('role', 'button');
          image.onclick = () => viewPictures(pictures(), index, false, signal);
          image.onkeydown = event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            // The dialog takes focus immediately. Suppress this key's native
            // activation so it cannot also trigger the first dialog control.
            event.preventDefault();
            if (!event.repeat) image.click();
          };
        }
      }
    }
  }

  function updateMetadata() {
    previousCategory = currentCategory();
    for (const select of editor.querySelectorAll('.metadata select')) {
      select.title = select.selectedOptions[0]?.text || '';
    }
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
    checkSelection(selection(), reuseSources() ? selectedShots() : []);
    if (review.length) showReview();
    updateScope();
  }
  const documents = localDocuments(el('documents'), {
    run, changed: selectionChanged, allowText: capabilities.ai, vision: capabilities.ai && capabilities.vision,
  });
  const addDocument = el('documents').querySelector('button');
  addDocument.replaceChildren('参考文档', node('small', 'PDF、Excel、Markdown'));
  addDocument.title = '选择 PDF、Excel、Markdown 或文本文件';
  const sources = sourcePanel(el('reference'), {
    getDraft: () => ({ summary: title.value, description: body.value, review }),
    run, scope, read, vision: capabilities.ai && capabilities.vision, allowText: capabilities.ai,
    update: (issues, focus) => {
      showReferences(issues, focus);
      if (sources.hasChanges() && body.value) {
        sourcesChanged = true;
        showReview();
      }
      updateScope();
      changed();
    },
    add: (link, task) => loadReference(link, task, true), changed: selectionChanged,
  });

  function showReferences(issues, focus) {
    references = issues;
    sourceImageFiles = sourceImageFiles.filter(file => issues.some(issue => issue.key === file.key));
    el('reference-count').textContent = issues.length
      ? '已关联 ' + issues.length + ' / ' + maxRelatedIssues + ' 张'
      : '最多 ' + maxRelatedIssues + ' 张';
    sources.draw(issues, focus);
  }

  function openSourceImage(id) {
    if (id.startsWith('file:')) {
      const images = sources.previewImages();
      const index = images.findIndex(file => 'file:' + file.id === id);
      if (index < 0) return notify('原票图片预览已关闭，请重新读取该附件。');
      return viewPictures(images.map(file => ({ name: file.name, src: file.preview })), index, false, signal);
    }
    viewPictures(pictures(), files.findIndex(file => 'image:' + file.name === id), false, signal);
  }

  function currentSources() {
    const originals = new Map(sources.previewImages().map(file => ['file:' + file.id, file]));
    return reviewSources.flatMap(item => {
      const original = originals.get(item.id);
      if (original) return [{ ...item, image: true, label: '原票图 · ' + original.name }];
      if (!item.image) return [item];
      const index = files.findIndex(file => item.id === 'image:' + file.name);
      return index < 0 ? [] : [{ ...item, label: '图 ' + (index + 1) + ' · ' + files[index].name }];
    });
  }

  function showReview() {
    const warning = el('review-warnings');
    const lines = [...warnings];
    if (reviewWarning) lines.unshift(reviewWarning);
    if (sourcesChanged) lines.push('关联资料已变更，请核对旧稿的依据和已确认项，再选择是否修订。');
    warning.hidden = !lines.length;
    warning.textContent = lines.join('\n');
    const items = currentSources();
    renderReview(el('unknowns'), {
      description: body.value, getDescription: () => body.value, unknowns, review, sources: items,
      onImage: openSourceImage,
      onChange: next => {
        if (next.description.length > body.maxLength) return notify('修改后正文超过 40000 字，请精简。', true);
        body.value = next.description;
        unknowns = next.unknowns;
        review = next.review;
        protectEdits = true;
        changed(true);
        render(body.hidden);
        showReview();
      },
    });
  }

  function showRetry() {
    const area = el('send-problem');
    area.hidden = !failedImage;
    area.replaceChildren();
    if (!failedImage) return;
    const { key, name } = failedImage;
    const index = files.indexOf(key);
    const note = annotations.find(row => row.name === name);
    const context = index < 0 ? name : '图 ' + (index + 1) + (note?.group ? ' · ' + note.group : '');
    area.append(node('span', context + ' 未能识别。其他成功结果已保留。可重试、换图或取消勾选后继续，跳过后需核对该图涉及的段落。'), node('br'));
    const retry = node('button', '重试并继续');
    retry.type = 'button';
    retry.className = 'outline';
    retry.onclick = () => run(generate, true);
    area.append(retry);
    const skip = node('button', '跳过此图');
    skip.type = 'button';
    skip.className = 'subtle';
    skip.onclick = () => {
      if (index >= 0) selectedFiles.delete(name);
      else if (!documents.skip(key)) sources.skip(key);
      showFiles();
    };
    area.append(skip);
  }

  function updateScope() {
    el('related-state').textContent = references.length ? ' (' + references.length + ')' : el('related').value.trim() ? ' ✓' : '';
    el('material-state').textContent = el('material').value.trim() ? ' ✓' : '';
    const draft = el('mode').value === 'draft';
    const organizing = el('mode').value === 'organize';
    const reuse = !draft && el('reuse').checked;
    el('revision-brief').hidden = draft;
    el('optional-instruction').hidden = !organizing;
    const scope = draft ? ['描述'] : [organizing && !title.value.trim() ? '当前正文' : '当前标题与正文'];
    if (!draft && (!organizing || el('instruction').value.trim())) scope.push('修改要求');
    if (reuse && request.value.trim()) scope.push('原描述');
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
    const investigationScope = investigation?.scope();
    picker.scope(!!investigationScope);
    el('send-scope').textContent = '将向模型发送' + scope.join('、') + '及工单类型、模板和' +
      (suggestCategory(el('mode').value) && categoryOptions.length ? '项目分类列表。未选分类时由 AI 自动选择，生成后可修改。' : '分类。') +
      (investigationScope || '不查询源码。') +
      (excluded ? '本轮未勾选重用原始资料，已选评论和原票附件不会发送。本地文档也不会发送。' : '');
    const evidence = reuseSources() ? selection() : [];
    const visuals = [...selectedShots(), ...evidence.flatMap(item => item.parts?.filter(part => part.dataUrl) || (item.image ? [item.blob] : []))];
    if (failedImage && !visuals.includes(failedImage.key)) failedImage = null;
    showRetry();
    const cached = visuals.filter(item => analyzed.has(item)).length;
    if (visuals.length) el('send-scope').textContent += ' 预计识图 ' + (visuals.length - cached) +
      ' 次' + (cached ? '，复用 ' + cached + ' 张' : '') + (investigationScope ? '。' : '，另生成 1 次。');
    const scenarios = [];
    if (visuals.length > 1) scenarios.push('按操作整理图片');
    if (reuseSources() && (references.length || el('related').value.trim() || singleIssue.test(request.value.trim()))) {
      scenarios.push('梳理前后端分工');
    }
    el('draft-guidance').hidden = !scenarios.length && !el('ordinary').checked;
    el('guidance-text').textContent = el('ordinary').checked ? '按描述和模板起草' : '自动 · ' + scenarios.join('、');
    const hint = el('contract-hint');
    const material = [el('material').value, ...evidence.flatMap(file => file.parts?.map(part => part.text) || [file.text])].filter(Boolean).join('\n');
    hint.textContent = reuseSources() && references.length && !el('ordinary').checked ?
      contractWarnings({ issues: references, material }).join('\n') : '';
    hint.hidden = !hint.textContent;
    el('generate').textContent = (investigationScope ? 'AI 调查并' : 'AI ') + el('mode').selectedOptions[0].text;
  }

  const gallery = attachmentGallery({
    signal, capabilities, selectedFiles, onReplace: replacePicture,
    onMove(from, to) {
      const next = [...files];
      next.splice(to, 0, ...next.splice(from, 1));
      files = next;
      showFiles();
      if (body.hidden) render(true);
      changed();
    },
    onNote(index, note) {
      const name = files[index].name;
      annotations = [...annotations.filter(row => row.name !== name), { name, ...note }];
      changed();
    },
  });
  const { clearImages } = gallery;
  const pictures = () => gallery.pictures(files, annotations);

  function replacePicture(index, incoming) {
    const old = files[index];
    try {
      const next = namedImage(incoming, usedNames());
      const updated = files.with(index, next);
      checkScreenshots(updated);
      if (reuseSources()) checkSelection(selection(), updated.filter(file =>
        selectedFiles.has(file === next ? old.name : file.name)));
      files = updated;
      if (selectedFiles.delete(old.name)) selectedFiles.add(next.name);
      unlinkImage(old.name);
      annotations = annotations.map(note => note.name === old.name ? { ...note, name: next.name } : note);
      showFiles();
      render(body.hidden);
      changed();
      if (body.value.includes(old.name)) notify('已换图，请重新核对正文中的「' + old.name + '」及相关描述。');
    } catch (error) { notify(error.message, true); }
  }

  function showFiles() {
    gallery.show(files, annotations, imageNotes, submission?.showFiles(files));
    showReview();
    updateScope();
  }

  function showDraft(next, version = '') {
    signal.throwIfAborted();
    editor.scrollTop = el('sources').scrollTop = el('ticket').scrollTop = 0;
    session.reset(next, version);
    const data = session.record?.data ?? {};
    investigationReport = data.investigationReport || '';
    reviewWarning = data.reviewWarning || '';
    investigation?.reset(investigationReport);
    submission?.reset(data.delivery);
    protectEdits = data.protectEdits ?? session.ticketEdited;
    restoreFields({ record: next, version, defaultType, submission, store });
    unknowns = data.unknowns || [];
    review = data.review || [];
    annotations = data.annotations || [];
    retiredImages.clear();
    for (const name of data.retiredImages || []) retiredImages.add(name);
    warnings = data.warnings || [];
    sourcesChanged = data.sourcesChanged || false;
    el('ordinary').checked = !!data.ordinary;
    failedImage = null;
    analyzed = new WeakMap();
    files = next?.files ?? [];
    selectedFiles.clear();
    imageNotes = data.imageNotes || [];
    sourceImageFiles = data.sourceImageFiles ?? [];
    documents.clear();
    sources.clear();
    showReferences(data.references ?? issueList(data.reference));
    const savedIssues = sourcesChanged ? [] : references;
    reviewSources = evidenceSources({ images: imageNotes, issues: savedIssues });
    // The draft stores only the chosen comments. Reopen their excerpts without
    // rereading Backlog, loading an attachment or assuming any new selection.
    for (const issue of savedIssues) {
      for (const row of issue.comments || []) {
        const id = 'comment:' + row.id;
        if (review.some(item => item.ids?.includes(id))) reviewSources.push({
          id, label: issue.key + ' · 评论 #' + row.id, text: commentMaterial(issue, row),
          url: issue.url + '#comment-' + row.id,
        });
      }
    }
    showFiles();
    updateMetadata();
    render(false);
    const hasSources = request.value.trim() || references.length || el('related').value.trim() || el('material').value.trim();
    view(hasSources && !title.value.trim() && !body.value.trim() ? 'sources' : 'ticket');
  }

  async function displayDraft(next, version, task) {
    showDraft(next, version);
    revealDraftSources();
    await history();
    if (!version && next && investigation) await investigation.restore(task);
  }

  async function openDraft(rootId, version = '', task) {
    const next = await selectDraft(rootId, version);
    if (!version) chat?.direct();
    await displayDraft(next, version, task);
  }

  function addFiles(incoming) {
    if (!incoming.length || controller) return;
    const docs = incoming.filter(file => documentType(file.name) || localText(file.name));
    if (docs.length) {
      addFiles(incoming.filter(file => !docs.includes(file)));
      view('sources');
      return run(async task => {
        const cards = el('documents').querySelector('div');
        const first = cards.childElementCount;
        try {
          await documents.add(docs, task);
          task.throwIfAborted();
          notify('已读取 ' + docs.length + ' 份参考文档。' + (capabilities.ai ? '请勾选需要发送给 AI 的内容。' : ''));
        } finally {
          if (!task.aborted) cards.children[first]?.scrollIntoView({ block: 'start' });
        }
      });
    }
    const all = [...files, ...incoming];
    try {
      checkScreenshots(all);
      const names = usedNames();
      const added = incoming.map(file => namedImage(file, names));
      if (reuseSources() && capabilities.ai && capabilities.vision) checkSelection(selection(), [...selectedShots(), ...added]);
      files = [...files, ...added];
      if (capabilities.ai && capabilities.vision) added.forEach(file => selectedFiles.add(file.name));
      showFiles();
      if (!el('preview').hidden) render(true);
      changed();
      notify(added.some((file, i) => file.name !== incoming[i].name)
        ? '已调整重名或含特殊字符的文件名。手动附图时请使用列表中的文件名。' : '截图已添加到本机草稿。');
    } catch (error) {
      notify(error.message, true);
    }
  }

  function editBody(value) {
    if (value.length > body.maxLength) throw new Error('合并后的正文超过 40000 字，请先精简。');
    body.value = value;
    protectEdits = true;
    showReview();
    render(false);
    view('ticket');
    editor.scrollTop = 0;
    changed(true);
  }

  async function copyText(field, label) {
    const text = field.value;
    if (!text.trim()) return notify('请先填写' + label + '。', true);
    try {
      await navigator.clipboard.writeText(text);
      if (!signal.aborted) notify(label + '已复制。');
    } catch {
      if (signal.aborted) return;
      render(false);
      field.focus();
      field.select();
      notify('浏览器未允许复制，已选中' + label + '，请手动复制。', true);
    }
  }

  async function loadReference(input, task, suggested = false, refresh = false) {
    if (!input && !refresh) throw new Error('请填写本项目的工单编号或链接。');
    let targets = input ? parseIssueTargets(input, scope()) : [];
    if (refresh) {
      // Read the union in one transaction. loadSources merges previously
      // selected comment IDs with new links and rejects partial reads.
      const merged = new Map(references.map(({ key }) => [key, { key, commentIds: [], refresh: true }]));
      for (const target of targets) merged.set(target.key, { ...target, refresh: true });
      targets = [...merged.values()];
    }
    notify('正在读取关联工单与指定评论…');
    const review = await sources.load(targets, task, targets.find(item => item.commentIds.length)?.key);
    if (!suggested) el('related').value = '';
    updateScope();
    notify('已关联 ' + references.length + ' 张工单，已选 ' + commentCount(references) + ' 条评论。');
    return review;
  }

  function requireReviewedDraft() {
    if (!session.record?.data.chatReview) return;
    view('ticket');
    el('chat-draft-review').scrollIntoView({ block: 'nearest' });
    throw new Error('请先核对旧版草稿中的调查追问和附件。');
  }

  async function generate(task) {
    requireReviewedDraft();
    const selected = investigation?.choice();
    const operation = el('mode').value;
    const organizing = operation === 'organize';
    const previous = { summary: title.value, description: body.value };
    if (organizing && !previous.description.trim()) throw new Error('请先填写正文，或改用「生成草稿」。');
    // Revision requests require a title. For an untitled working copy, send
    // the body as the report without copying it into the shorter request box.
    const bodyAsReport = organizing && !previous.summary.trim();
    const mode = organizing ? (bodyAsReport ? 'draft' : 'revise') : operation;
    const initial = mode === 'draft';
    const sendOriginal = reuseSources();
    const type = currentType();
    const raw = request.value.trim();
    const related = el('related').value.trim();
    if (!initial && (!title.value.trim() || !body.value.trim())) {
      throw new Error('请先填写标题和正文，或改用「生成草稿」。');
    }
    const direct = !references.length && !related && singleIssue.test(raw);
    if (sendOriginal && (related || direct || (!initial && references.length))) {
      const review = await loadReference(related || (direct ? raw : ''), task, false, !initial);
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
    const instruction = el('instruction').value.trim();
    let report = initial ? raw : instruction;
    if (bodyAsReport) {
      // Instructions belong to the user's request, never the reference
      // materials (whose embedded instructions the model must ignore).
      report = previous.description.trim();
      if (instruction) report = '整理要求：' + instruction + '\n\n当前正文：\n' + report;
      if (report.length > body.maxLength) throw new Error('正文与整理要求合计过长，请先填写工单标题或精简内容。');
    } else if (organizing && !instruction) {
      report = '整理当前工单的标题和正文，保留原有事实和要求。';
    }
    const input = {
      ordinary: el('ordinary').checked,
      mode, request: report,
      language: el('language').value, format: fields.format, issueType: type?.name || '',
      template: type?.template || '', templateSummary: type?.templateSummary || '',
      category: currentCategory(), ...(suggestCategory(mode) && { categoryOptions }), model: picker.value,
      reasoningEffort: el('model-effort').value,
      images: [],
    };
    const sourceFiles = sendOriginal ? sources.selected() : [];
    const shots = selectedShots();
    const { selections, evidence, conflict } = prepareEvidence(input, {
      sourceFiles, documents: sendOriginal ? documents.selected() : [], shots, references, sendOriginal,
      previous, raw, material: el('material').value.trim(), direct, bodyAsReport,
    });
    if (conflict.length && !input.ordinary) {
      view('sources');
      throw new Error(conflict.join(' ') + ' 请取消勾选旧资料或换用新版后再生成。');
    }
    const compare = !!previous.description && (mode === 'revise' || initial) &&
      (organizing || protectEdits || session.ticketEdited || (sendOriginal && (sourcesChanged || evidence.length || sources.hasChanges())) ||
        review.some(item => item.decision));
    // Preserve the working copy even if the model fails or another tab edits this draft.
    await save((session.ticketEdited && !!(previous.summary || previous.description)) ||
      !!(selected && (session.selectedVersion || (!session.record && !session.dirty))));
    task.throwIfAborted();
    const base = session.record && { rootId: session.record.rootId, stamp: session.record.stamp };
    const beforeSend = () => base && (selected ? store.checkInvestigationStart(base) : store.checkVersion(base));
    const options = { signal: task, beforeSend, onQueue(position) {
      if (!task.aborted) notify('AI 正在排队 · 第 ' + position + ' 位');
    } };
    failedImage = null;
    try {
      await recognizeEvidence(input, {
        api, options, analyzed, selections, shots, annotations, notify,
        onFailure(image) { failedImage = image; view('sources'); },
      });
    } finally {
      if (!signal.aborted) updateScope();
    }
    notify('正在整理工单草稿…');
    const { delivery, nextImages } = imageDelivery({
      sourceFiles, sourceImageFiles: initial ? [] : sourceImageFiles, references, files,
    });
    const context = { input, delivery, compare, sendOriginal, nextImages };
    if (selected) return investigation.start(task, selected, context);
    const result = await api.generate(input, { ...options, delivery });
    await beforeSend();
    await applyDraft(task, context, result);
  }

  const generateDraft = chatDraftGenerator({
    fields, defaultType, api, store, categoryOptions, suggestedCategory, requestLimit: request.maxLength,
  });

  async function applyDraft(task, { input, compare, sendOriginal, nextImages }, result, investigated) {
    task.throwIfAborted();
    picker.used(input.model);
    const { mode } = input;
    const previous = { summary: title.value, description: body.value };
    // Apply the suggestion only with the proposed title, after any user comparison.
    const categoryId = suggestCategory(mode) && suggestedCategory(result);
    const chosen = compare ? await chooseRevision(previous, result, { signal: task, warning: investigated?.warning }) : result;
    task.throwIfAborted();
    if (!chosen || (compare && chosen.summary === previous.summary && chosen.description === previous.description &&
        (chosen.summary !== result.summary || chosen.description !== result.description))) {
      notify('已保留原稿。');
      return false;
    }
    const { next, nextSources } = proposeRevision({
      input, chosen, result, previous, categoryId, instruction: el('instruction').value,
      investigated, nextImages, sendOriginal,
      current: { reviewWarning, imageNotes, review, unknowns, protectEdits, warnings,
        sourcesChanged, sourceImageFiles, reviewSources },
    });
    if (investigated) {
      el('stop-ai').hidden = true;
      const draft = { ...snapshot(true), ...next, investigationReport: investigated.report };
      await save(true, false, { id: investigated.id, draft });
      if (signal.aborted) return true;
    }
    title.value = next.summary;
    if (next.categoryId) {
      el('category').value = next.categoryId;
      updateMetadata();
    }
    body.value = next.description;
    ({ review, unknowns, protectEdits, warnings, sourcesChanged, sourceImageFiles, imageNotes, reviewWarning } = next);
    reviewSources = nextSources;
    if (sendOriginal && mode !== 'title') sources.acceptChanges();
    analyzed = new WeakMap();
    selectedFiles.clear();
    if (sendOriginal) { sources.deselect(); documents.deselect(); }
    el('mode').value = 'revise';
    el('instruction').value = next.instruction;
    el('reuse').checked = false;
    investigationReport = investigated?.report || '';
    if (!investigated) investigation?.reset();
    showFiles();
    render(false);
    view('ticket');
    if (!investigated) {
      changed(true);
      await save(true);
    }
    if (!signal.aborted) {
      notify(reviewWarning ? '已保存待人工核对的草稿。' : '已保存新版本，请核对草稿内容。');
      editor.scrollTop = el('ticket').scrollTop = 0;
      body.scrollTop = 0;
      const top = title.getBoundingClientRect().top;
      // Leave room for the sticky status and title label on either layout.
      const inset = feedback.offsetHeight + 54;
      if (top < inset || body.getBoundingClientRect().top > window.innerHeight - 90) {
        window.scrollBy({ top: top - inset });
      }
    }
    return true;
  }

  listOptions('issue-type', fields.types);
  listOptions('assignee', fields.users, '未指定');
  listOptions('category', fields.categories, '无分类');
  const picker = modelPicker({ capabilities, store, on, updateScope });
  const investigation = capabilities.ai && capabilities.source ? investigationPanel({
    store, api, signal, on, run, notify, current: () => session.record, save, apply: applyDraft, updateScope, view,
  }) : null;
  const submission = capabilities.create ? submissionPanel({
    updateChoices: gallery.updateChoices,
    project, fields, store, api, preview, signal, run, notify, on, changed, save, snapshot, requireReviewedDraft, current: () => session.record,
  }) : null;
  const chat = capabilities.ai ? conversation({
    signal, on, capabilities, project, store, api, picker, fields, namedImage, generateDraft,
    refreshDrafts: history,
    async openEditor(id, workspace, activate) {
      // A missing or concurrently modified draft must leave the user in
      // chat. Don't expose the previously hidden editor on a failed load.
      const next = await selectDraft(id, '', workspace);
      await run(async task => {
        activate();
        await displayDraft(next, '', task);
        task.throwIfAborted();
        updateScope();
        if (workspace.mode === 'preview') {
          view('ticket');
          render(fields.format !== 'plain');
        }
      });
    },
  }) : null;
  workbenchNav({ on, signal, fields, capabilities, history, updateScope });
  if (chat) on('open-chat', 'click', () => run(async task => {
    await save();
    task.throwIfAborted();
    await chat.open(session.record?.data.conversationId);
  }));
  el('format').textContent = formats[fields.format] || '纯文本';
  el('preview-view').disabled = fields.format === 'plain';
  el('ai').hidden = !capabilities.ai;
  el('manual-note').hidden = capabilities.ai;
  if (submission) el('file-hint').append(' 可在「提交附件」单独选择要提交的原图。');
  else if (!capabilities.ai || !capabilities.vision) el('file-hint').append(' 截图仅保存在本机。');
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
    if (!signal.aborted && !session.record) (title.getClientRects().length ? title : request).focus();
  });
  on('draft-list', 'click', event => {
    const item = event.target.closest('button');
    if (item) run(task => openDraft(item.value, '', task));
  });
  on('draft-picker', 'change', event => run(task => openDraft(event.target.value, '', task)));
  on('version', 'change', event => run(task => openDraft(session.record.rootId, event.target.value, task)));
  on('duplicate', 'click', () => run(async () => {
    const receipt = session.record && await store.receipt(session.record.rootId);
    if (receipt && !confirm(receipt.state === 'pending' && receipt.recovered
      ? '原稿的服务端回执已过期，搜索无结果也可能已经创建。是否已在 Backlog 人工确认未创建，并要复制为新草稿？原稿仍受保护。'
      : '原稿已有提交记录。副本可独立创建工单，请勿重复提交同一需求。仍要复制吗？')) return;
    signal.throwIfAborted();
    await save(true, true);
    chat?.direct();
    investigation?.reset(investigationReport);
    updateScope();
    if (!signal.aborted) notify('已复制为独立草稿。');
  }));
  on('remove-draft', 'click', () => run(async () => {
    if (!session.record || !confirm('删除本机的整组草稿、所有版本和相关截图？删除后无法恢复。')) return;
    await save();
    signal.throwIfAborted();
    if (investigation && !await investigation.beforeRemove(session.record.rootId)) return;
    signal.throwIfAborted();
    await store.remove(session.record.rootId, session.record.stamp);
    signal.throwIfAborted();
    chat?.direct();
    showDraft(null);
    await history();
  }));
  on('save-version', 'click', () => run(async () => {
    await save(true);
    if (!signal.aborted) notify('已保存新版本。');
  }));
  for (const button of editor.querySelectorAll('[data-view]')) on(button, 'click', () => view(button.dataset.view));
  on('source-view', 'click', () => render(false));
  on('confirm-chat-draft', 'click', () => run(async task => {
    // Acknowledging a historical version must not overwrite the active draft.
    // Subsequent explicit edits carry the acknowledgement into the saved copy.
    await save();
    task.throwIfAborted();
    if (!session.record?.data.chatReview) return;
    delete session.record.data.chatReview;
    el('chat-draft-review').hidden = true;
  }));
  on('preview-view', 'click', () => render(true));
  on('copy-title', 'click', () => copyText(title, '标题'));
  on('copy-body', 'click', () => copyText(body, '正文'));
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
  function removeFile(event) {
    const name = event.target.dataset.remove;
    if (!name) return;
    files = files.filter(file => file.name !== name);
    annotations = annotations.filter(row => row.name !== name);
    unlinkImage(name);
    selectedFiles.delete(name);
    showFiles();
    if (!el('preview').hidden) render(true);
    if (body.value.includes(name)) notify('已移除截图，请检查正文中保留的图片引用。');
    changed();
  }
  on('files', 'click', removeFile);
  on('ticket-images', 'click', event => {
    const picture = event.target.closest('[data-picture]');
    if (picture) viewPictures(pictures(), Number(picture.dataset.picture), false, signal);
    else removeFile(event);
  });
  on(editor, 'click', gallery.bindViewer);
  if (submission) on('submission-files', 'change', gallery.updateChoices);
  on('files', 'change', event => {
    const { dataset, checked } = event.target;
    if (!dataset.file) return;
    if (checked) {
      selectedFiles.add(dataset.file);
      try { checkSelection(reuseSources() ? selection() : [], selectedShots()); }
      catch (error) {
        event.target.checked = false;
        selectedFiles.delete(dataset.file);
        notify(error.message, true);
      }
    } else selectedFiles.delete(dataset.file);
    gallery.updateChoices();
    updateScope();
  });
  on('generate', 'click', () => run(generate, true));
  on('stop-ai', 'click', () => {
    el('stop-ai').hidden = true;
    notify('正在停止…');
    controller?.abort();
  });
  on(editor, 'input', event => {
    if (event.target.closest('#delivery-options, #submission-dialog, #model-search, .generation-options')) return;
    const id = event.target.id;
    if (id === 'category' && title.value.trim()) {
      const summary = categorySummary(title.value, currentCategory(), previousCategory);
      if (summary.length > title.maxLength) {
        title.value = categorySummary(title.value, '', previousCategory);
        notify('添加分类后标题将超过 255 字，请缩短标题。', true);
      } else title.value = summary;
      if (body.hidden) el('title-preview').textContent = title.value;
    }
    if (event.target.matches('.metadata select')) updateMetadata();
    if (id === 'draft-body' || id === 'draft-title') protectEdits = true;
    if (id === 'draft-title' && body.hidden) el('title-preview').textContent = title.value;
    if (id === 'draft-body') showReview();
    if (id === 'language') store.setPref(id, event.target.value);
    if (id === 'mode') el('reuse').checked = false;
    updateScope();
    if (id && !['file-input', 'mode', 'reuse'].includes(id)) {
      changed(['draft-title', 'draft-body', 'issue-type', 'category', 'assignee'].includes(id));
    }
  });
  on(window, 'beforeunload', event => {
    if (!session.dirty) return;
    save();
    event.preventDefault();
    event.returnValue = true;
  });
  signal.addEventListener('abort', () => {
    if (session.dirty) save();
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
    if (chat) {
      const restoring = latest && ((investigation && await store.investigation(latest.rootId)) ||
        (submission && (await store.receipt(latest.rootId))?.state === 'pending'));
      await chat.init(latest, restoring);
      if (!signal.aborted && document.body.classList.contains('chat-preview')) render(fields.format !== 'plain');
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!session.record) showDraft(null);
    saveError(error);
  }
  signal.throwIfAborted();
  for (const panel of panels) panel.hidden = false;
  lock(false);
  document.body.classList.add('editing');
  if (session.record && investigation) await run(task => investigation.restore(task));
  // The first mount stays hidden until the session check has completed.
  if (desk.dataset.current === 'sources') requestAnimationFrame(revealDraftSources);
  return {
    async flush() { await Promise.all([save(), chat?.flush()]); },
    suspend() { submission?.suspend(); chat?.suspend(); },
  };
}
