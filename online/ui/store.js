// One browser database per account, site and project. The partition is a UI
// boundary, not encryption against someone using the same browser profile.
function request(op) {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
}

const tables = ['roots', 'versions', 'files', 'settings'];
function database(name) {
  const op = indexedDB.open(name, 1);
  op.onupgradeneeded = () => {
    const db = op.result;
    db.createObjectStore('roots', { keyPath: 'rootId' }).createIndex('updatedAt', 'updatedAt');
    db.createObjectStore('versions', { keyPath: 'revisionId' }).createIndex('root', 'rootId');
    db.createObjectStore('files');
    db.createObjectStore('settings');
  };
  return request(op);
}

function failure(reason) {
  if (reason?.name === 'QuotaExceededError') return new Error('本机存储空间不足，旧稿已保留。请先复制当前内容。');
  if (reason?.name === 'ConflictError') return reason;
  return new Error('无法访问浏览器草稿库。请先复制当前内容，检查站点存储权限或剩余空间。');
}
function conflict() {
  throw new DOMException('其他标签页已修改或删除这份草稿。请另存为副本，避免覆盖。', 'ConflictError');
}

async function transaction(name, mode, work) {
  let db;
  try {
    db = await database(name);
    const tx = db.transaction(tables, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const stores = Object.fromEntries(tables.map(k => [k, tx.objectStore(k)]));
    try {
      const result = await work(stores);
      await done;
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* Already aborted by IndexedDB. */ }
      await done.catch(() => {});
      throw error;
    }
  } catch (error) {
    throw failure(error);
  } finally {
    db?.close();
  }
}

const titleOf = data => String(data.summary || data.request || '未命名草稿').trim().slice(0, 100);
const summary = ({ rootId, revisionId, parentId, updatedAt, data }) =>
  ({ rootId, revisionId, parentId, updatedAt, title: titleOf(data) });
const newId = () => crypto.randomUUID();

export function preferences(partition) {
  return {
    pref(key, fallback) {
      try { return localStorage.getItem('ticket.' + partition + '.' + key) ?? fallback; }
      catch { return fallback; }
    },
    setPref(key, value) {
      if (!['project', 'language', 'model'].includes(key) || typeof value !== 'string' || value.length > 200) return;
      try { localStorage.setItem('ticket.' + partition + '.' + key, value); } catch { /* Optional only. */ }
    },
  };
}

export function draftStore(partition, project) {
  const name = ['ticket-v1', partition, project.id, project.key].join('.');
  const read = fn => transaction(name, 'readonly', fn);
  const write = fn => transaction(name, 'readwrite', fn);
  const ids = new WeakMap();
  // Use immutable identifiers, not filenames. Equal names can refer to different screenshots.
  function fileKey(file) {
    if (!ids.has(file)) ids.set(file, newId());
    return ids.get(file);
  }
  async function adjust(files, oldKeys, newKeys, attachments, commit) {
    const deltas = new Map();
    for (const key of oldKeys) deltas.set(key, (deltas.get(key) || 0) - 1);
    newKeys.forEach(key => deltas.set(key, (deltas.get(key) || 0) + (commit ? 2 : 1)));
    for (const [key, delta] of deltas) {
      if (!delta) continue;
      const saved = await request(files.get(key));
      const refs = (saved?.refs || 0) + delta;
      if (!refs) files.delete(key);
      else {
        const file = saved?.file ?? attachments[newKeys.indexOf(key)];
        if (refs < 0 || !file) throw new Error('Invalid attachment references');
        files.put({ refs, file }, key);
      }
    }
  }

  return {
    ...preferences(partition),
    list: () => read(async ({ roots }) =>
      (await request(roots.index('updatedAt').getAll())).reverse().map(summary)),
    versions: rootId => read(async ({ versions }) =>
      (await request(versions.index('root').getAll(rootId))).sort((a, b) => b.updatedAt - a.updatedAt).map(summary)),
    select: rootId => write(async ({ roots, settings }) => {
      if (!await request(roots.getKey(rootId))) conflict();
      settings.put(rootId, 'selected');
    }),
    load: (rootId, revisionId, expectedStamp) => read(async ({ roots, versions, files, settings }) => {
      const id = rootId || await request(settings.get('selected'));
      let root = id && await request(roots.get(id));
      if (!root && !rootId) root = (await request(roots.index('updatedAt').openCursor(null, 'prev')))?.value;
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
      return { ...rest, stamp: root.stamp, files: attachments };
    }),
    save: ({ rootId, revisionId, stamp, data, files = [] }, { commit = false } = {}) =>
      write(async stores => {
        const current = rootId && await request(stores.roots.get(rootId));
        if (rootId && (!current || current.stamp !== stamp)) conflict();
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
        stores.settings.put(record.rootId, 'selected');
        const { keys, ...rest } = record;
        return { ...rest, files: [...files] };
      }),
    remove: (rootId, stamp) => write(async stores => {
      const record = await request(stores.roots.get(rootId));
      if (!record || record.stamp !== stamp) conflict();
      const versions = await request(stores.versions.index('root').getAll(rootId));
      await adjust(stores.files, [record, ...versions].flatMap(v => v.keys), [], [], false);
      for (const v of versions) stores.versions.delete(v.revisionId);
      stores.roots.delete(rootId);
      if (await request(stores.settings.get('selected')) === rootId) stores.settings.delete('selected');
    }),
  };
}
