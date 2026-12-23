import { projectKey, validCategoryName } from '../../src/core/fields.js';
import { backlogSite } from '../http.js';
import { attachmentList, readSource, validateSourceRequest } from '../../src/core/backlog-sources.js';
import { backlog, backlogResponse, bearer, Forbidden, Unauthorized } from './access.js';

const validId = id => Number.isSafeInteger(id) && id > 0;
const validName = name => typeof name === 'string' && !!name.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(name);

function verifiedId(env, project) {
  if (!backlogSite.test(env.BACKLOG_ORIGIN) || !validId(project?.backlogProjectId)) throw new Forbidden();
  return project.backlogProjectId;
}

// Each lookup is optional for manual editing, but an authorization failure invalidates the whole view.
async function options(env, user, id, path) {
  try {
    const rows = await backlog(env, 'projects/' + id + '/' + path, bearer(user.access));
    if (!Array.isArray(rows)) return null;
    const seen = new Set();
    const items = [];
    for (const row of rows) {
      if (row?.projectId !== undefined && row.projectId !== id) throw new Forbidden();
      if (!validId(row?.id) || seen.has(row.id) || !validName(row.name) ||
          (path === 'categories' && !validCategoryName(row.name))) return null;
      seen.add(row.id);
      const item = { id: row.id, name: row.name };
      if (path === 'issueTypes') {
        item.template = typeof row.templateDescription === 'string' ? row.templateDescription : '';
        if (typeof row.templateSummary === 'string' && row.templateSummary) item.templateSummary = row.templateSummary;
      }
      items.push(item);
    }
    return items;
  } catch (error) {
    if (error instanceof Unauthorized || error instanceof Forbidden) throw error;
    return null;
  }
}

export async function fields(env, user, project) {
  const id = verifiedId(env, project);
  const key = projectKey(project.key);
  const [types, categories, users] = await Promise.all([
    options(env, user, id, 'issueTypes'), options(env, user, id, 'categories'), options(env, user, id, 'users'),
  ]);
  const warnings = [];
  if (!types) warnings.push('工单类型和模板加载失败，可先手动编辑。');
  if (!categories) warnings.push('分类加载失败，请稍后刷新。');
  if (!users) warnings.push('项目成员加载失败，请稍后刷新。');
  const unavailable = Object.entries({ types, categories, users }).filter(([, rows]) => !rows).map(([key]) => key);
  const format = ['markdown', 'backlog'].includes(project.textFormattingRule) ? project.textFormattingRule : 'plain';
  return { types: types ?? [], categories: categories ?? [], users: users ?? [], format,
    ...(unavailable.length && { unavailable }), issueUrl: env.BACKLOG_ORIGIN + '/add/' + key, warnings };
}

export async function reference(env, user, project, input, request = { input }) {
  validateSourceRequest(request);
  const id = verifiedId(env, project);
  const prefix = env.BACKLOG_ORIGIN + '/view/';
  // Check the literal route before URL normalization. Never fetch a URL supplied by the browser.
  const value = typeof input === 'string' ? input.trim() : '';
  const raw = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  const match = /^([a-zA-Z][a-zA-Z0-9_]*)-([1-9][0-9]*)$/.exec(raw);
  if (!match || match[1].toUpperCase() !== projectKey(project.key) || !validId(Number(match[2]))) {
    throw Object.assign(new Error('Invalid issue reference'), { status: 400 });
  }
  const key = raw.toUpperCase();
  const issue = await backlog(env, 'issues/' + key, bearer(user.access));
  if (issue?.projectId !== id || issue.issueKey !== key) throw new Forbidden();
  if (request.kind && request.kind !== 'issue') {
    return readSource(issue, request, path => backlog(env, path, bearer(user.access)),
      path => backlogResponse(env, path, bearer(user.access)));
  }
  if (!validName(issue.summary) || typeof issue.description !== 'string') throw new Error('Invalid issue');
  if (issue.description.length > 40_000) throw Object.assign(new Error('Issue too large'), { status: 413 });
  // Older tabs forward the complete issue object to the strict generation endpoint.
  const attachments = request.kind === 'issue' ? attachmentList(issue) : [];
  return { key, summary: issue.summary, description: issue.description, url: prefix + key,
    ...(attachments.length && { attachments }) };
}
