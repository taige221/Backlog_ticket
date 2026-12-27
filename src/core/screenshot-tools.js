// URLs and order belong to the caller. A preview never reads files or sends them anywhere.
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (text, onclick) => Object.assign(node('button', text), { type: 'button', onclick });

export function viewPictures(items, index = 0, compare = false, signal) {
  if (!items[index]?.src || signal?.aborted) return;
  const modal = node('dialog');
  modal.className = 'shot-viewer';
  modal.setAttribute('aria-label', '截图预览与对比');
  const header = node('header'), body = node('div');
  const close = () => modal.close();
  const toggle = button('对比两张', () => { compare = !compare; sideShown = 0; render(); });
  toggle.hidden = items.length < 2;
  header.append(node('strong', '截图预览'), toggle, button('关闭', close));
  modal.append(header, body);
  let other = (index + 1) % items.length, sideShown = 0;
  const switchSide = button('切换对照图', () => {
    sideShown = 1 - sideShown;
    showSide();
  });
  switchSide.className = 'shot-switch';
  toggle.after(switchSide);
  function showSide() {
    body.dataset.side = String(sideShown);
    switchSide.textContent = '切换至图 ' + ((sideShown ? index : other) + 1);
  }
  function render() {
    toggle.textContent = compare ? '查看单张' : '对比两张';
    body.className = compare ? 'shot-pair' : '';
    switchSide.hidden = !compare;
    showSide();
    body.replaceChildren();
    for (const [side, current] of (compare ? [index, other] : [index]).entries()) {
      const panel = node('section'), picker = node('select'), frame = node('div');
      picker.setAttribute('aria-label', side ? '对照截图' : '当前截图');
      items.forEach(({ name }, i) => picker.add(new Option('图 ' + (i + 1) + ' · ' + name, i)));
      picker.selectedIndex = current;
      picker.onchange = () => {
        if (side) other = picker.selectedIndex;
        else index = picker.selectedIndex;
        if (index === other) { if (side) index = current; else other = current; }
        render();
        body.querySelectorAll('select')[side].focus();
      };
      const item = items[current];
      const image = Object.assign(node('img'), { src: item.src, alt: item.name });
      const zoom = button('原始尺寸', () => {
        zoom.textContent = frame.classList.toggle('full') ? '适合窗口' : '原始尺寸';
      });
      image.onclick = () => zoom.click();
      frame.append(image);
      panel.append(picker, zoom, frame);
      if (item.note) panel.append(node('small', item.note));
      body.append(panel);
    }
  }
  render();
  document.body.append(modal);
  modal.addEventListener('close', () => { modal.remove(); signal?.removeEventListener('abort', close); }, { once: true });
  modal.addEventListener('click', event => { if (event.target === modal) close(); });
  signal?.addEventListener('abort', close, { once: true });
  modal.showModal();
}

// Provide controls both for existing file rows (element) and a standalone sortable gallery.
export function augmentGallery(container, items, { onMove, onNote, onReplace, onRemove, signal }) {
  const embedded = items.some(item => item.element);
  if (!embedded) container.replaceChildren();
  container.classList.add('shot-list');
  let drag;
  items.forEach((item, index) => {
    const number = '图 ' + (index + 1);
    const row = item.element || node('div');
    row.classList.add('shot-row');
    const actions = node('div'), note = node('input'), group = node('input');
    actions.className = 'shot-actions';
    const view = button(number, () => viewPictures(items, index, false, signal));
    view.setAttribute('aria-label', '放大' + number);
    const thumb = row.querySelector('img') || Object.assign(node('img'), { src: item.src, alt: item.name });
    thumb.onclick = view.onclick;
    thumb.draggable = false;
    if (!item.element) { row.append(thumb, node('span', item.name)); container.append(row); }
    actions.append(view);
    if (items.length > 1) {
      actions.append(button('对比', () => viewPictures(items, index, true, signal)));
      for (const offset of [-1, 1]) {
        const target = index + offset;
        const move = button(offset < 0 ? '↑' : '↓', () => {
          onMove(index, target);
          container.querySelectorAll('.shot-actions')[target]?.firstElementChild?.focus({ preventScroll: true });
        });
        move.disabled = !items[target];
        move.title = (offset < 0 ? '上移' : '下移') + number;
        move.setAttribute('aria-label', move.title);
        actions.append(move);
      }
      view.draggable = true;
      view.title = '拖动图号调整顺序';
      view.ondragstart = event => {
        drag = index;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', number);
      };
      view.ondragend = () => { drag = undefined; };
      row.ondragover = event => { if (drag != null) event.preventDefault(); };
      row.ondrop = event => {
        if (drag == null) return;
        event.preventDefault();
        if (drag !== index) onMove(drag, index);
        drag = undefined;
      };
    }
    if (onReplace) {
      const input = Object.assign(node('input'), { type: 'file', hidden: true, accept: 'image/png,image/jpeg,image/webp' });
      input.onchange = () => { if (input.files[0]) onReplace(index, input.files[0]); input.value = ''; };
      actions.append(button('换图', () => input.click()), input);
    }
    if (onRemove) actions.append(button('移除', () => onRemove(index)));
    const details = node('details');
    details.append(node('summary', item.note || item.group ? '查看备注' : '备注 / 分组'));
    const update = () => {
      const value = { note: note.value, group: group.value };
      Object.assign(item, value);
      onNote(index, value);
    };
    for (const [field, key, label, limit] of [[note, 'note', '操作或标注说明', 500], [group, 'group', '问题分组（多个用逗号隔开）', 80]]) {
      field.type = 'text';
      field.maxLength = limit;
      field.placeholder = label;
      field.value = item[key] || '';
      field.setAttribute('aria-label', number + ' ' + label);
      field.oninput = update;
      details.append(field);
    }
    actions.append(details);
    row.append(actions);
  });
}
