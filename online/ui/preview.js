import MarkdownIt from 'markdown-it/browser';
import { createBodyRenderer } from '../../web/render-body.js';

let render;
// Use the same HTML-disabled renderer for chat without resolving any files.
export function renderMarkdown(container, text) {
  render ??= createBodyRenderer(MarkdownIt);
  container.innerHTML = render(text, 'markdown');
}

export function preview(container, text, format, files) {
  const urls = [];
  const cleanup = () => urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  if (format !== 'markdown' && format !== 'backlog') {
    const pre = document.createElement('pre');
    pre.textContent = text;
    container.replaceChildren(pre);
    return cleanup;
  }
  render ??= createBodyRenderer(MarkdownIt);
  const ambiguous = files.filter((file, i) => files.findIndex(item => item.name === file.name) !== i);
  // The shared renderer disables HTML, escapes file labels and converts remote images to links.
  container.innerHTML = render(text, format, files, ambiguous);
  for (const node of container.querySelectorAll('.ticket-image[data-file-index]')) {
    const file = files[Number(node.dataset.fileIndex)];
    if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) continue;
    const img = document.createElement('img');
    img.alt = file.name;
    img.src = URL.createObjectURL(file);
    urls.push(img.src);
    node.append(img);
  }
  return cleanup;
}
