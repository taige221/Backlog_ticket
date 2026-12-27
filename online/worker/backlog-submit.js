import { validateDraft } from '../../src/core/draft.js';
import { categorySummary, projectKey, titleCategoryWarning } from '../../src/core/fields.js';
import { imageTagNames } from '../../src/core/image-tags.js';
import { inlineImageDescription } from '../../src/core/delivery-images.js';
import { backlogSite } from '../http.js';
import { backlog, bearer, Forbidden, Unauthorized } from './access.js';
import { fields } from './metadata.js';

const positive = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === 'string' && !!value.trim() && !/[\uD800-\uDFFF]/u.test(value);
const label = value => text(value) && value.length <= 255 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
const shape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = message => { throw Object.assign(new Error(message), { status: 422 }); };
const inputKeys = ['summary', 'description', 'format', 'typeId', 'categoryId', 'assigneeId',
  'notifiedUserIds', 'startDate', 'dueDate', 'attachments'];

function verifyProject(env, project) {
  if (!backlogSite.test(env.BACKLOG_ORIGIN) || !positive(project?.backlogProjectId)) throw new Forbidden();
  return projectKey(project.key);
}

const extensions = { 'image/png': /\.png$/i, 'image/jpeg': /\.jpe?g$/i, 'image/webp': /\.webp$/i };
function safeFile({ name, type, size }) {
  return label(name) && name === name.trim() && !/["\\/\[\]()]/.test(name)
    && new TextEncoder().encode(name).length <= 255 && positive(size) && size <= 10 * 1024 * 1024
    && typeof type === 'string' && Object.hasOwn(extensions, type) && extensions[type].test(name);
}

function manifest(files) {
  if (!Array.isArray(files) || files.length > 5) invalid('最多可上传 5 张截图。');
  let total = 0;
  const names = new Set();
  return files.map(file => {
    if (!shape(file, ['name', 'size', 'type', 'digest']) || !safeFile(file)
      || typeof file.digest !== 'string' || !/^[0-9a-f]{64}$/.test(file.digest)) {
      invalid('请检查截图文件名、格式与内容。仅支持 PNG、JPEG、WebP 原图。');
    }
    const { name, size, type, digest } = file;
    total += size;
    if (total > 10 * 1024 * 1024) invalid('截图合计不能超过 10 MiB。');
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) invalid('有同名截图，请先重命名再预览。');
    names.add(key);
    return { name, size, type, digest };
  });
}

function selected(rows, ids, kind) {
  if (!ids.length) return [];
  const byId = new Map(rows.map(row => [row.id, row.name]));
  const names = new Set(), duplicates = new Set();
  const normalized = name => name.trim().normalize('NFC');
  for (const row of rows) {
    const key = normalized(row.name);
    if (names.has(key)) duplicates.add(key);
    names.add(key);
  }
  return ids.map(id => {
    const name = byId.get(id);
    if (!name || duplicates.has(normalized(name))) invalid(kind + '已失效或重名，请刷新后重新选择。');
    return name;
  });
}

// Both preview and confirmation run after a fresh membership check. Return an
// ordered JSON value containing exactly the effective fields used by the POST.
export async function prepareSubmission(env, user, project, input) {
  verifyProject(env, project);
  if (!shape(input, inputKeys)) invalid('请重新打开提交预览，检查工单字段。');
  const { format, typeId, categoryId, assigneeId, notifiedUserIds, startDate, dueDate } = input;
  if (!['markdown', 'backlog'].includes(format) || project.textFormattingRule !== format) {
    invalid('项目正文格式已变化或无法识别，请刷新后重新预览。');
  }
  if (!label(input.summary) || !text(input.description) || input.description.length > 40_000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(input.description)) {
    invalid('请填写有效的标题和正文。标题最多 255 字，正文最多 40000 字。');
  }
  if (!positive(typeId) || (categoryId !== null && !positive(categoryId)) ||
      (assigneeId !== null && !positive(assigneeId)) || !Array.isArray(notifiedUserIds) ||
      !notifiedUserIds.every(positive) || new Set(notifiedUserIds).size !== notifiedUserIds.length) {
    invalid('请检查工单类型、分类、负责人及通知对象。');
  }
  if (typeof startDate !== 'string' || typeof dueDate !== 'string') invalid('请检查日期格式。');
  try {
    validateDraft({ version: 1, summary: input.summary, description: input.description, attachments: [], unknowns: [],
      startDate: startDate || undefined, dueDate: dueDate || undefined });
  } catch { invalid('请检查起止日期，截止日不能早于开始日。'); }

  const attachments = manifest(input.attachments);
  const names = attachments.map(item => item.name);
  if (input.description.includes('![') || input.description.includes('#image(')) {
    for (const name of imageTagNames(input.description)) {
      if (!names.includes(name)) invalid('正文引用了未选中的截图。请核对文件名、选中对应原图，或改用原票链接。');
    }
  }
  const description = inlineImageDescription(input.description, names, format);
  if (description.length > 40_000) invalid('插入截图引用后正文超过 40000 字，请先精简。');
  // Backlog mentions notify users and teams even when notifiedUserId[] is empty.
  if (/<@(?:[UT]\d+|project)>/i.test(description)) {
    invalid('正文含会触发额外通知的 Backlog 提及标记。请移除标记，并在通知对象中选择成员。');
  }

  const [options, priorities] = await Promise.all([
    fields(env, user, project), backlog(env, 'priorities', bearer(user.access)),
  ]);
  if (options.unavailable?.some(key => key === 'types' || (key === 'categories' && categoryId) ||
      (key === 'users' && (assigneeId || notifiedUserIds.length)))) throw new Error('Backlog options unavailable');
  const normal = Array.isArray(priorities) && priorities.filter(row => /^(Normal|中|通常|普通)$/i.test(row?.name));
  if (normal?.length !== 1 || !positive(normal[0].id) || typeof normal[0].name !== 'string' ||
      priorities.some(item => item !== normal[0] && item?.id === normal[0].id)) {
    invalid('无法确认普通优先级，请检查项目设置或转到 Backlog 手动创建。');
  }
  const [issueType] = selected(options.types, [typeId], '工单类型');
  const category = categoryId ? selected(options.categories, [categoryId], '分类')[0] : null;
  const [assignee, ...notifiedUsers] = assigneeId
    ? selected(options.users, [assigneeId, ...notifiedUserIds], '项目成员')
    : [null, ...selected(options.users, notifiedUserIds, '项目成员')];
  const summary = categorySummary(input.summary, category);
  if (!label(summary) || (category && summary === '【' + category + '】')) invalid('请检查添加分类后的标题，须有实际内容且不超过 255 字。');
  const titleWarning = titleCategoryWarning(summary, category);
  return { summary, description, format, typeId, issueType, categoryId, category, assigneeId, assignee,
    notifiedUserIds, notifiedUsers, priorityId: normal[0].id, priority: normal[0].name, startDate, dueDate, attachments,
    ...(titleWarning && { titleWarning }) };
}

function post(env, user, path, body) {
  if (!backlogSite.test(env.BACKLOG_ORIGIN)) throw new Forbidden();
  return fetch(env.BACKLOG_ORIGIN + '/api/v2/' + path, {
    ...bearer(user.access), method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(40_000),
  });
}

// Bytes and digest were matched against the bound preview by the upload route.
export async function uploadAttachment(env, user, attachment, bytes) {
  if (!safeFile(attachment) || attachment.size !== bytes.byteLength) invalid('截图已变化，请重新预览。');
  const body = new FormData();
  body.set('file', new Blob([bytes], { type: attachment.type }), attachment.name);
  const response = await post(env, user, 'space/attachment', body);
  if (response.status === 401) throw new Unauthorized();
  if (response.status === 403) throw new Forbidden();
  const file = response.status === 200 && await response.json();
  if (!positive(file?.id) || file.name !== attachment.name || file.size !== attachment.size) {
    invalid('Backlog 未确认收到对应原图，未创建工单。请核对截图后重试。');
  }
  return file.id;
}

function validKey(key, prefix) {
  if (typeof key !== 'string' || !key.startsWith(prefix + '-')) return false;
  const number = key.slice(prefix.length + 1);
  return /^[1-9]\d*$/.test(number) && positive(Number(number));
}

export async function createIssue(env, user, project, content, attachmentIds) {
  const prefix = verifyProject(env, project);
  if (attachmentIds.length !== content.attachments.length || !attachmentIds.every(positive) ||
      new Set(attachmentIds).size !== attachmentIds.length) invalid('截图上传记录不完整，请重新预览。');
  const body = new URLSearchParams({
    projectId: String(project.backlogProjectId), issueTypeId: String(content.typeId),
    priorityId: String(content.priorityId), summary: content.summary, description: content.description,
  });
  if (content.categoryId) body.append('categoryId[]', String(content.categoryId));
  if (content.assigneeId) body.set('assigneeId', String(content.assigneeId));
  for (const id of content.notifiedUserIds) body.append('notifiedUserId[]', String(id));
  for (const key of ['startDate', 'dueDate']) if (content[key]) body.set(key, content[key]);
  for (const id of attachmentIds) body.append('attachmentId[]', String(id));

  // Never follow a redirect, re-send, or turn a malformed success into a retryable rejection.
  try {
    const response = await post(env, user, 'issues', body);
    const { status } = response;
    if (status >= 400 && status < 500 && status !== 408) return { state: 'rejected', status };
    const issue = response.ok && await response.json();
    if (issue?.projectId === project.backlogProjectId && validKey(issue.issueKey, prefix)) {
      if (status === 201 && positive(issue.id)) return { state: 'created', key: issue.issueKey };
      return { state: 'pending', key: issue.issueKey };
    }
  } catch { /* The write may already have completed. */ }
  return { state: 'pending' };
}

function issueView(issue, project) {
  if (!positive(issue?.id) || issue.projectId !== project.backlogProjectId ||
      !validKey(issue.issueKey, project.key) || !positive(issue.createdUser?.id) || !label(issue.summary) ||
      typeof issue.created !== 'string' || !Number.isFinite(Date.parse(issue.created))) {
    throw new Error('Invalid Backlog issue');
  }
  return { key: issue.issueKey, summary: issue.summary, created: issue.created };
}

export async function lookupIssue(env, user, project, input) {
  const prefix = verifyProject(env, project);
  const route = env.BACKLOG_ORIGIN + '/view/';
  const value = typeof input === 'string' ? input.trim() : '';
  const key = (value.startsWith(route) ? value.slice(route.length) : value).toUpperCase();
  if (!validKey(key, prefix)) invalid('请输入当前项目的工单编号或详情链接。');
  const issue = await backlog(env, 'issues/' + key, bearer(user.access));
  const view = issueView(issue, project);
  if (view.key !== key || typeof issue.description !== 'string' || issue.description.length > 40_000 ||
      !label(issue.createdUser.name) || typeof issue.updated !== 'string' || !Number.isFinite(Date.parse(issue.updated)) ||
      !Array.isArray(issue.attachments) || issue.attachments.some(file => !label(file?.name) || !positive(file.size))) {
    throw new Error('Invalid Backlog issue details');
  }
  return { ...view, description: issue.description, updated: issue.updated,
    creator: issue.createdUser.name, creatorId: issue.createdUser.id,
    attachments: issue.attachments.map(({ name, size }) => ({ name, size })) };
}

export async function searchIssues(env, user, project, keyword) {
  verifyProject(env, project);
  if (!label(keyword)) invalid('请输入 1 至 255 字的搜索词。');
  const query = new URLSearchParams({
    'projectId[]': String(project.backlogProjectId), 'createdUserId[]': String(user.id),
    keyword: keyword.trim(), count: '20', sort: 'created', order: 'desc',
  });
  const rows = await backlog(env, 'issues?' + query, bearer(user.access));
  if (!Array.isArray(rows) || rows.length > 20) throw new Error('Invalid Backlog issue list');
  return rows.map(issue => {
    const view = issueView(issue, project);
    if (issue.createdUser.id !== user.id) throw new Forbidden();
    return view;
  });
}
