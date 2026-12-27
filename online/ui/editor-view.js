export const el = id => document.getElementById(id);
export const node = (tag, text) => {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
};
export const option = (item, id) => item.find(row => String(row.id) === id);

export function choose(select, value) {
  if ([...select.options].some(o => o.value === String(value))) select.value = String(value);
  else select.selectedIndex = 0;
}

export function listOptions(id, items, empty) {
  const select = el(id);
  if (empty || !items.length) select.add(new Option(empty || '暂无选项', ''));
  for (const item of items) select.add(new Option(item.name, item.id));
  select.disabled = !items.length;
}

export function restoreFields({ record, version, defaultType, submission, store }) {
  const data = record?.data ?? {};
  const request = el('request'), title = el('draft-title'), body = el('draft-body');
  el('chat-draft-review').hidden = !data.chatReview;
  el('chat-draft-warning').textContent = data.chatReview === 'missing'
    ? '原对话已删除，无法确认旧稿是否包含调查追问。对话截图默认不随票上传。'
    : '旧版草稿可能包含调查追问。';
  // A vanished field must not silently become another type or an empty assignee.
  for (const [id, value] of [['issue-type', data.typeId ?? defaultType?.id],
    ['category', data.categoryId ?? ''], ['assignee', data.assigneeId ?? '']]) {
    const select = el(id);
    select.querySelector('[data-retired]')?.remove();
    choose(select, value);
    if (submission && value && select.value !== String(value)) {
      const retired = new Option('已失效，请重新选择', value, false, true);
      retired.disabled = true;
      retired.dataset.retired = '';
      select.add(retired);
    }
  }
  choose(el('language'), data.language || store.pref('language', 'zh-CN'));
  request.value = data.request || '';
  // Older versions kept the already-read key in the input.
  el('related').value = data.reference && data.related === data.reference.key ? '' : data.related || '';
  el('material').value = data.material || '';
  el('extra').open = !!data.material;
  el('instruction').value = data.instruction || '';
  title.value = data.summary || '';
  body.value = data.description || '';
  el('mode').value = title.value && body.value ? 'revise' : 'draft';
  el('reuse').checked = false;
  el('save-error').hidden = true;
  el('save-state').textContent = version ? '历史版本 · 修改后另存' : record ? '已保存到本机' : '仅本机保存';
}
