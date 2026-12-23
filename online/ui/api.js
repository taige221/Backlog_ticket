import { editorDraft } from '../../src/core/editor-draft.js';
import { aiLimits } from '../ai-limits.js';
import { imageCopy } from './image.js';

const messages = {
  400: '请检查输入内容、关联票号、图片或模板。',
  401: '登录已失效，请重新登录。',
  403: '当前账号无权读取此项目或关联工单。',
  404: '找不到请求的项目或资料。',
  409: '当前登录账号已改变，请刷新权限。',
  413: '内容过长，请缩短资料或选择较小的图片。',
  429: '已有任务正在处理，或已达到调用上限。请稍后再试。',
  502: '模型未返回有效的结果。原稿已保留，请核对后再试。',
  503: '服务暂不可用，请稍后刷新权限。',
  504: '模型响应超时，可能已产生用量。未自动重试。',
};

export async function request(path, { partition, body, signal, timeout = 20000 } = {}) {
  const headers = {};
  if (partition) headers['X-Ticket-Partition'] = partition;
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['X-Ticket-Action'] = 'draft';
    if (path.endsWith('/generate')) headers['X-Ticket-Editor'] = '1';
  }
  const deadline = AbortSignal.timeout(timeout);
  try {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
      cache: 'no-store', redirect: 'error', mode: 'same-origin', referrerPolicy: 'same-origin',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!res.ok) throw Object.assign(new Error(messages[res.status] || '请求失败，请稍后再试。'), { status: res.status });
    return body?.kind === 'attachment' ? await res.blob() : await res.json();
  } catch (error) {
    if (signal?.aborted || error.status) throw error;
    throw new Error('连接中断或等待超时，结果尚未确认。请保留原稿，系统不会自动重试。');
  }
}

function wait(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function stop() { clearTimeout(timer); reject(signal.reason); }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 2500);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function client(project, partition, lifetime, invalidate) {
  const path = '/api/projects/' + encodeURIComponent(project.id) + '/';
  async function send(operation, body, signal = lifetime) {
    try {
      return await request(path + operation, { partition, body, signal,
        timeout: aiLimits[operation]?.browserMs ?? 22_000 });
    } catch (error) {
      if (!lifetime.aborted && [401, 409].includes(error.status)) invalidate(error.status);
      throw error;
    }
  }
  async function run(action, input, { signal, onQueue } = {}) {
    const stop = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    stop.throwIfAborted();
    const job = crypto.randomUUID();
    const ticket = { action, job };
    let complete = false;
    try {
      for (;;) {
        const result = await send('queue', ticket, stop);
        if (result.ready) break;
        onQueue?.(result.position);
        await wait(stop);
      }
      const value = await send(action, { job, input }, stop);
      complete = true;
      return value;
    } finally {
      // A best-effort cancellation cannot release an in-flight upstream call.
      if (!complete) request(path + 'cancel', { partition, body: ticket, timeout: 6000 }).catch(() => {});
    }
  }
  return {
    fields: () => send('fields'),
    reference: (input, signal, extra) => send('reference', { input, kind: 'issue', ...extra }, signal),
    async generate(body, options) {
      const { input, finish } = editorDraft(body, options?.delivery);
      const result = await run('generate', input, options);
      try { return finish(result); }
      catch { throw new Error(messages[502]); }
    },
    analyze: async (file, options) => run('analyze', await imageCopy(file), options),
  };
}
