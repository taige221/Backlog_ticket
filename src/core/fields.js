import { cleanSummary } from './templates.js';

export const ticketLanguages = { 'zh-CN': '简体中文', ja: '日本語', en: 'English' };

export function ticketLanguage(value) {
  if (typeof value !== 'string' || !Object.hasOwn(ticketLanguages, value)) throw new Error('请选择起票语言：简体中文、日文或英文');
  return value;
}

export function httpUrl(value, label, { originOnly = false } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} 必须是有效 URL`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} 仅允许 HTTPS（本地服务可用 HTTP），不能含凭据、查询参数或片段`);
  }
  if (originOnly && !['', '/'].includes(url.pathname)) throw new Error(`${label} 只能包含站点域名`);
  return originOnly ? url.origin : url.href.replace(/\/$/, '');
}

export function projectKey(value) {
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(value)) throw new Error('请配置有效的 Backlog 项目 key');
  return value;
}

export function validCategoryName(name) {
  return typeof name === 'string' && !!name.trim() && name === name.trim() && !/[\x00-\x1f\x7f-\x9f【】]/.test(name);
}

export function categorySummary(summary, category, previousCategory) {
  summary = cleanSummary(summary);
  if (category || previousCategory) summary = summary.trimStart();
  if (category && !validCategoryName(category)) throw new Error('分类名称无效');
  const names = [category, previousCategory].filter(name => name && validCategoryName(name)).map(name => name.toLowerCase());
  let prefix;
  while ((prefix = /^【([^】]+)】\s*/.exec(summary)) && names.includes(prefix[1].toLowerCase())) {
    summary = summary.slice(prefix[0].length);
  }
  return category ? `【${category}】${summary}` : summary;
}

export function titleCategoryWarning(summary, category) {
  const opposite = { frontend: 'backend', backend: 'frontend' }[category?.toLowerCase()];
  if (!opposite) return;
  const prefix = /^\s*(?:【[^】\r\n]+】\s*)+/.exec(summary)?.[0] || '';
  for (const [, label] of prefix.matchAll(/【([^】]+)】/g)) {
    if (label.trim().toLowerCase() === opposite) return `已选分类为 ${category}，标题还标有【${label}】。请核对负责方。`;
  }
}
