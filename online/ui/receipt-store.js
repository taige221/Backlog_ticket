import { matchesAttempt, matchesLegacyReceipt, receiptPhase } from './receipt-state.js';
import { receiptKey, receiptVersion } from './storage-keys.js';
import { request, newId, conflict, locked, available } from './database.js';

// An empty slot can have seen a complete send and release while a read was
// in flight. Keep its version until the draft itself is removed.
function setReceipt(settings, id, row) {
  settings.put(newId(), receiptVersion(id));
  if (row) settings.put(row, receiptKey(id));
  else settings.delete(receiptKey(id));
}

const ackKey = token => 'submission-ack.' + token;

export function receiptStore({ read, write }) {
  return {
    receipt: id => read(({ settings }) => request(settings.get(receiptKey(id)))),
    receiptSnapshot: id => read(async ({ settings }) => ({
      record: await request(settings.get(receiptKey(id))),
      version: await request(settings.get(receiptVersion(id))),
    })),
    // Bind a freshly inspected server claim, or give an unidentifiable
    // historical receipt a stable ID for manual comparison only.
    recoverSubmission: (id, { record: previous, version }, result) => write(async ({ settings, roots }) => {
      if (!await request(roots.getKey(id))) conflict();
      if (await request(settings.get(receiptVersion(id))) !== version) return;
      const key = receiptKey(id);
      const old = await request(settings.get(key));
      if (previous) {
        if (!matchesLegacyReceipt(old, previous.at)) locked();
      } else if (old || result.state !== 'pending') locked();
      if (result.state !== 'idle' && !result.token) locked();
      if (result.token && await request(settings.getKey(ackKey(result.token)))) locked();
      const next = result.state === 'pending' ? result
        : { ...old, token: result.token || newId(), recovered: true };
      setReceipt(settings, id, next);
      return next;
    }),
    acknowledgements: () => read(({ settings }) =>
      request(settings.getAll(IDBKeyRange.bound(ackKey(''), ackKey('\uffff'))))),
    acknowledged: token => write(({ settings }) => request(settings.delete(ackKey(token)))),
    beginSubmission: (record, receipt) => write(async stores => {
      await available(stores, record);
      stores.settings.add({ ...receipt, preparing: true }, receiptKey(record.rootId));
      stores.settings.put(newId(), receiptVersion(record.rootId));
    }),
    // Persist cancellation before contacting the Worker. Once cancellation
    // wins, no tab can activate the send, even if its reserve arrives later.
    endPreparation: ({ rootId, stamp }, token, activate) => write(async ({ settings, roots }) => {
      const key = receiptKey(rootId);
      const row = await request(settings.get(key));
      if (row?.state !== 'pending' || row.token !== token) locked();
      if (activate) {
        if (receiptPhase(row) !== 'preparing') locked();
        if ((await request(roots.get(rootId)))?.stamp !== stamp) conflict();
        delete row.preparing;
        setReceipt(settings, rootId, row);
      } else {
        if (!['preparing', 'cancelling'].includes(receiptPhase(row))) locked();
        // Also normalize an interrupted v3 cancellation on its first retry.
        setReceipt(settings, rootId, { state: 'pending', token, cancelling: true });
      }
    }),
    finishCancellation: (id, token) => write(async ({ settings }) => {
      const key = receiptKey(id);
      const row = await request(settings.get(key));
      if (receiptPhase(row) === 'cancelling' && row.token === token) setReceipt(settings, id, null);
    }),
    // A stale response cannot erase another tab's claim, or downgrade a known success.
    finishSubmission: (id, result, token) => write(async ({ settings, roots }) => {
      if (!await request(roots.getKey(id))) conflict();
      const key = receiptKey(id);
      const old = await request(settings.get(key));
      if (old?.state === 'created') return old;
      // A late response must never recreate a claim or alter a newer attempt.
      const matches = matchesAttempt(old, token);
      if (result && (result.state === 'pending' || token) && !matches) return old;
      if (!result) {
        if (!matches || !token) locked();
        // Queue only identifiers in the same commit that unlocks the draft.
        // Deleting a draft must not strand an offline acknowledgement.
        settings.put({ rootId: id, token }, ackKey(token));
        setReceipt(settings, id, null);
        return null;
      }
      const next = { ...old, ...result };
      if (result.state === 'created') {
        delete next.preparing;
        delete next.cancelling;
      }
      setReceipt(settings, id, next);
      return next;
    }),
  };
}
