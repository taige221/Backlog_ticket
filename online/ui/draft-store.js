import { request, newId, conflict, locked, available, adjust } from './database.js';
import { receiptKey, receiptVersion, runKey, threadKey, linkKey } from './storage-keys.js';
import { migrateChatDraft } from './migrations.js';
import { checkPreview } from './conversation-store.js';

function titleOf(data) {
  const sources = [data.summary, data.request, data.references?.[0]?.key, data.reference?.key, data.related, data.material];
  return sources.find(value => value?.trim())?.trim().slice(0, 100) || '未命名草稿';
}
const summary = ({ rootId, revisionId, parentId, updatedAt, data }) =>
  ({ rootId, revisionId, parentId, updatedAt, title: titleOf(data) });

export function draftRecords({ read, write, name }) {
  const ids = new WeakMap();
  // IndexedDB supplies the initial selection for a fresh tab. Once open,
  // restore this tab's IDs and mode, including an explicitly blank editor.
  // Never put draft text or files in sessionStorage.
  const tabKey = name + '.navigation';
  let tab;
  try { tab = JSON.parse(sessionStorage.getItem(tabKey)); } catch { /* Optional only. */ }
  // A reload keeps its history entry. A bookmark, new tab or new login
  // should open chat even when the last project had an editor open.
  const visit = history.state?.ticketVisit || newId();
  if (!history.state?.ticketVisit) {
    try { history.replaceState({ ...history.state, ticketVisit: visit }, ''); } catch { /* Navigation is optional. */ }
  }
  const resumeWorkspace = tab?.visit === visit;
  function remember(selection) {
    tab = { ...tab, ...selection, visit };
    try { sessionStorage.setItem(tabKey, JSON.stringify(tab)); } catch { /* Keep the in-memory selection. */ }
  }
  // Use immutable identifiers, not filenames. Equal names can refer to different screenshots.
  function fileKey(file) {
    if (!ids.has(file)) ids.set(file, newId());
    return ids.get(file);
  }
  return {
    resumeWorkspace,
    workspace: () => tab?.workspace,
    setWorkspace: value => write(({ settings }) => request(settings.put(value, 'workspace')))
      .then(() => remember({ workspace: value })),
    checkVersion: ({ rootId, stamp }) => read(async ({ roots }) => {
      if ((await request(roots.get(rootId)))?.stamp !== stamp) conflict();
    }),
    checkDraft: record => read(stores => available(stores, record)),
    list: () => read(async ({ roots }) =>
      (await request(roots.index('updatedAt').getAll())).reverse().map(summary)),
    versions: rootId => read(async ({ versions }) =>
      (await request(versions.index('root').getAll(rootId))).sort((a, b) => b.updatedAt - a.updatedAt).map(summary)),
    select: (rootId, stamp, workspace) => write(async ({ roots, settings }) => {
      if (rootId && (await request(roots.get(rootId)))?.stamp !== stamp) conflict();
      // An explicit null means a blank editor. Only an absent preference
      // may fall back to the most recently updated draft on reload.
      settings.put(rootId, 'selected');
      if (workspace) settings.put(workspace, 'workspace');
    }).then(() => remember({ selected: rootId, ...(workspace && { workspace }) })),
    load: (rootId, revisionId, expectedStamp) => read(async ({ roots, versions, files, settings }) => {
      if (!rootId && !tab) {
        const selected = await request(settings.get('selected'));
        const workspace = await request(settings.get('workspace'));
        remember({ selected, workspace });
      }
      const id = rootId || tab.selected;
      if (id === null) return null;
      let root = id && await request(roots.get(id));
      if (id === undefined) {
        root = (await request(roots.index('updatedAt').openCursor(null, 'prev')))?.value;
        remember({ selected: root?.rootId ?? null });
      }
      if (revisionId && (!expectedStamp || root?.stamp !== expectedStamp)) conflict();
      if (!root) return null;
      const record = revisionId ? await request(versions.get(revisionId)) : root;
      if (record?.rootId !== root.rootId) return null;
      const attachments = await Promise.all(record.keys.map(async key => {
        const { file } = await request(files.get(key));
        ids.set(file, key);
        return file;
      }));
      const { keys, ...rest } = record;
      const threadId = !rest.data.chatVersion && rest.data.conversationId;
      const thread = threadId && await request(settings.get(threadKey(threadId)));
      const excluded = migrateChatDraft(rest.data, thread);
      return { ...rest, stamp: root.stamp,
        files: excluded ? attachments.filter(file => !excluded.has(file.name)) : attachments };
    }),
    save: ({ rootId, revisionId, stamp, data, files = [] }, { commit = false, investigation, thread } = {}) =>
      write(async stores => {
        const current = rootId && await request(stores.roots.get(rootId));
        if (rootId && (!current || current.stamp !== stamp)) conflict();
        if (thread) {
          if (!commit || !thread.stamp || data.conversationId !== thread.id) conflict();
          await checkPreview(stores.settings, thread, rootId);
        }
        if (investigation) {
          const key = runKey(rootId);
          const pending = await request(stores.settings.get(key));
          if (!commit || pending?.id !== investigation || pending.stamp !== stamp) conflict();
          if (await request(stores.settings.getKey(receiptKey(rootId)))) locked();
          // An interrupted acknowledgement must not create a second revision.
          stores.settings.put({ id: investigation, saved: true }, key);
        }
        const base = revisionId && await request(stores.versions.get(revisionId));
        if (revisionId && (!base || base.rootId !== rootId)) conflict();
        const record = {
          rootId: rootId || newId(), revisionId: commit ? newId() : revisionId || null,
          parentId: commit ? revisionId || null : base?.parentId || null, stamp: newId(),
          updatedAt: Math.max(Date.now(), (current?.updatedAt || 0) + 1),
          data: structuredClone(data), keys: files.map(fileKey),
        };
        await adjust(stores.files, current?.keys || [], record.keys, files, commit);
        if (commit) stores.versions.add(record);
        stores.roots.put(record);
        if (thread) stores.settings.put(record.rootId, linkKey(thread.id));
        stores.settings.put(record.rootId, 'selected');
        const { keys, ...rest } = record;
        return { ...rest, files: [...files] };
      }).then(record => {
        remember({ selected: record.rootId });
        return record;
      }),
    remove: (rootId, stamp) => write(async stores => {
      const record = await request(stores.roots.get(rootId));
      if (!record || record.stamp !== stamp) conflict();
      const key = receiptKey(rootId);
      if ((await request(stores.settings.get(key)))?.state === 'pending') locked();
      stores.settings.delete(key);
      stores.settings.delete(receiptVersion(rootId));
      stores.settings.delete(runKey(rootId));
      const linked = record.data.conversationId;
      if (linked && await request(stores.settings.get(linkKey(linked))) === rootId) stores.settings.delete(linkKey(linked));
      const versions = await request(stores.versions.index('root').getAll(rootId));
      await adjust(stores.files, [record, ...versions].flatMap(v => v.keys), [], [], false);
      for (const v of versions) stores.versions.delete(v.revisionId);
      stores.roots.delete(rootId);
      if (await request(stores.settings.get('selected')) === rootId) stores.settings.put(null, 'selected');
    }).then(() => remember({ selected: null })),
  };
}
