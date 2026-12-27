import { reviewRows } from './evidence.js';
import { ticketLanguages, ticketLanguage, httpUrl, projectKey, validCategoryName, categorySummary } from './fields.js';
import { maxComments, maxRelatedIssues, sourceIssues } from './references.js';
import { codeLayout, bodyHeadings } from './templates.js';

export function defaultSchedule(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const due = new Date(start);
  due.setDate(due.getDate() + ((5 - due.getDay() + 7) % 7 || 7));
  const date = value => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  return { startDate: date(start), dueDate: date(due) };
}

export function withDefaultSchedule(draft, now) {
  const defaults = defaultSchedule(now);
  return { ...draft, startDate: draft.startDate ?? defaults.startDate, dueDate: draft.dueDate ?? defaults.dueDate };
}

export function validateDraft(value) {
  if (!value || value.version !== 1) throw new Error('不支持的草稿格式');
  for (const field of ['summary', 'description']) {
    if (typeof value[field] !== 'string' || !value[field].trim()) throw new Error(`草稿缺少 ${field}`);
  }
  if (value.summary.length > 255) throw new Error('标题不能超过255字符');
  if (value.category != null && !validCategoryName(value.category)) throw new Error('category 必须为有效分类名称');
  if (value.language != null) ticketLanguage(value.language);
  if (value.templateHeadings != null && (!Array.isArray(value.templateHeadings) || value.templateHeadings.some(title => typeof title !== 'string' || !title.trim()))) throw new Error('templateHeadings 必须为章节标题数组');
  for (const field of ['issueType', 'assignee']) {
    if (value[field] != null && (typeof value[field] !== 'string' || !value[field].trim())) throw new Error(`${field} 必须为非空名称`);
  }
  if (value.notifiedUsers != null && (!Array.isArray(value.notifiedUsers) || value.notifiedUsers.some(name => typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f-\x9f]/.test(name)))) throw new Error('notifiedUsers 必须为通知对象姓名数组');
  for (const field of ['startDate', 'dueDate']) {
    if (value[field] != null && (!/^\d{4}-\d{2}-\d{2}$/.test(value[field]) || !Number.isFinite(Date.parse(value[field])) || new Date(value[field]).toISOString().slice(0, 10) !== value[field])) throw new Error(`${field} 必须为有效的 YYYY-MM-DD 日期`);
  }
  if (value.startDate && value.dueDate && value.startDate > value.dueDate) throw new Error('截止日不能早于开始日');
  if (!Array.isArray(value.attachments) || value.attachments.some(file => typeof file !== 'string')) throw new Error('attachments 必须是路径数组');
  if (value.attachmentNames != null && (!Array.isArray(value.attachmentNames) || value.attachmentNames.length !== value.attachments.length
    || value.attachmentNames.some(name => typeof name !== 'string' || !name.trim() || ['.', '..'].includes(name) || /[\\/\x00-\x1f\x7f]/.test(name)))) throw new Error('附件显示名称无效');
  if (!Array.isArray(value.unknowns) || value.unknowns.some(item => typeof item !== 'string')) throw new Error('unknowns 必须是文本数组');
  if (value.source != null && (typeof value.source.revision !== 'string' || !Array.isArray(value.source.evidence))) throw new Error('source 必须包含 revision 和 evidence 数组');
  if (value.references != null) {
    if (typeof value.references !== 'object' || Array.isArray(value.references)) throw new Error('起票资料格式无效');
    const { issue, issues, material, sourceFiles } = value.references;
    const items = sourceIssues(value.references);
    if (Array.isArray(issue) || (issues != null && (!Array.isArray(issues) || !issues.length || issue != null)) ||
        items.length > maxRelatedIssues || items.some(item => !item || typeof item.key !== 'string' ||
          typeof item.url !== 'string' || typeof item.summary !== 'string' || typeof item.description !== 'string') ||
        new Set(items.map(item => item.key.toUpperCase())).size !== items.length) {
      throw new Error('关联工单资料格式无效');
    }
    if (items.some(item => item?.comments != null && (!Array.isArray(item.comments) ||
        item.comments.some(row => !Number.isSafeInteger(row?.id) || row.id <= 0 || typeof row.content !== 'string'))) ||
        items.reduce((total, item) => total + (item.comments?.length || 0), 0) > maxComments) {
      throw new Error('关联工单评论格式无效');
    }
    if (sourceFiles != null && (!Array.isArray(sourceFiles) || sourceFiles.length > 15 ||
        sourceFiles.filter(file => file?.image).length > 10 || sourceFiles.filter(file => !file?.image).length > 5 ||
        sourceFiles.some(file => !items.some(item => item.key === file?.key) ||
          !Number.isSafeInteger(file.id) || file.id <= 0 || typeof file.image !== 'boolean' ||
          typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(file.name) ||
          (file.commentId !== undefined && (!Number.isSafeInteger(file.commentId) || file.commentId <= 0))))) {
      throw new Error('原票附件资料格式无效');
    }
    if (material != null && typeof material !== 'string') throw new Error('补充资料必须为文本');
  }
  if (value.target) {
    value.target = { origin: httpUrl(value.target.origin, '草稿 Backlog 地址', { originOnly: true }), project: projectKey(value.target.project) };
  }
  return value;
}

const stepMarker = (format, number) => format === 'backlog' ? '+ ' : number + '. ';

// Some models return the old string response. Limit repairs to flat lists
// immediately after an explicit reproduction label in a new ticket.
function numberReproductionLists(text, format) {
  const lines = text.split(/\r?\n/);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const { code } = codeLayout(lines, format);
  const heading = /^(?:(?:#{1,6}|\*{1,6})\s*)?(?:复现步骤|重现步骤|再現手順|再現ステップ|steps to reproduce|reproduction steps)[:：]?\s*$/i;
  for (let i = 0; i < lines.length; i++) {
    if (code.has(i) || !heading.test(lines[i])) continue;
    const items = [];
    for (let j = i + 1; j < lines.length && !code.has(j); j++) {
      const line = lines[j];
      if (!line.trim() || /^(?:!\[[^\]]*\]\[[^\]]+\]|#image\([^)]+\))$/.test(line)) continue;
      const item = /^(?:[-+*]|\d+[.)])[ \t]+(\S.*)$/.exec(line);
      if (!item || (format === 'backlog' && line.startsWith('*'))) {
        if (/^\s/.test(line)) items.length = 0;
        break;
      }
      if (/^\[[ xX]\](?:\s|$)/.test(item[1])) { items.length = 0; break; }
      items.push({ line: j, action: item[1] });
    }
    if (items.length < 2) continue;
    const numbered = [];
    for (const [index, { line, action }] of items.entries()) {
      if (index) {
        const gap = lines.slice(items[index - 1].line + 1, line);
        const pictures = gap.filter(value => value.trim());
        if (format === 'backlog') {
          if (pictures.length) numbered[numbered.length - 1] += ' ' + pictures.join(' ');
        } else if (pictures.length) numbered.push('', ...pictures, '');
        else numbered.push(...gap);
      }
      numbered.push(stepMarker(format, index + 1) + action);
    }
    // Keep input line indices stable for codeLayout and subsequent sections.
    lines[items[0].line] = numbered.join(newline);
    lines.fill(null, items[0].line + 1, items.at(-1).line + 1);
    i = items.at(-1).line;
  }
  return lines.filter(line => line !== null).join(newline);
}

function draftBody(parts, format, preserveProse) {
  if (typeof parts === 'string') return preserveProse ? parts : numberReproductionLists(parts, format);
  if (!Array.isArray(parts) || !parts.length) throw new Error();
  if (parts.every(part => typeof part === 'string')) return draftBody(parts.join('\n\n'), format, preserveProse);
  const output = [];
  let number = 0, lastList = -1;
  for (const part of parts) {
    if (typeof part === 'string') {
      if (bodyHeadings(part, format).length) number = 0;
      if (part.trim()) output.push(part);
      continue;
    }
    const steps = part?.orderedSteps;
    if (!Array.isArray(steps) || !steps.length || !steps.every(step => typeof step === 'string' && step.trim() && !/[\r\n]/.test(step))) throw new Error();
    if (part.restart === true) number = 0;
    const continuing = number > 0;
    const list = steps.map(step => {
      const action = step.trim().replace(/^(?:\d+[.)]|[-+*])\s+/, '');
      if (!action) throw new Error();
      return stepMarker(format, ++number) + action;
    }).join('\n');
    // Backlog has no start number. Attach intervening observations and
    // screenshots to the preceding action, leaving standalone blocks intact.
    if (format === 'backlog' && continuing && output.slice(lastList + 1).every(line => !/[\r\n]|^(?:[|>{]|[-+]+\s)/.test(line))) {
      const evidence = output.splice(lastList + 1);
      output[lastList] += evidence.map(line => ' ' + line).join('') + '\n' + list;
    } else {
      lastList = output.push(list) - 1;
    }
  }
  return output.join('\n\n');
}

export function parseModelDraft(text, format, { preserveProse = false, categoryOptions } = {}) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(cleaned);
    if (typeof value.summary !== 'string' || !Array.isArray(value.unknowns) || value.unknowns.some(item => typeof item !== 'string')) throw new Error();
    const review = reviewRows(value.review);
    return { summary: value.summary, description: draftBody(value.description, format, preserveProse),
      unknowns: value.unknowns, ...(review.length && { review }),
      ...(categoryOptions?.includes(value.category) && { category: value.category }) };
  } catch { throw new Error('模型未返回有效草稿 JSON（summary、description、unknowns），未保存草稿'); }
}

const legacyBodyNotes = new Set([
  '本次模型未读取源码，以上技术分析未经源码核实。',
  'モデルはソースコードを確認していないため、上記の技術的な分析はソースコードに基づく検証を行っていません。',
  'The model did not inspect the source code. The technical analysis above has not been verified against it.',
]);
const legacyUnknowns = new Set([
  '本次模型未读取源码，技术原因待研发确认',
  'モデルはソースコードを確認していません。技術的な原因は開発者による確認が必要です。',
  'The model did not inspect the source code. The technical cause needs developer confirmation.',
]);
const processNoteError = '正文或待确认事项仍含生成过程或笼统验证声明，请仅保留具体待确认事项；原草稿未覆盖';
const processClauses = [
  /^(?:(?:以上|上述)(?:分析|结论)?|本次(?:分析|调查|结论)|本(?:分析|结论)|本文)(?:为|是|仅基于|基于|仅根据|根据)(?:代码阅读|源码阅读|静态分析)(?:所得|结果)?$/,
  /^(?:仅|只)(?:做|进行|基于)(?:了)?(?:静态分析|源码阅读|代码阅读)$/,
  /^(?:尚未|未)(?:进行|完成)?(?:运行复现|运行验证|运行测试)$/,
  /^截图(?:仅|只)(?:为|作为|能作为)静态依据$/,
  /^the above is based on (?:code review|code reading|static analysis)(?: and has not been reproduced at runtime)?$/i,
  /^上記は(?:ソースコードの読解|静的解析)に基づく(?:ものです|もので)?$/,
  /^実行時の再現確認は行っていません$/,
];

function isProcessNote(line) {
  const prose = line.replace(/^\s*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:说明[：:]\s*)?/, '').trim();
  if (legacyBodyNotes.has(prose) || legacyUnknowns.has(prose)) return true;
  const clauses = prose.replace(/[.。]+$/, '').split(/[，,；;。、]/).map(clause => clause.trim());
  return clauses.every(clause => processClauses.some(pattern => pattern.test(clause)));
}

export function withoutLegacyNotes(draft, format) {
  const lines = draft.description.split('\n');
  const { code } = codeLayout(lines, format);
  // The old app appended these exact messages as standalone quotes.
  const kept = lines.filter((line, i) => code.has(i) || !line.startsWith('> ') || !legacyBodyNotes.has(line.slice(2).trimEnd()) || lines[i - 1]?.trim() || lines[i + 1]?.trim());
  return {
    ...draft,
    description: kept.length === lines.length ? draft.description : kept.join('\n').replace(/(?:\r?\n[ \t]*)+$/, ''),
    unknowns: draft.unknowns.filter(item => !legacyUnknowns.has(item.trim())),
  };
}

export function assertDraftWording(description, format, { preserveNarration = false, unknowns = [] } = {}) {
  const lines = description.split(/\r?\n/);
  const { code } = codeLayout(lines, format);
  if (unknowns.some(isProcessNote)) throw new Error(processNoteError);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (code.has(i) || /^\s*>/.test(line)) continue;
    if (format === 'backlog') {
      if (/^\*{1,6}\s*\S/.test(line)) continue;
    } else if (/^ {0,3}#{1,6}[ \t]/.test(line) || /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i + 1] || '')) continue;
    if (isProcessNote(line)) throw new Error(processNoteError);
    if (!preserveNarration && /^\s*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:报告(?:称|提到|指出|认为)|报告显示[，,:：]|据(?:用户反馈|报告|问题描述)|根据(?:用户(?:的)?(?:反馈|报告|描述)|(?:问题)?描述)|用户(?:反馈称|表示|称)|用户报告(?:称)?[：:,，]|the user reports\b|the report (?:states|mentions|says)\b|reportedly\b|according to (?:the )?(?:user|report|description)\b|ユーザーの報告によると|ユーザー報告[：:]|報告によれば)/i.test(line)) {
      throw new Error('正文仍含转述开头，请重新生成并直接描述现象；原草稿未覆盖');
    }
  }
}

export function formatDraft(draft) {
  draft = withDefaultSchedule(draft);
  draft = { ...draft, summary: categorySummary(draft.summary, draft.category) };
  return [`# ${draft.summary}`, '', draft.description, '', '---',
    `目标：${draft.target ? `${draft.target.origin} / ${draft.target.project}` : '未指定'}`,
    `类型：${draft.issueType || '使用官网当前值'}；负责人：${draft.assignee || '未指定'}`,
    `分类：${draft.category || '未指定'}`,
    `起票语言：${ticketLanguages[draft.language] || '未记录'}`,
    `开始日：${draft.startDate || '未指定'}；截止日：${draft.dueDate || '未指定'}`,
    `通知：${draft.notifiedUsers?.join('、') || '不通知其他人'}`,
    `附件：${draft.attachments.length} 个`,
    `代码：${draft.source ? `${draft.source.revision}（工作区改动：${draft.source.dirty ?? '未知'}），读取 ${draft.source.evidence.length} 段` : '未调查'}`,
    ...draft.unknowns.map(item => `待确认：${item}`), '', '仅草稿，尚未创建工单。'].join('\n');
}
