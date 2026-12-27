import { checkVisuals } from './limits.js';
import { attachmentKind, availableAttachmentName, documentSignature, localText } from './references.js';
import { spreadsheet } from './spreadsheet.js';

const maxBytes = 10 * 1024 * 1024;
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (text, onclick) => Object.assign(node('button', text), { type: 'button', className: 'subtle', onclick });

function canvasFor(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return ctx;
}

async function picture(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    const ctx = canvasFor(bitmap.width * scale, bitmap.height * scale);
    ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
    return ctx.canvas.toDataURL('image/jpeg', 0.9);
  } finally { bitmap.close(); }
}

async function pdfPages(data) {
  const path = '/reader/pdf.mjs';
  const pdfjs = await import(path);
  pdfjs.GlobalWorkerOptions.workerSrc = '/reader/pdf.worker.mjs';
  const loading = pdfjs.getDocument({ data, useWasm: false, useWorkerFetch: false,
    cMapUrl: new URL('/reader/cmaps/', location.href).href, cMapPacked: true,
    isEvalSupported: false, maxImageSize: 32_000_000, enableXfa: false });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 1000) throw new RangeError();
    return {
      items: Array.from({ length: pdf.numPages }, (_, index) => ({ label: '第 ' + (index + 1) + ' 页' })),
      close: () => loading.destroy().catch(() => {}),
      async page(index) {
        const page = await pdf.getPage(index + 1);
        try {
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: 1920 / Math.max(base.width, base.height) });
          const ctx = canvasFor(viewport.width, viewport.height);
          await page.render({ canvasContext: ctx, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
          const content = await page.getTextContent();
          const text = content.items.map(item => (item.str || '') + (item.hasEOL ? '\n' : ' ')).join('').trim();
          return { text, dataUrl: ctx.canvas.toDataURL('image/jpeg', 0.9) };
        } finally { page.cleanup(); }
      },
    };
  } catch (error) {
    await loading.destroy().catch(() => {});
    if (error.name === 'PasswordException') throw new Error('PDF 已加密，请先解密再读取。');
    if (error instanceof RangeError) throw new Error('PDF 页数过多，请拆分后再试。');
    throw new Error('无法打开 PDF，请检查文档是否完整。');
  }
}

// Each checkbox grants access to exactly the text or rendered picture shown beside it.
export async function documentPreview(file, blob, { run, changed, vision, allowText = true }, signal) {
  if (attachmentKind(file) !== 'document' || blob.size !== file.size) throw new Error('请选择 10 MiB 以内的 PDF、XLSX 或 XLS 文件。');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!documentSignature(file.name, bytes)) throw new Error('文件内容与扩展名不符，请检查文档。');
  const pdf = /\.pdf$/i.test(file.name);
  const book = pdf ? await pdfPages(bytes) : await spreadsheet(bytes, /\.xlsx$/i.test(file.name));
  const root = node('div'), picker = node('select'), body = node('div'), count = node('small');
  root.className = 'doc-preview';
  picker.setAttribute('aria-label', file.name + (pdf ? ' 选择页码' : ' 选择表格或图像'));
  const chosen = new Map();
  const choices = book.items.map(({ label }, index) => new Option(label, String(index)));
  picker.append(...choices);
  const selected = () => [...chosen.values()].sort((a, b) => a.index - b.index);
  function refresh() {
    count.textContent = '已勾选 ' + chosen.size + ' 项';
    for (const [i, option] of choices.entries()) {
      const active = chosen.has(i + 'text') || chosen.has(i + 'image');
      option.textContent = (active ? '✓ ' : '') + book.items[i].label;
    }
  }
  function check(index, label, part) {
    const id = index + (part.text ? 'text' : 'image');
    const box = Object.assign(node('input'), { type: 'checkbox', checked: chosen.has(id) });
    box.dataset.part = id;
    box.onchange = () => {
      if (box.checked) chosen.set(id, { index, label: book.items[index].label, ...part });
      else chosen.delete(id);
      try { changed(); }
      catch (error) {
        chosen.delete(id);
        box.checked = false;
        run(() => { throw error; });
      }
      refresh();
    };
    const control = node('label', label);
    control.prepend(box);
    body.append(control);
  }
  async function show(index) {
    picker.selectedIndex = index;
    body.replaceChildren(node('small', '正在读取…'));
    const item = book.items[index];
    try {
      const { text, dataUrl } = pdf ? await book.page(index) :
        item.blob ? { dataUrl: await picture(item.blob) } : item;
      signal?.throwIfAborted();
      body.replaceChildren();
      if (text) {
        body.append(node('pre', text));
        if (allowText) check(index, '发送文字给 AI · ' + text.length + ' 字', { text });
      } else if (pdf) body.append(node('small', '无文字层，可勾选整页识图。'));
      if (dataUrl) {
        const img = Object.assign(node('img'), { src: dataUrl, alt: item.label });
        body.append(img);
        if (vision) check(index, pdf ? '发送整页给 AI 识别扫描件、图片和图表' : '发送图片给 AI 识别', { dataUrl });
        else body.append(node('small', '当前未启用识图。'));
      }
    } catch (error) {
      body.replaceChildren(node('small', '此项无法预览，请更换文件或选择其他项。'));
      if (signal?.aborted) throw error;
    }
  }
  picker.onchange = () => run(() => show(picker.selectedIndex));
  root.append(picker, count, body);
  if (book.warning) root.append(node('small', book.warning));
  refresh();
  try { signal?.throwIfAborted(); await show(0); }
  catch (error) { book.close?.(); throw error; }
  return {
    root, selected, close: () => book.close?.(),
    skip(part) {
      for (const [id, selected] of chosen) {
        if (selected !== part) continue;
        chosen.delete(id);
        for (const box of body.querySelectorAll('input')) if (box.dataset.part === id) box.checked = false;
        refresh();
        return true;
      }
      return false;
    },
    deselect() {
      chosen.clear();
      for (const box of body.querySelectorAll('input')) box.checked = false;
      refresh();
    },
  };
}

export function checkSelection(files, screenshots = []) {
  const documents = files.filter(file => !file.image);
  const images = files.filter(file => file.image);
  if (documents.length > 5 || documents.reduce((sum, file) => sum + file.size, 0) > maxBytes) {
    throw new Error('文档和原票非图片附件最多选择 5 份，合计不超过 10 MiB。');
  }
  const parts = documents.flatMap(file => file.parts || []);
  const pages = parts.filter(part => part.dataUrl).length;
  checkVisuals([...screenshots, ...images], pages);
  if (parts.reduce((sum, part) => sum + (part.dataUrl?.length || 0), 0) > 12 * 1024 * 1024) {
    throw new Error('文档识图最多 5 张，请减少图像或页数。');
  }
  if (documents.reduce((sum, file) => sum + (file.text?.length || 0), 0) +
      parts.reduce((sum, part) => sum + (part.text?.length || 0), 0) > 40000) {
    throw new Error('已选文档内容超过 40000 字，请减少选择。');
  }
}

async function textPreview(blob, { changed, run, allowText = true }) {
  if (!blob.size || blob.size > 128 * 1024) throw new Error('文本资料须为非空且不超过 128 KiB 的 UTF-8 文件。');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer()); }
  catch { throw new Error('无法按 UTF-8 读取，请检查文件编码。'); }
  if (!text.trim() || text.includes('\0')) throw new Error('请提供有效的 Markdown 或纯文本文件。');
  const root = node('div'), label = node('label', '发送文字给 AI · ' + text.length + ' 字');
  const box = Object.assign(node('input'), { type: 'checkbox' });
  root.className = 'doc-preview';
  label.prepend(box);
  root.append(node('pre', text));
  if (allowText) root.append(label);
  box.onchange = () => {
    try { changed(); }
    catch (error) { box.checked = false; run(() => { throw error; }); }
  };
  return {
    root, close() {}, deselect() { box.checked = false; },
    selected: () => box.checked ? [{ index: 0, label: '全文', text }] : [],
  };
}

export function localDocuments(container, options) {
  const previews = new Map(), pending = new WeakSet();
  const input = node('input');
  Object.assign(input, { type: 'file', accept: '.pdf,.xlsx,.xls,.md,.txt', multiple: true, hidden: true });
  const choose = button('＋ 读取 PDF / Excel / Markdown', () => input.click());
  input.setAttribute('aria-label', '从电脑选择 PDF 或 Excel、Markdown 或文本');
  const list = node('div');
  const selected = () => [...previews].map(([file, preview]) =>
    ({ name: file.name, size: file.size, parts: preview.selected() })).filter(file => file.parts.length);
  async function add(files, task) {
    for (const blob of files) {
      if (previews.size >= 5) throw new Error('最多同时预览 5 份文档。');
      // Keep one stable label for the preview, model input and any background retry.
      const file = { name: availableAttachmentName(blob.name, [...previews.keys()]), size: blob.size };
      const preview = localText(blob.name) ? await textPreview(blob, options) : await documentPreview(file, blob, options, task);
      if (task?.aborted) { preview.close(); task.throwIfAborted(); }
      const card = node('div');
      const remove = button('移除', () => {
        preview.close();
        previews.delete(file);
        card.remove();
        options.changed();
      });
      remove.setAttribute('aria-label', '移除 ' + file.name);
      card.append(node('strong', file.name), remove, preview.root);
      list.append(card);
      previews.set(file, preview);
    }
  }
  input.onchange = () => {
    const files = [...input.files];
    input.value = '';
    if (files.length) options.run(task => add(files, task));
  };
  container.append(input, choose, node('small', '仅发送勾选内容，原文件不附到工单。识图可能额外计费。'), list);
  return {
    add, selected,
    skip: part => [...previews.values()].some(doc => doc.skip?.(part)),
    // Desktop generations can continue in another conversation. Keep only the selected
    // previews available for a retry, without writing any reader state to the draft.
    snapshot() {
      const entries = [...previews].filter(([, preview]) => preview.selected().length)
        .map(([file, preview]) => ({ file, preview, card: preview.root.parentElement }));
      if (!entries.length) return;
      for (const { preview } of entries) pending.add(preview);
      return {
        restore() {
          for (const { file, preview, card } of entries) {
            previews.set(file, preview);
            list.append(card);
          }
        },
        release() {
          for (const { file, preview } of entries) {
            if (pending.delete(preview) && !previews.has(file)) preview.close();
          }
        },
      };
    },
    clear() {
      for (const preview of previews.values()) if (!pending.has(preview)) preview.close();
      previews.clear();
      list.replaceChildren();
    },
    deselect() { for (const preview of previews.values()) preview.deselect(); },
  };
}
