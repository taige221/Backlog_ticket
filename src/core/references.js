export const maxRelatedIssues = 5;
export const maxComments = 20;
export const maxRelatedLength = 8192;

const maxImage = 10 * 1024 * 1024;
const maxText = 128 * 1024;
export const localText = name => /\.(?:md|txt)$/i.test(name);

export function availableAttachmentName(name, attachments) {
  const key = value => value.trim().normalize('NFC').toLowerCase();
  const used = new Set(attachments.map(file => key(file.name)));
  if (!used.has(key(name))) return name;

  const filename = name.trim();
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot) : '';
  const stem = filename.slice(0, filename.length - extension.length);
  const encoder = new TextEncoder();
  for (let number = 2; ; number++) {
    const suffix = `-${number}${extension}`;
    let candidate = stem + suffix;
    if (encoder.encode(candidate).length > 255) candidate = `attachment${suffix}`;
    if (encoder.encode(candidate).length > 255) candidate = `attachment-${number}`;
    if (!used.has(key(candidate))) return candidate;
  }
}

export function documentType(name) {
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  if (/\.xlsx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (/\.xls$/i.test(name)) return 'application/vnd.ms-excel';
}

export function documentSignature(name, bytes) {
  const signature = /\.pdf$/i.test(name) ? [37, 80, 68, 70, 45] :
    /\.xlsx$/i.test(name) ? [80, 75, 3, 4] : [208, 207, 17, 224, 161, 177, 26, 225];
  return !!documentType(name) && signature.every((byte, i) => bytes[i] === byte);
}

export function attachmentKind(file) {
  if (file.size > 0 && file.size <= maxImage && documentType(file.name)) return 'document';
  if (file.size > 0 && file.size <= maxImage && /\.(?:png|jpe?g|webp)$/i.test(file.name)) return 'image';
  if (file.size > 0 && file.size <= maxText && /\.(?:txt|md|csv|tsv|json|xml|log|ya?ml)$/i.test(file.name)) return 'text';
}

// An explicit upload outranks a reference by filename. Never guess between multiple parents.
export function attachmentParent(rows, id) {
  const matches = rows.filter(row => row.attachmentIds.includes(id));
  const declared = matches.filter(row => !row.inferred);
  const parents = declared.length ? declared : matches;
  return parents.length === 1 ? parents[0] : undefined;
}

// Older drafts and single-issue clients use a single object.
export function issueList(value) {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

export function sourceIssues(references) {
  return issueList(references?.issues ?? references?.issue);
}

export function referenceFields(issues) {
  if (!issues.length) return {};
  return issues.length === 1 ? { issue: issues[0] } : { issues };
}

const issueKey = /^([a-zA-Z][a-zA-Z0-9_]*)-([1-9][0-9]*)$/;
const invalid = '请输入有效的关联工单编号或详情链接，例如 PROJ-123。';

// Validate every link before deduplication. Never follow a URL taken from pasted text.
export function parseIssueTargets(input, { origin, project }) {
  if (typeof input !== 'string' || !input.trim()) throw new Error(invalid);
  if (input.length > maxRelatedLength) throw new Error('关联工单输入过长，请仅保留编号或链接。');
  const prefix = origin + '/view/';
  const keys = new Map();
  let commentCount = 0;
  for (const line of input.split(/[\r\n]+/)) {
    const tokens = line.trim().replace(/^[-*+]\s+/, '')
      .replace(/\[([a-zA-Z][\w]*-\d+(?:#comment-\d+)?)\s*[|｜][^\]]*\]\(([^)]+)\)/g, '[$1]($2)')
      .split(/[\s,，、;；]+/).filter(Boolean);
    for (const [i, token] of tokens.entries()) {
      const markdown = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const target = markdown ? markdown[2] : token;
      let key = target;
      if (markdown || /^https?:\/\//i.test(target)) {
        if (!target.startsWith(prefix)) throw new Error('请使用已配置的 Backlog 站点的工单详情链接。');
        key = target.slice(prefix.length);
        if (!project && !key.includes('#')) key = key.replace(/\/$/, ''); // The local client accepts trailing slashes.
      }
      const anchor = /#comment-([1-9]\d*)$/.exec(key);
      if (anchor) {
        if (!Number.isSafeInteger(Number(anchor[1]))) throw new Error(invalid);
        key = key.slice(0, anchor.index);
      }
      const match = issueKey.exec(key);
      if (!match || key.length > 128 || !Number.isSafeInteger(Number(match[2]))) throw new Error(invalid);
      key = key.toUpperCase();
      const label = markdown?.[1].toUpperCase();
      if (markdown && label !== key && label !== key + (anchor?.[0].toUpperCase() || '')) {
        throw new Error('Markdown 显示的工单编号与链接不一致，请核对。');
      }
      if (project && match[1].toUpperCase() !== project) throw new Error('仅支持当前项目 ' + project + ' 的关联工单。');
      if (!keys.has(key)) keys.set(key, { key, commentIds: [] });
      const ids = keys.get(key).commentIds;
      if (anchor && !ids.includes(Number(anchor[1]))) {
        ids.push(Number(anchor[1]));
        if (++commentCount > maxComments) throw new Error('最多选择 ' + maxComments + ' 条评论。');
      }
      if (keys.size > maxRelatedIssues) throw new Error('最多关联 ' + maxRelatedIssues + ' 张工单。');
      // A copied Backlog Markdown link can be followed by a free-form title on this line.
      const next = tokens[i + 1];
      if (markdown && next && !issueKey.test(next.replace(/#comment-[1-9]\d*$/, '')) && !/^(?:https?:\/\/|\[[^\]]+\]\()/i.test(next)) break;
    }
  }
  if (!keys.size) throw new Error(invalid);
  return [...keys.values()];
}

export function parseIssueKeys(input, scope) {
  return parseIssueTargets(input, scope).map(item => item.key);
}

export function targetLines(targets) {
  return targets.flatMap(({ key, commentIds }) => commentIds.length
    ? commentIds.map(id => key + '#comment-' + id) : [key]).join('\n');
}

// Only suggest literal links from the configured space. Reading is always a separate user action.
export function suggestedLinks(description, scope) {
  const result = new Set();
  for (const [url] of description.matchAll(/https?:\/\/[^\s<>"'()[\]，。；、（）「」]+/g)) {
    try {
      if (!url.startsWith(scope.origin + '/view/')) continue;
      const [{ key, commentIds }] = parseIssueTargets(url, scope);
      result.add(targetLines([{ key, commentIds }]));
      if (result.size === 20) break;
    } catch { /* Ignore unrelated and malformed links. */ }
  }
  return [...result];
}
