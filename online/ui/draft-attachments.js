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
  function clearImages() {
    el('files').replaceChildren();
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }

  function pictures(files, annotations) {
    return files.map((file, index) => ({ ...annotations.find(row => row.name === file.name),
      name: file.name, src: urls[index] }));
  }

  function show(files, annotations, imageNotes) {
    const list = el('files'), scrollTop = list.scrollTop;
    clearImages();
    el('file-count').textContent = files.length ? files.length + ' / 10 张' : '可粘贴或拖入截图';
    for (const file of files) {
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
      el('files').append(li);
    }
    augmentGallery(list, pictures(files, annotations).map((item, index) => ({ ...item, element: list.children[index] })), {
      signal, onReplace, onMove, onNote,
    });
    list.scrollTop = scrollTop;
  }

  return { show, pictures, clearImages };
}
