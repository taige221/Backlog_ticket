export function draftSession({ store, signal, snapshot, getFiles, onSaved, saveError, onSaving }) {
  let record, timer, saving = Promise.resolve();
  let changes = 0, persisted = 0, selectedVersion = '';
  // Inputs for the next model call belong to the working copy. Only edits to the
  // ticket itself need a recovery version before AI replaces the current text.
  let ticketEdited = false;

  // Capture form data before a navigation can clear the DOM. Read the stamp only once
  // prior writes have committed, so a slow save cannot revert a subsequent edit.
  function save(commit = false, copy = false, { id: investigationId, draft } = {}) {
    clearTimeout(timer);
    const serial = changes;
    if (!commit && !copy && serial === persisted) return saving;
    const data = draft ?? snapshot(commit), attachments = [...getFiles()];
    if (copy) {
      delete data.conversationId;
      delete data.chatRevision;
      delete data.chatImages;
      delete data.chatVersion;
    }
    const write = saving.catch(() => {}).then(async () => {
      if (!copy && !commit && serial === persisted) return true;
      const base = !copy && record ? { rootId: record.rootId, revisionId: record.revisionId, stamp: record.stamp } : {};
      record = await store.save({ ...base, data, files: attachments }, { commit, investigation: investigationId });
      persisted = serial;
      if (commit && changes === serial) ticketEdited = false;
      selectedVersion = '';
      if (signal.aborted) return true;
      await onSaved(changes === serial);
      return true;
    });
    // An investigation stages a separate result. A failed transaction leaves
    // the working copy saved and the same checkpoint available for retry.
    saving = draft ? write.catch(() => true) : write;
    if (!draft) write.catch(saveError);
    return write;
  }

  function changed(ticket = false) {
    if (ticket) ticketEdited = true;
    changes++;
    onSaving();
    clearTimeout(timer);
    timer = setTimeout(() => save(), 450);
  }

  async function selectDraft(rootId, version, workspace) {
    await save();
    signal.throwIfAborted();
    // Protect an unversioned working copy before allowing edits to branch from an older snapshot.
    if (version && !selectedVersion && record && !record.data.committed) await save(true);
    signal.throwIfAborted();
    const next = rootId ? await store.load(rootId, version || undefined, version ? record?.stamp : undefined) : null;
    signal.throwIfAborted();
    if (rootId && !next) throw new Error('此草稿或版本已被删除，请刷新列表。');
    await store.select(rootId || null, next?.stamp, workspace);
    signal.throwIfAborted();
    return next;
  }

  return {
    save, changed, selectDraft,
    get record() { return record; },
    get selectedVersion() { return selectedVersion; },
    get dirty() { return changes !== persisted; },
    get ticketEdited() { return ticketEdited; },
    reset(next, version = '') {
      clearTimeout(timer);
      record = next;
      selectedVersion = version;
      changes = persisted = 0;
      ticketEdited = !!next?.data.ticketEdited;
    },
  };
}
