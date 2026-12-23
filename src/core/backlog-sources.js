import { imageTagNames } from './image-tags.js';
import { attachmentKind, documentSignature, documentType } from './references.js';

export { attachmentKind };

// Read only fixed routes under a previously verified issue. Keep upstream user data out of snapshots.
const positive = id => Number.isSafeInteger(id) && id > 0;
const pageSize = 20;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export function attachmentList(issue) {
  const files = (Array.isArray(issue.attachments) ? issue.attachments : []).filter(file =>
    positive(file?.id) && typeof file.name === 'string' && file.name.trim() && file.name.length <= 255 &&
    !/[\\/\x00-\x1f\x7f]/.test(file.name) && Number.isSafeInteger(file.size) && file.size >= 0);
  return files.map(({ id, name, size }) => ({ id, name, size }));
}

function comment(row, issue, files) {
  if (!positive(issue.id) || !positive(issue.projectId) || row?.issueId !== issue.id ||
      row.projectId !== issue.projectId || !positive(row.id) ||
      (row.content != null && typeof row.content !== 'string')) fail('评论与关联工单不一致。');
  const content = row.content?.trim() || '';
  const changes = Array.isArray(row.changeLog) ? row.changeLog : [];
  const declared = new Set(changes.filter(c => c?.field === 'attachment')
    .map(c => c.attachmentInfo?.id).filter(positive));
  const attachmentIds = [];
  const missingAttachmentIds = [];
  if (declared.size) {
    // Never substitute a newer upload with the same name for a missing attachment.
    const available = new Set(files.map(file => file.id));
    for (const id of declared) (available.has(id) ? attachmentIds : missingAttachmentIds).push(id);
  } else {
    // Preserve indentation when identifying code examples at the start of a comment.
    const names = imageTagNames(row.content || '');
    const unique = new Map();
    for (const file of files) unique.set(file.name, unique.has(file.name) ? null : file.id);
    for (const name of names) if (unique.get(name)) attachmentIds.push(unique.get(name));
  }
  return { id: row.id, content, attachmentIds,
    ...(!declared.size && attachmentIds.length && { inferred: true }),
    ...(missingAttachmentIds.length && { missingAttachmentIds }),
    ...(typeof row.created === 'string' && { created: row.created }),
    ...(typeof row.updated === 'string' && { updated: row.updated }) };
}

const hasEvidence = item => item.content || item.attachmentIds.length || item.missingAttachmentIds?.length;

async function readBytes(response, file) {
  const tooLarge = () => fail('附件大小与原票不一致，请重新读取。', 413);
  if (Number(response.headers.get('content-length')) > file.size) {
    await response.body?.cancel().catch(() => {});
    tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) fail('附件读取失败。');
  const bytes = new Uint8Array(file.size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) tooLarge();
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== file.size) tooLarge();
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function contentType(bytes, file) {
  if (attachmentKind(file) === 'document') {
    if (!documentSignature(file.name, bytes)) fail('文档内容与扩展名不符，请核对原附件。');
    return documentType(file.name);
  }
  if (attachmentKind(file) === 'text') {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail('仅支持 UTF-8 文本附件。'); }
    if (text.includes('\0')) fail('请使用纯文本附件。');
    return 'text/plain';
  }
  const starts = (...signature) => signature.every((byte, i) => bytes[i] === byte);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
  if (starts(255, 216, 255)) return 'image/jpeg';
  if (starts(82, 73, 70, 70) && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) return 'image/webp';
  fail('仅支持 PNG、JPEG、WebP 图片。');
}

export function validateSourceRequest(body) {
  const { input, kind, id } = body;
  if (typeof input !== 'string' || Object.keys(body).some(key => !['input', 'kind', 'id'].includes(key)) ||
      !((kind === undefined || kind === 'issue') && id === undefined || kind === 'comments' && (id === undefined || positive(id)) ||
        ['comment', 'attachment'].includes(kind) && positive(id))) fail('关联资料参数无效。');
}

export async function readSource(issue, request, getJson, getBinary) {
  validateSourceRequest(request);
  const { kind, id } = request;
  const files = attachmentList(issue);
  const path = 'issues/' + issue.issueKey + '/';
  if (kind === 'attachment') {
    const file = files.find(entry => entry.id === id);
    if (!file || !attachmentKind(file)) fail('附件不存在、过大或格式不支持。');
    const bytes = await readBytes(await getBinary(path + 'attachments/' + id), file);
    return { bytes, type: contentType(bytes, file), name: file.name };
  }
  if (kind === 'comment') {
    const row = await getJson(path + 'comments/' + id);
    const item = comment(row, issue, files);
    if (item.id !== id || !hasEvidence(item)) fail('指定评论不存在或没有可用内容。');
    return item;
  }
  if (kind !== 'comments') fail('请选择评论或附件。');
  const rows = await getJson(path + 'comments?order=desc&count=' + pageSize + (id ? '&maxId=' + id : ''));
  if (!Array.isArray(rows) || rows.length > pageSize) fail('评论列表无效。');
  const items = rows.map(row => comment(row, issue, files));
  const last = items.at(-1)?.id;
  if (items.some((item, index) => item.id >= (index ? items[index - 1].id : id ?? Infinity))) fail('评论顺序无效。');
  return { attachments: files, comments: items.filter(hasEvidence),
    ...(items.length === pageSize && last > 1 && { before: last }) };
}
