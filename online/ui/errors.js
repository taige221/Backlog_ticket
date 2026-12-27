// Codes drive recovery decisions. Messages are for display only.
export function workbenchError(code, message, details) {
  return Object.assign(new Error(message), details, { code });
}

export function stopUnconfirmed(message) {
  return workbenchError('STOP_UNCONFIRMED', message);
}
