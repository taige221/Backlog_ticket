// Derive phases from the persisted v3-v6 fields. A cancellation always
// outranks preparation and an established success outranks both.
export function receiptPhase(row) {
  if (!row) return 'idle';
  if (row.state === 'created') return 'created';
  if (row.state !== 'pending') return 'unknown';
  if (row.cancelling) return 'cancelling';
  if (row.preparing) return 'preparing';
  return 'pending';
}

export function matchesAttempt(row, token) {
  return !!token && receiptPhase(row) === 'pending' && row.token === token;
}

// A tokenless observer may inspect the exact legacy snapshot. It cannot
// acknowledge or release anything until inspection binds a real attempt.
export function matchesLegacyReceipt(row, at) {
  return receiptPhase(row) === 'pending' && !row.token && row.at === at;
}
