import { sourceIssues } from './references.js';
import { codeLayout } from './templates.js';

function escaped(line, offset) {
  let start = offset;
  while (start > 0 && line[start - 1] === '\\') start--;
  return (offset - start) % 2 === 1;
}

export function mapIssueImageTags(description, replace) {
  const lines = description.split(/\r?\n/);
  const markdown = codeLayout(lines, 'markdown').code;
  const backlog = codeLayout(lines, 'backlog').code;
  return lines.map((line, index) => {
    if (markdown.has(index) || backlog.has(index)) return line;
    return line.replace(/(`+)(.*?)\1|!\[[^\]]*\]\[([^\]]+)\]|#image\(([^)]+)\)/g,
      (tag, ticks, _literal, markdownName, backlogName, offset) =>
        ticks || escaped(line, offset)
          ? tag : replace(tag, markdownName ?? backlogName, index, offset));
  }).join(description.includes('\r\n') ? '\r\n' : '\n');
}

export function imageTagNames(description) {
  const names = new Set();
  mapIssueImageTags(description, (tag, name) => { names.add(name); return tag; });
  return names;
}

// File-only comments need not contain any inline tag. Keep their verified anchors alongside
// the original text references and preserve all distinct sources for ambiguous filenames.
export function sourceImageLinks(references) {
  const links = new Map();
  function add(name, url) {
    if (/[\\/]/.test(name)) return;
    if (!links.has(name)) links.set(name, new Set());
    links.get(name).add(url);
  }
  for (const issue of sourceIssues(references)) {
    for (const name of imageTagNames(issue.description)) add(name, issue.url);
    for (const row of issue.comments || []) {
      for (const name of imageTagNames(row.content)) add(name, issue.url + '#comment-' + row.id);
    }
    for (const file of references.sourceFiles || []) {
      if (file.key === issue.key && file.image) add(file.name, issue.url + (file.commentId ? '#comment-' + file.commentId : ''));
    }
  }
  return links;
}

export function linkReferenceImages(description, references, localNames = []) {
  if (!references || (!description.includes('![') && !description.includes('#image('))) return description;
  const links = sourceImageLinks(references);
  for (const name of localNames) links.delete(name);
  if (!links.size) return description;
  return mapIssueImageTags(description, (tag, name) =>
    links.has(name) ? '（截图见原票 ' + [...links.get(name)].join('、') + '）' : tag);
}
