import { mapIssueImageTags } from '../../src/core/image-tags.js';
import { defaultSchedule } from '../../src/core/draft.js';
import { receiptKey } from './storage-keys.js';

function migrateReceipts(settings) {
  const entries = settings.openCursor(IDBKeyRange.bound(receiptKey(''), receiptKey('\uffff')));
  entries.onsuccess = () => {
    const cursor = entries.result;
    if (!cursor) return;
    const row = cursor.value;
    if (row.state === 'created' && (row.preparing || row.cancelling)) {
      delete row.preparing;
      delete row.cancelling;
      cursor.update(row);
    } else if (row.state === 'pending' && !row.preparing && (row.cancelling || !row.token)) {
      // A v3 send could activate after cancellation. Even a v4 database
      // can retain that marker. Only a proven negative can release it now.
      delete row.cancelling;
      row.recovered = true;
      cursor.update(row);
    }
    cursor.continue();
  };
}

export function upgrade(op, oldVersion) {
  // v5 already distinguished ambiguous v4 markers from unsent cancellations.
  if (oldVersion >= 5) return;
  if (oldVersion) return migrateReceipts(op.transaction.objectStore('settings'));
  const db = op.result;
  db.createObjectStore('roots', { keyPath: 'rootId' }).createIndex('updatedAt', 'updatedAt');
  db.createObjectStore('versions', { keyPath: 'revisionId' }).createIndex('root', 'rootId');
  db.createObjectStore('files');
  db.createObjectStore('settings');
}

// chatVersion marks an explicit separation of business turns and follow-ups.
// An independent review flag survives editing, copying and version changes.
export function migrateChatDraft(data, thread) {
  if (!data.conversationId || data.chatVersion) return;
  data.chatVersion = 1;
  if (!thread) {
    // The mapping identifies chat attachments even without the source turns.
    // Keep originals available for inspection, but do not select them.
    data.chatReview = 'missing';
    data.chatRevision = null;
    const delivery = data.delivery ??= defaultSchedule();
    delivery.excluded = [...new Set([...(delivery.excluded ?? []), ...(data.chatImages ?? []).map(m => m.name)])];
    return;
  }
  const users = thread.messages.filter(m => m.role === 'user');
  const privateTurns = users.filter(m => m.context === 'followup');
  if (!privateTurns.length) return;
  data.chatReview = 'mixed';
  data.chatRevision = null;
  const sources = new Set(privateTurns.flatMap(m => m.images?.map(file => file.name) ?? []));
  const excluded = new Set(data.chatImages?.filter(image => sources.has(image.source)).map(image => image.name));
  // Even an exact match can be a user's deliberate edit. Keep the request
  // intact for review. Only mapped attachments have known provenance.
  const keep = item => !excluded.has(item.name);
  for (const field of ['chatImages', 'imageNotes', 'annotations']) {
    if (data[field]) data[field] = data[field].filter(keep);
  }
  if (excluded.size && data.description) {
    data.description = mapIssueImageTags(data.description, (tag, name) => excluded.has(name) ? '' : tag);
  }
  return excluded;
}
