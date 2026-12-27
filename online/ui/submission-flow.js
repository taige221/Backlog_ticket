import { workbenchError } from './errors.js';

export async function imageManifest(files) {
  const manifest = [];
  for (const file of files) {
    const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    manifest.push({ name: file.name, type: file.type, size: file.size, digest });
  }
  return manifest;
}

// A retry checks the server's upload offset. Browser wall time cannot decide
// expiry. Both upload and reservation check the server deadline atomically.
export function submissionFlow({ store, api, signal, guardSubmission, cancelPreparation, publish }) {
  return function forPreview({ record, request, files, response, unchanged, progress, invalidate }) {
    const { rootId } = record;
    const { token, content } = response;
    let phase = 'preview';
    return async function send() {
      if (!['preview', 'retry'].includes(phase)) {
        throw workbenchError('SUBMISSION_LOCKED', '本次提交已经开始，请先核对结果。');
      }
      const retry = phase === 'retry';
      phase = 'uploading';
      try {
        const response = await submit(retry);
        phase = 'finished';
        return response;
      } catch (error) {
        // A transient upload can resume, but a stale preview or a cancelled
        // reservation needs a new preview before the user can confirm again.
        const stale = ['PREVIEW_EXPIRED', 'PREVIEW_CHANGED', 'DRAFT_CONFLICT', 'RECEIPT_LOCKED'].includes(error.code);
        if (phase === 'uploading' && !stale) phase = 'retry';
        else {
          phase = 'closed';
          invalidate?.();
        }
        throw error;
      }
    };

    async function submit(retry) {
      unchanged();
      await guardSubmission(() => store.checkDraft(record));
      let state = retry ? await api.status({ rootId, token }) : response;
      for (;;) {
        unchanged();
        if (state.state === 'created' || state.state === 'pending') return { existing: state };
        const i = state.uploaded;
        if (state.state !== 'preview' || !Number.isInteger(i) || i < 0 || i > files.length) {
          throw workbenchError('PREVIEW_EXPIRED', '无法核实上传进度，请返回重新预览。');
        }
        if (i === files.length) break;
        progress('正在上传原图 ' + (i + 1) + ' / ' + files.length + ' · ' + files[i].name);
        state = await api.upload(token, i, files[i]);
        if (state.uploaded !== i + 1) throw new Error('无法确认原图上传结果，请核对后继续。');
      }
      progress('正在创建工单，请勿关闭页面…');
      // Save the full receipt before asking D1 to retain any evidence.
      // An interrupted preparation is recoverable locally without a POST.
      const sending = { state: 'pending', at: Date.now(), token, content };
      await guardSubmission(() => store.beginSubmission(record, sending));
      phase = 'preparing';
      if (!signal.aborted) publish(rootId);
      try {
        unchanged();
        const reserved = await api.status({ rootId, token, reserve: true });
        if (reserved.state !== 'reserved') throw new Error('无法确认提交状态，请返回重新预览。');
        unchanged();
        await store.endPreparation(record, token, true);
      } catch (reason) {
        await cancelPreparation(record, token);
        if (reason.code === 'RESULT_UNKNOWN') {
          throw workbenchError('PREPARATION_CANCELLED', '提交准备已取消，创建请求未发出。请返回重新预览。');
        }
        throw reason;
      }
      phase = 'sending';
      if (!signal.aborted) publish(rootId, sending);
      let result;
      try {
        signal.throwIfAborted();
        result = await api.create({ ...request, token, confirm: true });
      } catch (reason) {
        if (reason.outcome === 'not_sent') result = { state: 'rejected', message: reason.message };
      }
      return { sending, result };
    }
  };
}
