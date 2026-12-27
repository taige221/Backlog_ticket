// Work only with the final attachment names. Local paths never enter the online bundle.
import { bodyHeadings, codeLayout } from './templates.js';

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function imageReference(name, rule) {
  if (!['markdown', 'backlog'].includes(rule)) throw new Error('无法确定项目正文格式，未上传附件；请检查 Backlog 项目设置后重试');
  if ((rule === 'markdown' ? /[\[\]\\\r\n]/ : /[()\r\n]/).test(name)) throw new Error(`图片文件名无法用于正文引用：${name}。请移除括号或换行等特殊字符后重试`);
  return rule === 'markdown' ? `![image][${name}]` : `#image(${name})`;
}

function restorePosition(old, index, lines, headings, code) {
  const oldSection = old.headings.findLastIndex(heading => heading.line < index);
  const title = old.headings[oldSection]?.title;
  const occurrence = old.headings.slice(0, oldSection).filter(heading => heading.title === title).length;
  const section = title ? headings.indexOf(headings.filter(heading => heading.title === title)[occurrence]) : -1;
  if (title && section < 0) return;
  const start = (headings[section]?.line ?? -1) + 1;
  const end = headings[section + 1]?.line ?? lines.length;
  const oldStart = (old.headings[oldSection]?.line ?? -1) + 1;
  const oldEnd = old.headings[oldSection + 1]?.line ?? old.lines.length;
  // An unchanged neighboring line keeps a manually placed image between paragraphs.
  for (const direction of [1, -1]) {
    let neighbor = index + direction;
    while (neighbor >= oldStart && neighbor < oldEnd && (!old.lines[neighbor].trim() || old.code.has(neighbor) || /^\s*(?:!\[|#image\()/.test(old.lines[neighbor]))) neighbor += direction;
    if (neighbor < oldStart || neighbor >= oldEnd) continue;
    const matches = [];
    for (let i = start; i < end; i++) if (!code.has(i) && lines[i] === old.lines[neighbor]) matches.push(i);
    if (matches.length === 1) return matches[0] + (direction < 0 ? 1 : 0);
  }
  return end;
}

function restoreInterruptedCalls(description, references, rule) {
  const newline = description.includes('\r\n') ? '\r\n' : '\n';
  const lines = description.split(/\r?\n/);
  const { code } = codeLayout(lines, rule);
  const restored = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    restored.push(line);
    if (code.has(i) || !/\b[A-Za-z_$][\w$]*\([ \t]*$/.test(line)) continue;
    let end = i + 1, sawReference = false;
    for (; end < lines.length && !code.has(end); end++) {
      const text = lines[end].trim();
      if (!text) continue;
      if (!references.test(text)) break;
      sawReference = true;
    }
    if (sawReference && end < lines.length && !code.has(end) && /^[ \t]*\)/.test(lines[end])) {
      restored[restored.length - 1] = line.trimEnd() + lines[end].trimStart();
      i = end;
    }
  }
  return restored.length < lines.length ? restored.join(newline) : description;
}

export function inlineImageDescription(description, images, rule, previousDescription = '') {
  if (!images.length) return description;
  const names = images.map(escape).join('|');
  const references = new RegExp(`^(?:!\\[[^\\]\\r\\n]*\\]\\[(?:${names})\\]|#image\\((?:${names})\\))$`);
  description = restoreInterruptedCalls(description, references, rule);
  if (previousDescription) previousDescription = restoreInterruptedCalls(previousDescription, references, rule);
  const newline = description.includes('\r\n') ? '\r\n' : '\n';
  const lines = description.split(/\r?\n/);
  const { code, unclosedAt } = codeLayout(lines, rule);
  const oldLines = previousDescription.split(/\r?\n/);
  const old = { lines: oldLines, headings: bodyHeadings(previousDescription, rule), code: codeLayout(oldLines, rule).code };
  const missing = [];
  let converted = false;
  for (const name of images) {
    const tag = imageReference(name, rule);
    const markdown = new RegExp(`!\\[[^\\]\\r\\n]*\\]\\[${escape(name)}\\]`);
    const backlog = new RegExp(`#image\\(${escape(name)}\\)`);
    const [reference, alternate] = rule === 'markdown' ? [markdown, backlog] : [backlog, markdown];
    // Convert references if the project's formatting rule changed since drafting.
    let found = false;
    const tags = new RegExp('(`+).*?\\1|' + reference.source + '|' + alternate.source, 'g');
    for (let i = 0; i < lines.length; i++) {
      if (code.has(i)) continue;
      lines[i] = lines[i].replace(tags, (match, ticks) => {
        if (ticks) return match;
        found = true;
        if (reference.test(match)) return match;
        converted = true;
        return tag;
      });
    }
    if (found) continue;
    let oldTag = tag;
    const oldIndex = old.lines.findIndex((line, i) => {
      if (old.code.has(i)) return false;
      const match = [...line.matchAll(tags)].find(item => !item[1]);
      if (match && reference.test(match[0])) oldTag = match[0];
      return !!match;
    });
    missing.push({ tag: oldTag, oldIndex });
  }
  if (!missing.length) return converted ? lines.join(newline) : description;
  const headings = bodyHeadings(lines.join(newline), rule);
  let section = headings.findIndex(item => /现状|現状|现象|現象|实际(?:结果|行为)|実際の動作|复现|再現|截图|スクリーンショット|actual behavio[u]?r|current behavio[u]?r|steps to reproduce|screenshots?/i.test(item.title));
  if (section < 0 && headings.length) section = 0;
  const first = lines.findIndex((line, i) => line.trim() && !code.has(i));
  const paragraphEnd = first < 0 ? -1 : lines.findIndex((line, i) => i > first && (!line.trim() || code.has(i)));
  const fallback = (section >= 0 ? headings[section + 1]?.line : paragraphEnd < 0 ? undefined : paragraphEnd) ?? lines.length;
  const insertions = new Map();
  for (const image of missing.sort((a, b) => (a.oldIndex < 0 ? Infinity : a.oldIndex) - (b.oldIndex < 0 ? Infinity : b.oldIndex))) {
    const restored = image.oldIndex < 0 ? undefined : restorePosition(old, image.oldIndex, lines, headings, code);
    let end = Math.min(restored ?? fallback, unclosedAt ?? lines.length);
    while (end < lines.length && !code.has(end) && !lines[end].trim()) end++;
    if (!insertions.has(end)) insertions.set(end, []);
    insertions.get(end).push(image.tag);
  }
  for (const [end, tags] of [...insertions].sort(([a], [b]) => b - a)) {
    let start = end;
    while (start > 0 && !code.has(start - 1) && !lines[start - 1].trim()) start--;
    lines.splice(start, end - start, ...(start ? [''] : []), tags.join(newline + newline), ...(end < lines.length ? [''] : []));
  }
  return lines.join(newline);
}
