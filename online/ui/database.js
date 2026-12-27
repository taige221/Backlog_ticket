import { workbenchError } from './errors.js';
import { upgrade } from './migrations.js';
import { receiptKey } from './storage-keys.js';

// One browser database per account, site and project. The partition is a UI
// boundary, not encryption against someone using the same browser profile.
export function request(op) {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
}

const tables = ['roots', 'versions', 'files', 'settings'];

function database(name) {
  // Each operation reopens the database. Retire stale writers on upgrade.
  const op = indexedDB.open(name, 6);
  op.onupgradeneeded = ({ oldVersion }) => upgrade(op, oldVersion);
  return request(op);
}

function failure(reason) {
  if (reason?.name === 'VersionError') return workbenchError('STORE_UPGRADED', '本机草稿库已升级，请刷新页面后继续。');
  if (reason?.name === 'QuotaExceededError') {
    return workbenchError('STORAGE_FULL', '本机存储空间不足，旧稿已保留。请先复制当前内容。');
  }
  if (['ConflictError', 'ReceiptError'].includes(reason?.name)) return reason;
  return workbenchError('STORAGE_UNAVAILABLE', '无法访问浏览器草稿库。请先复制当前内容，检查站点存储权限或剩余空间。');
}

export function conflict(message = '其他标签页已修改或删除这份草稿。请另存为副本，避免覆盖。') {
  throw workbenchError('DRAFT_CONFLICT', message, { name: 'ConflictError' });
}

export function locked() {
  throw workbenchError('RECEIPT_LOCKED', '这份草稿已有提交记录。请先核对结果，切勿重复创建。', { name: 'ReceiptError' });
}

export async function transaction(name, mode, work) {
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

export const newId = () => crypto.randomUUID();

export async function available({ roots, settings }, { rootId, stamp }) {
  if (await request(settings.getKey(receiptKey(rootId)))) locked();
  const root = await request(roots.get(rootId));
  if (!root || root.stamp !== stamp) conflict();
}

export async function adjust(files, oldKeys, newKeys, attachments, commit) {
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
