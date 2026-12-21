import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bodyHeadings, codeLayout } from './templates.js';

export const maxScreenshotCount = 5;
export const maxScreenshotBytes = 10 * 1024 * 1024;
export const screenshotReviewSizeError = '截图复核合计最多 10 MiB，请减少截图或替换为较小的图片。';

export function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
}

export const unreadableAttachment = error => ['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM'].includes(error.code);

export async function attachmentImages(attachments, { includeGif = true, includeUnavailable = false } = {}) {
  const images = [];
  for (const file of attachments) {
    let handle;
    try {
      handle = await open(file, 'r');
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
      const mime = imageMime(buffer.subarray(0, bytesRead));
      if (mime && (includeGif || mime !== 'image/gif')) images.push(file);
    } catch (error) {
      if (!includeUnavailable || !unreadableAttachment(error)) throw error;
      images.push(file); // Its original reference is still a candidate when repairing a legacy draft.
    } finally { await handle?.close(); }
  }
  return images;
}

// Preserve explicit names from saved revisions and reserve every original basename
// before assigning suffixes, so an existing "image-2.png" keeps its reference.
export function attachmentNames(files, preferred, sourceDescription) {
  const names = files.map((file, index) => preferred?.[index] ?? path.basename(file));
  const key = name => name.trim().normalize('NFC').toLowerCase();
  const reserved = new Set(names.map(key));
  if (reserved.size === names.length) return names;
  for (const name of imageTagNames(sourceDescription || '')) reserved.add(key(name));
  const used = new Set();
  return names.map(name => {
    let candidate = name;
    const ext = path.extname(name), stem = path.basename(name, ext);
    if (used.has(key(name))) {
      let i = 1;
      do {
        i++;
        candidate = `${stem}-${i}${ext}`;
        if (Buffer.byteLength(candidate) > 255) candidate = `attachment-${i}${ext}`;
        if (Buffer.byteLength(candidate) > 255) candidate = `attachment-${i}`;
      } while (reserved.has(key(candidate)));
    }
    used.add(key(candidate));
    reserved.add(key(candidate));
    return candidate;
  });
}

export function draftAttachmentNames(draft) {
  return attachmentNames(draft.attachments, draft.attachmentNames, draft.references?.issue?.description);
}

export async function attachmentDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function withAttachmentSnapshot(draft, use) {
  if (!draft.attachments.length) return use([], []);
  const directory = await mkdtemp(path.join(tmpdir(), 'ticket-attachments-'));
  try {
    const names = draftAttachmentNames(draft), files = [];
    for (const [i, source] of draft.attachments.entries()) {
      if (!(await stat(source)).isFile()) throw new Error(`附件不是文件：${source}`);
      const slot = path.join(directory, String(i));
      await mkdir(slot);
      const file = path.join(slot, names[i]);
      await copyFile(source, file);
      files.push(file);
    }
    const images = new Set(await attachmentImages(files));
    return await use(files, draft.attachments.filter((_, i) => images.has(files[i])));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function deliveryContent(draft, rule, knownImages) {
  const names = draftAttachmentNames(draft);
  const imageFiles = new Set(knownImages ?? await attachmentImages(draft.attachments));
  draft = await resolveLegacyImages(draft, undefined, imageFiles);
  const images = names.filter((_, index) => imageFiles.has(draft.attachments[index]));
  return { description: draftDescriptionForBacklog(draft, images, rule), names, images };
}

export async function inspectScreenshotReview(attachments) {
  const paths = [...new Set(await Promise.all(attachments.map(file => realpath(file))))];
  const sizes = new Map(await Promise.all(paths.map(async file => {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('附件不是普通文件');
    return [file, info.size];
  })));
  const files = await attachmentImages(paths, { includeGif: false });
  if (files.length > maxScreenshotCount) return { files, reason: `截图复核最多 ${maxScreenshotCount} 张，请减少草稿中的截图。` };
  if (files.reduce((sum, file) => sum + sizes.get(file), 0) > maxScreenshotBytes) return { files, reason: screenshotReviewSizeError };
  return { files };
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function rewriteImageReferences(description, changes, rule) {
  if (!changes.size) return description;
  const names = [...changes.keys()].map(escape).join('|');
  const references = new RegExp('(`+)(.*?)\\1|!\\[([^\\]\\r\\n]*)\\]\\[(' + names + ')\\]|#image\\((' + names + ')\\)', 'g');
  const lines = description.split(/\r?\n/);
  const { code } = codeLayout(lines, rule);
  return lines.map((line, index) => {
    if (code.has(index)) return line;
    return line.replace(references, (match, ticks, _literal, alt, markdownName, backlogName) => {
      if (ticks) return match;
      const name = markdownName ?? backlogName;
      const file = changes.get(name);
      if (!file) return '';
      if (path.basename(file) === name) return match;
      const tag = imageReference(file, rule);
      return rule === 'markdown' && alt !== undefined ? tag.replace('![image]', () => `![${alt}]`) : tag;
    });
  }).join(description.includes('\r\n') ? '\r\n' : '\n');
}

export function imageReference(file, rule) {
  if (!['markdown', 'backlog'].includes(rule)) throw new Error('无法确定项目正文格式，未上传附件；请检查 Backlog 项目设置后重试');
  const name = path.basename(file);
  if ((rule === 'markdown' ? /[\[\]\\\r\n]/ : /[()\r\n]/).test(name)) throw new Error(`图片文件名无法用于正文引用：${name}。请移除括号或换行等特殊字符后重试`);
  return rule === 'markdown' ? `![image][${name}]` : `#image(${name})`;
}

function mapIssueImageTags(description, replace) {
  const lines = description.split(/\r?\n/);
  const markdown = codeLayout(lines, 'markdown').code;
  const backlog = codeLayout(lines, 'backlog').code;
  return lines.map((line, index) => {
    if (markdown.has(index) || backlog.has(index)) return line;
    return line.replace(/(`+)(.*?)\1|!\[[^\]]*\]\[([^\]]+)\]|#image\(([^)]+)\)/g,
      (tag, ticks, _literal, markdownName, backlogName, offset) => ticks ? tag : replace(tag, markdownName ?? backlogName, index, offset));
  }).join(description.includes('\r\n') ? '\r\n' : '\n');
}

export function imageTagNames(description) {
  const names = new Set();
  mapIssueImageTags(description, (tag, name) => { names.add(name); return tag; });
  return names;
}

export function localImageFormat(draft, fallback = 'markdown') {
  if (draft.textFormattingRule) return draft.textFormattingRule;
  const formats = new Set();
  mapIssueImageTags(draft.description, tag => {
    formats.add(tag.startsWith('![') ? 'markdown' : 'backlog');
    return tag;
  });
  if (formats.size === 1) return [...formats][0];
  if (bodyHeadings(draft.description, 'markdown').length) return 'markdown';
  // A single asterisk and a space is also a Markdown list item.
  const wikiHeading = bodyHeadings(draft.description, 'backlog').some(({ title }) => /^\*{2,6}\s+|^\*[^*\s]/.test(title));
  return wikiHeading ? 'backlog' : fallback;
}

// A legacy reference names the original file. Preserve its location and alt text,
// and ask for a choice per occurrence when the original name identifies two images.
export async function legacyImageReferences(draft, choices = [], knownImages) {
  if (!Array.isArray(choices)) throw new Error('请逐处选择同名截图。');
  const names = draftAttachmentNames(draft);
  const originals = draft.attachmentNames ?? draft.attachments.map(file => path.basename(file));
  const bindings = [], renames = new Map();
  if (!names.some((name, i) => name !== originals[i])) return { draft, bindings, renames };
  if (!/!\[|#image\(/.test(draft.description)) return { draft: { ...draft, attachmentNames: names }, bindings, renames };
  const files = new Set(knownImages ?? await attachmentImages(draft.attachments, { includeUnavailable: true }));
  const candidates = names.map((name, index) => ({ index, name, original: originals[index] }))
    .filter(({ index }) => files.has(draft.attachments[index]));
  const lines = draft.description.split(/\r?\n/);
  const headings = bodyHeadings(draft.description, draft.textFormattingRule);
  const key = name => name.trim().normalize('NFC').toLowerCase();
  const sourceNames = imageTagNames(draft.references?.issue?.description || '');
  const description = mapIssueImageTags(draft.description, (tag, name, line, offset) => {
    let matches = candidates.filter(file => file.original === name);
    if (!matches.length && sourceNames.has(name)) return tag;
    if (!matches.length) matches = candidates.filter(file => key(file.original) === key(name));
    if (!matches.length) return tag;
    let match = matches[0];
    if (matches.length > 1) {
      const choice = choices[bindings.length];
      bindings.push({ name, line: line + 1, column: offset + 1, section: headings.findLast(h => h.line <= line)?.title, context: lines[line],
        candidates: matches.map(file => file.index) });
      match = matches.find(file => file.index === choice);
    }
    if (!match || match.name === name) return tag;
    if (matches.length === 1) renames.set(name, match.name);
    return tag.slice(0, -(name.length + 1)) + match.name + tag.at(-1);
  });
  return { draft: { ...draft, description, attachmentNames: names }, bindings, renames };
}

export async function resolveLegacyImages(draft, choices = [], knownImages) {
  const plan = await legacyImageReferences(draft, choices, knownImages);
  if (plan.bindings.length !== choices.length || plan.bindings.some((binding, i) => !binding.candidates.includes(choices[i]))) {
    throw new Error('请先在工作台逐处核对同名截图，再使用这份正文。');
  }
  return plan.draft;
}

export function linkSourceIssueImages(description, url, shouldLink = () => true) {
  return mapIssueImageTags(description, (tag, name) => shouldLink(name) ? `（截图见原票 ${url}）` : tag);
}

export function draftDescriptionForBacklog(draft, images, rule) {
  const issue = draft.references?.issue;
  let description = draft.description;
  if (issue) {
    const attachedNames = new Set(images.map(file => path.basename(file)));
    const missingNames = new Set();
    mapIssueImageTags(issue.description, (tag, name) => {
      if (path.win32.basename(name) === name && !attachedNames.has(name)) missingNames.add(name);
      return tag;
    });
    if (missingNames.size) description = linkSourceIssueImages(description, issue.url, name => missingNames.has(name));
  }
  return inlineImageDescription(description, images, rule);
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
  const names = images.map(file => escape(path.basename(file))).join('|');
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
  for (const file of images) {
    const name = path.basename(file);
    const tag = imageReference(file, rule);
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
