import { request, available, conflict } from './database.js';
import { runKey } from './storage-keys.js';

// Check before each paid image request and again in the atomic write.
async function checkStart(stores, record) {
  await available(stores, record);
  const key = runKey(record.rootId);
  if (await request(stores.settings.getKey(key))) {
    conflict('此草稿已有调查，请刷新后继续。');
  }
  return key;
}

export function investigationStore({ read, write }) {
  return {
    investigation: id => read(({ settings }) => request(settings.get(runKey(id)))),
    checkInvestigation: record => read(async stores => {
      await available(stores, record);
      const current = await request(stores.settings.get(runKey(record.rootId)));
      if (!current || current.id !== record.id || current.stamp !== record.stamp || current.stopping || current.saved) {
        conflict('此调查已被停止或替换，请刷新后核对。');
      }
    }),
    checkInvestigationStart: record => read(stores => checkStart(stores, record)),
    beginInvestigation: (record, handle) => write(async stores => {
      const key = await checkStart(stores, record);
      stores.settings.add({ ...handle, stamp: record.stamp }, key);
    }),
    stopInvestigation: (rootId, id) => write(async ({ settings }) => {
      const key = runKey(rootId);
      const old = await request(settings.get(key));
      if (old?.id !== id) return;
      if (old.saved) return old;
      // A refresh after losing the cancellation request must never resume
      // model work. Remove the merge context and invalidate late writes.
      const marker = { id, stopping: true };
      settings.put(marker, key);
      return marker;
    }),
    forgetInvestigation: (rootId, id) => write(async ({ settings }) => {
      const key = runKey(rootId);
      if ((await request(settings.get(key)))?.id === id) settings.delete(key);
    }),
  };
}
