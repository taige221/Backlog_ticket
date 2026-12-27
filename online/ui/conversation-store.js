import { request, newId, conflict, locked, adjust } from './database.js';
import { threadKey, threadRunKey, metaKey, linkKey, runKey, receiptKey } from './storage-keys.js';
import { migrateChatDraft } from './migrations.js';

async function checkThread(settings, { id, stamp }, allowNew = false) {
  const current = await request(settings.get(metaKey(id)));
  if ((!current && !allowNew) || current?.stamp !== stamp) {
    conflict('其他标签页已更改或删除这段对话。请先复制未保存的内容，再重新加载。');
  }
}

// Check both sides of the link in one transaction, including a competing
// first preview. Reuse the same checks for the final write.
export async function checkPreview(settings, thread, rootId) {
  await checkThread(settings, thread);
  if (await request(settings.get(linkKey(thread.id))) !== rootId) conflict();
  if (rootId && await request(settings.getKey(receiptKey(rootId)))) locked();
  if (rootId && await request(settings.getKey(runKey(rootId)))) conflict();
}

export function conversationStore({ read, write }) {
  return {
    // Keep message bodies and File objects out of both localStorage and the history query.
    threads: () => read(async ({ settings }) =>
      (await request(settings.getAll(IDBKeyRange.bound(metaKey(''), metaKey('\uffff')))))
        .sort((a, b) => b.updatedAt - a.updatedAt)),
    threadRun: id => read(({ settings }) => request(settings.get(threadRunKey(id)))),
    checkThreadRun: (thread, id) => read(async ({ settings }) => {
      await checkThread(settings, thread);
      const run = await request(settings.get(threadRunKey(thread.id)));
      if (run?.id !== id || run.stopping) {
        conflict('此调查已被停止或替换，请刷新后核对。');
      }
    }),
    beginThreadRun: (thread, run) => write(async ({ settings }) => {
      await checkThread(settings, thread);
      const key = threadRunKey(thread.id);
      if (await request(settings.getKey(key))) conflict('这段对话已有调查，请刷新后核对。');
      settings.add({ ...run, stamp: thread.stamp }, key);
    }),
    stopThreadRun: (threadId, id) => write(async ({ settings }) => {
      const key = threadRunKey(threadId);
      const run = await request(settings.get(key));
      if (run?.id === id && !run.stopping) settings.put({ id, stopping: true }, key);
    }),
    forgetThreadRun: (threadId, id) => write(async ({ settings }) => {
      const key = threadRunKey(threadId);
      if ((await request(settings.get(key)))?.id === id) settings.delete(key);
    }),
    thread: id => read(({ settings }) => request(settings.get(threadKey(id)))),
    checkThread: thread => read(({ settings }) => checkThread(settings, thread)),
    checkPreview: (thread, base) => read(async ({ settings, roots }) => {
      await checkPreview(settings, thread, base?.rootId);
      if (base && (await request(roots.get(base.rootId)))?.stamp !== base.stamp) conflict();
    }),
    threadDraft: id => read(({ settings }) => request(settings.get(linkKey(id)))),
    saveThread: thread => write(async ({ settings }) => {
      await checkThread(settings, thread, true);
      const { id, title, updatedAt } = thread;
      const stamp = newId();
      settings.put({ ...thread, stamp }, threadKey(id));
      settings.put({ id, title, updatedAt, stamp }, metaKey(id));
      return stamp;
    }),
    removeThread: thread => write(async ({ settings, roots, versions, files }) => {
      await checkThread(settings, thread);
      // A different tab can start a run while the delete dialog is open.
      // Its only recovery handle must survive until cleanup is confirmed.
      if (await request(settings.getKey(threadRunKey(thread.id)))) conflict('这段对话已有调查，请先确认停止再删除。');
      // Once the conversation is gone we cannot check provenance on load.
      // Clean its retained draft and history before losing that information.
      const id = await request(settings.get(linkKey(thread.id)));
      if (id) {
        const root = await request(roots.get(id));
        const history = await request(versions.index('root').getAll(id));
        for (const row of [root, ...history]) {
          if (row?.data.conversationId !== thread.id || row.data.chatVersion) continue;
          const excluded = migrateChatDraft(row.data, thread);
          if (excluded?.size) {
            const attachments = await Promise.all(row.keys.map(key => request(files.get(key))));
            const keys = row.keys.filter((_, i) => !excluded.has(attachments[i].file.name));
            await adjust(files, row.keys, keys, [], false);
            row.keys = keys;
          }
          (row === root ? roots : versions).put(row);
        }
      }
      for (const key of [threadKey, metaKey, linkKey]) settings.delete(key(thread.id));
    }),
  };
}
