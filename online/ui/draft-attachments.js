import { augmentGallery } from '../../src/core/screenshot-tools.js';
import { el, node } from './editor-view.js';

// File names are used in the project's image syntax. Keep every same-name paste identifiable.
export function namedImage(file, names) {
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
  if (!ext || !file.size) throw new Error('请选择非空的 PNG、JPEG 或 WebP 图片。');
  const base = file.name.normalize().trim().replace(/[\\/"\x00-\x1f\x7f-\x9f\[\]()]/g, '_');
  const parts = /^(.+)\.(png|jpe?g|webp)$/i.exec(base);
  let stem = '';
  const encoder = new TextEncoder();
  for (const c of parts?.[1] || base || '截图') {
    if (encoder.encode(stem + c).length > 245) break;
    stem += c;
  }
  const suffix = '.' + (parts?.[2].toLowerCase().replace('jpeg', 'jpg') === ext ? parts[2] : ext);
  let name = stem + suffix;
  for (let i = 2; names.has(name.toLowerCase()); i++) name = stem + '-' + i + suffix;
  names.add(name.toLowerCase());
  return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified });
}

export function attachmentGallery({ signal, capabilities, selectedFiles, onMove, onNote, onReplace }) {
  const urls = [];
  const choices = new Map();
  let viewer;
  function clearImages() {
    choices.clear();
    el('files').replaceChildren();
    el('ticket-images').replaceChildren();
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }

  function pictures(files, annotations) {
    return files.map((file, index) => ({ ...annotations.find(row => row.name === file.name),
      name: file.name, src: urls[index] }));
  }

  // The shared viewer also opens unrelated Backlog attachments. Only decorate
  // panels backed by this draft's object URLs. Keep validation and saving on
  // the original form controls, including when viewing a pair of images.
  function updateChoices() {
    const canUpload = capabilities.create && !el('delivery-options').hidden;
    for (const { ai, upload, status } of choices.values()) {
      const flags = [];
      if (ai?.checked) flags.push('AI');
      if (canUpload && upload?.checked) flags.push('随票');
      status.textContent = flags.join(' · ') || '仅本机';
    }
    if (!viewer?.open) return;
    for (const panel of viewer.querySelectorAll('section')) {
      const item = choices.get(panel.querySelector('img')?.src);
      if (!item) continue;
      const existing = panel.querySelector('.picture-options');
      // A receipt can lock uploads in another tab. Ordinary checkbox
      // changes must preserve focus on the current control.
      if (existing?.dataset.upload === String(canUpload)) continue;
      existing?.remove();
      if (!item.ai && !canUpload) continue;
      const options = node('aside', '');
      options.className = 'picture-options';
      options.dataset.upload = canUpload;
      for (const [source, text] of [[item.ai, '供 AI 参考'], [canUpload && item.upload, '将原图附到 Backlog']]) {
        if (!source) continue;
        const label = node('label', text), box = node('input', '');
        box.type = 'checkbox';
        box.checked = source.checked;
        box.onchange = () => {
          source.click();
          box.checked = source.checked;
        };
        label.prepend(box);
        options.append(label);
      }
      panel.querySelector('div').before(options);
    }
  }

  function bindViewer() {
    if (!choices.size || viewer?.open) return;
    const dialog = document.querySelector('dialog.shot-viewer[open]');
    if (!dialog || !choices.has(dialog.querySelector('img')?.src)) return;
    viewer = dialog;
    updateChoices();
    // Switching pictures or turning on comparison replaces the panels.
    const observer = new MutationObserver(updateChoices);
    observer.observe(dialog.querySelector('div'), { childList: true });
    dialog.addEventListener('close', () => {
      observer.disconnect();
      if (viewer === dialog) viewer = null;
    }, { once: true });
  }

  function show(files, annotations, imageNotes, uploads = []) {
    const list = el('files'), scrollTop = list.scrollTop;
    clearImages();
    el('file-count').textContent = files.length ? files.length + ' / 10 张' : '可粘贴或拖入截图';
    for (const [index, file] of files.entries()) {
      const li = node('li', ''), image = document.createElement('img'), caption = node('div', '');
      image.alt = file.name;
      image.src = URL.createObjectURL(file);
      urls.push(image.src);
      const download = node('a', file.name);
      download.href = image.src;
      download.download = file.name;
      download.title = '下载原图 ' + file.name;
      caption.append(download);
      if (capabilities.ai && capabilities.vision) {
        const label = node('label', '发送给 AI'), box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selectedFiles.has(file.name);
        box.dataset.file = file.name;
        label.className = 'check';
        label.prepend(box);
        caption.append(label);
      }
      const evidence = imageNotes.find(item => item.name === file.name);
      if (evidence) {
        const info = node('details', '');
        info.append(node('summary', '识别结果'), node('p', evidence.text));
        caption.append(info);
      }
      const remove = node('button', '移除');
      remove.type = 'button';
      remove.className = 'subtle';
      remove.setAttribute('aria-label', '移除 ' + file.name);
      remove.dataset.remove = file.name;
      li.append(image, caption, remove);
      list.append(li);

      // The compact editor strip and the detailed source controls share
      // the same object URL, file order and removal path.
      const tile = node('div', ''), open = node('button', ''), detach = node('button', '×');
      open.type = detach.type = 'button';
      open.dataset.picture = index;
      open.title = '查看 ' + file.name;
      const status = node('small', '');
      choices.set(image.src, { ai: caption.querySelector('[data-file]'), upload: uploads[index], status });
      open.append(image.cloneNode(), node('span', file.name), status);
      detach.setAttribute('aria-label', '从工单移除 ' + file.name);
      detach.dataset.remove = file.name;
      tile.append(open, detach);
      el('ticket-images').append(tile);
    }
    augmentGallery(list, pictures(files, annotations).map((item, index) => ({ ...item, element: list.children[index] })), {
      signal, onReplace, onMove, onNote,
    });
    list.scrollTop = scrollTop;
    updateChoices();
  }

  return { show, pictures, clearImages, bindViewer, updateChoices };
}
