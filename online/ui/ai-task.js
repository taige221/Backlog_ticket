import { stopUnconfirmed } from './errors.js';

export function waitForQueue(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function stop() { clearTimeout(timer); reject(signal.reason); }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 2500);
    signal.addEventListener('abort', stop, { once: true });
  });
}

// All queued model requests share the same preflight, post-queue check and
// cancellation semantics. The caller owns the version check for its input.
export function queuedTask({ lifetime, send, cancelJob }) {
  return async function run(action, input, { signal, onQueue, beforeSend, onText } = {}) {
    const stop = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    stop.throwIfAborted();
    const job = crypto.randomUUID();
    const ticket = { action, job };
    if (action === 'generate' && new TextEncoder().encode(JSON.stringify({ job, input })).length > (onText ? 4 : 1) * 1024 * 1024) {
      throw new Error(onText ? '本轮对话和截图合计超过 4 MiB，请减少截图后重试。' :
        '本轮生成资料合计超过 1 MiB，请减少关联票或补充资料后重试。');
    }
    let phase = 'checking';
    try {
      if (beforeSend) await beforeSend();
      phase = 'queueing';
      for (;;) {
        const result = await send('queue', ticket, stop);
        phase = 'reserved';
        if (result.ready) break;
        onQueue?.(result.position);
        await waitForQueue(stop);
      }
      // The queue may have waited while a different tab changed the thread.
      // No text or image data has left the browser at this point.
      if (beforeSend) await beforeSend();
      phase = 'sending';
      return await send(action, { job, input }, stop, undefined, onText);
    } catch (error) {
      // Preserve the original error code. Before dispatch, the model has
      // seen no input, so a queue or draft failure cannot be an image failure.
      if (phase !== 'sending' && !stop.aborted) error.preflight = true;
      if (phase === 'checking') throw error;
      const cancel = () => cancelJob(ticket);
      if (stop.aborted && !lifetime.aborted) {
        // Unlock only after the account slot is free. Only the idempotent
        // cancellation may be retried, never the model request.
        try { await cancel().catch(cancel); }
        catch {
          throw stopUnconfirmed('停止请求未确认。请检查网络，已发出的模型请求可能仍会计费。');
        }
      } else if (phase !== 'queueing' || !error.status) {
        cancel().catch(() => {});
      }
      throw error;
    }
  };
}
