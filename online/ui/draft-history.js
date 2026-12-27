import { el, node, choose } from './editor-view.js';

const stamp = time => new Date(time).toLocaleString('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export async function renderHistory({ store, session, signal, submission }) {
  const { record, selectedVersion } = session;
  const [roots, versions] = await Promise.all([store.list(), record ? store.versions(record.rootId) : [], submission?.refresh()]);
  if (signal.aborted || record !== session.record || selectedVersion !== session.selectedVersion) return;
  const list = el('draft-list'), picker = el('draft-picker'), version = el('version');
  list.replaceChildren();
  picker.replaceChildren(new Option('本机草稿 · ' + roots.length, ''));
  el('draft-count').textContent = roots.length;
  if (!roots.length) list.append(node('p', '暂无草稿'));
  for (const root of roots) {
    const text = root.title || '未命名草稿';
    const btn = node('button', '');
    btn.type = 'button';
    btn.value = root.rootId;
    btn.title = text;
    btn.setAttribute('aria-current', String(root.rootId === record?.rootId));
    btn.append(node('span', text), node('small', stamp(root.updatedAt)));
    list.append(btn);
    picker.add(new Option(text, root.rootId));
  }
  choose(picker, record?.rootId ?? '');
  version.replaceChildren(new Option(versions.length ? '当前草稿 · ' + versions.length + ' 版' : '暂无历史版本', ''));
  const numbers = new Map(versions.map((item, i) => [item.revisionId, versions.length - i]));
  for (const item of versions) {
    const from = numbers.get(item.parentId);
    const branch = from && from + 1 !== numbers.get(item.revisionId) ? ' · 源自 v' + from : '';
    version.add(new Option('v' + numbers.get(item.revisionId) + ' · ' + stamp(item.updatedAt) + branch, item.revisionId));
  }
  choose(version, selectedVersion);
  version.disabled = !versions.length;
  el('remove-draft').disabled = !record;
}
