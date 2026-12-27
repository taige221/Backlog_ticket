import { transaction } from './database.js';
import { preferences } from './preferences.js';
import { draftRecords } from './draft-store.js';
import { conversationStore } from './conversation-store.js';
import { receiptStore } from './receipt-store.js';
import { investigationStore } from './investigation-store.js';

export { preferences };

// One database and transaction boundary per account and project. Domain
// operations that span multiple stores receive the same transaction.
export function draftStore(partition, project) {
  const name = ['ticket-v1', partition, project.id, project.key].join('.');
  const db = {
    name,
    read: work => transaction(name, 'readonly', work),
    write: work => transaction(name, 'readwrite', work),
  };
  return {
    ...preferences(partition),
    ...draftRecords(db),
    ...conversationStore(db),
    ...investigationStore(db),
    ...receiptStore(db),
    receiptChannel: name + '.receipts',
  };
}
