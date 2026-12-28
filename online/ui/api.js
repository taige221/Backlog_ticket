import { workbenchError } from './errors.js';
import { queuedTask } from './ai-task.js';
import { editorDraft } from '../../src/core/editor-draft.js';
import { aiClientVersion, aiLimits, conversationLimits } from '../ai-limits.js';
import { imageCopy } from './image.js';

const messages = {
  400: '请检查输入内容、关联票号、图片或模板。模型或思考档位有变时，请刷新后重新选择。',
  401: '登录已失效，请重新登录。',
  403: '当前账号无权读取此项目或关联工单。',
  404: '找不到请求的项目或资料。',
  409: '当前登录账号已改变，请刷新权限。',
  412: '工作台已升级，请先保留未保存的内容，再刷新页面核对草稿。',
  413: '内容过长，请缩短资料或选择较小的图片。',
  429: '已有任务正在处理，或已达到调用上限。请稍后再试。',
  502: '模型未返回有效的结果。原稿已保留，请核对后再试。',
  503: '服务暂不可用，请稍后刷新权限。',
  504: '模型响应超时，可能已产生用量。未自动重试。',
};

const generationFailures = {
  conversation_format: 'AI 未返回有效的对话内容。消息已保留，请重试或切换模型。',
  truncated: '模型输出达到上限，草稿不完整。原稿已保留，请降低思考强度或精简资料后重试。',
  draft_format: '已收到模型回复，但草稿格式不符合要求。原稿已保留，可更换模型重试。',
  upstream: '模型服务未返回可用的正文。原稿已保留，请稍后重试或切换模型。',
};

async function readChat(res, onText) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Missing chat result');
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.error) {
          const message = frame.failure === 'truncated' ? '回答达到模型输出上限，请精简提问后重试。' :
            frame.error === 502 ? generationFailures.conversation_format : messages[frame.error];
          throw workbenchError('REQUEST_FAILED', message, { status: frame.error });
        }
        if (frame.result) return frame.result;
        if (typeof frame.delta === 'string') onText(frame.delta);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

export async function request(path, { partition, body, upload, signal, onText, timeout = 20000, keepalive = false } = {}) {
  const headers = onText ? { Accept: 'application/x-ndjson' } : {};
  const chat = ['chat', 'summary', 'conversation'].includes(body?.input?.mode);
  if (partition) headers['X-Ticket-Partition'] = partition;
  if (body) {
    headers['Content-Type'] = upload ? 'application/octet-stream' : 'application/json';
    headers['X-Ticket-Action'] = 'draft';
    if (/\/(queue|generate|analyze|investigate)$/.test(path)) headers['X-Ticket-Client'] = aiClientVersion;
    if (upload) {
      headers['X-Ticket-Preview'] = upload.token;
      headers['X-Ticket-Index'] = String(upload.index);
      headers['X-Ticket-Filename'] = encodeURIComponent(body.name);
    }
    if (!chat && (path.endsWith('/generate') || path.endsWith('/investigate'))) headers['X-Ticket-Editor'] = '1';
  }
  const deadline = AbortSignal.timeout(timeout);
  try {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET', headers, body: upload ? body : body && JSON.stringify(body),
      cache: 'no-store', redirect: 'error', mode: 'same-origin', referrerPolicy: 'same-origin', keepalive,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!res.ok) {
      const submitting = /\/(?:preview|upload|create|status|reconcile)$/.test(path);
      let code = 'REQUEST_FAILED', outcome;
      let message = submitting && res.status === 502 ? 'Backlog 暂时无法返回结果。' : messages[res.status];
      if (chat && res.status === 400) message = '请检查对话内容、模型和调查范围后重试。';
      if (path.endsWith('/generate') && res.status === 502) {
        const result = await res.json().catch(() => null);
        if (chat) message = result?.failure === 'truncated' ?
          '回答达到模型输出上限，请精简提问或降低思考强度后重试。' : generationFailures.conversation_format;
        else if (Object.hasOwn(generationFailures, result?.failure)) message = generationFailures[result.failure];
      }
      if (path.endsWith('/generate') && [504, 524].includes(res.status)) {
        message = chat ? messages[504] : messages[504] + '原稿已保留，可降低思考强度后重试。';
      }
      if (submitting && res.status === 422) {
        const result = await res.json();
        if (typeof result.message !== 'string' || !result.message) throw new Error();
        message = result.message;
        code = result.code || 'SUBMISSION_INVALID';
        if (path.endsWith('/create') && result.outcome === 'not_sent') outcome = result.outcome;
      }
      throw workbenchError(code, message || '请求失败，请稍后再试。', { status: res.status, outcome });
    }
    if (onText && res.headers.get('content-type')?.includes('application/x-ndjson')) return await readChat(res, onText);
    return body?.kind === 'attachment' ? await res.blob() : await res.json();
  } catch (error) {
    if (signal?.aborted || error.status) throw error;
    throw workbenchError('RESULT_UNKNOWN', '连接中断或等待超时，结果尚未确认。' +
      (chat ? '' : '请保留原稿，') + '系统不会自动重试。');
  }
}

export function client(project, partition, lifetime, invalidate) {
  const path = '/api/projects/' + encodeURIComponent(project.id) + '/';
  async function send(operation, body, signal = lifetime, upload, onText) {
    try {
      return await request(path + operation, { partition, body, signal, upload, onText,
        timeout: operation === 'investigate' && body.op === 'step' ? aiLimits.generate.browserMs :
          aiLimits[operation]?.browserMs ?? (upload || operation === 'create' ? 65_000 : 22_000) });
    } catch (error) {
      if (!lifetime.aborted && [401, 409].includes(error.status)) invalidate(error.status);
      throw error;
    }
  }
  const run = queuedTask({ lifetime, send,
    cancelJob: ticket => request(path + 'cancel', { partition, body: ticket, timeout: 3000 }),
  });
  return {
    fields: () => send('fields'),
    investigate: (body, signal, onText) => send('investigate', body, signal ? AbortSignal.any([lifetime, signal]) : lifetime, undefined, onText),
    // A completed run is acknowledged only after the conversation commits.
    // An explicit stop can still release a lease during navigation.
    closeConversationInvestigation: (id, complete, signal) => request(path + 'investigate', {
      partition, body: { op: complete ? 'ack' : 'cancel', id }, signal, timeout: 4000, keepalive: true,
    }),
    preview: body => send('preview', body),
    upload: (token, index, file) => send('upload', file, lifetime, { token, index }),
    create: body => send('create', body),
    status: body => send('status', body),
    releasePreview: (rootId, token) => request(path + 'status', {
      partition, body: { rootId, token, release: true, abandon: true, preparationOnly: true }, timeout: 4000, keepalive: true,
    }),
    acknowledgeSubmission: (rootId, token) => request(path + 'status', {
      partition, body: { rootId, token, acknowledge: true }, timeout: 4000, keepalive: true,
    }),
    reconcile: body => send('reconcile', body),
    reference: (input, signal, extra) => send('reference', { input, kind: 'issue', ...extra }, signal),
    converse: (input, options) => run('generate', input, options),
    async generate(body, options) {
      const { input, finish } = editorDraft(body, options?.delivery);
      const result = await run('generate', input, options);
      // Only an explicit preview opt-in appends the original answer locally.
      // Keep it out of the writing model and validate the assembled body.
      if (options?.conclusion) {
        result.description = withConclusion(result.description, options.conclusion, input.language, input.format);
      }
      try { return finish(result); }
      catch { throw new Error('模型已返回草稿，但未通过模板或文案检查。原稿已保留，请核对模板或更换模型。'); }
    },
    analyze: async (file, options) => run('analyze', await imageCopy(file), options),
  };
}

function withConclusion(description, text, language, format) {
  const label = {
    'zh-CN': '代码调查（静态，未运行验证）',
    ja: 'コード調査（静的調査のみ、動作未検証）',
    en: 'Code investigation (static review only, not runtime-tested)',
  }[language];
  const heading = (format === 'markdown' ? '## ' : format === 'backlog' ? '** ' : '') + label;
  const body = description.includes(text)
    ? (description.includes(label) ? description : description.replace(text, () => label + '\n' + text))
    : description.trimEnd() + '\n\n' + heading + '\n\n' + text;
  if (body.length > conversationLimits.draft) throw new Error('加入调查结论后正文超过 40000 字，请精简后重试。');
  return body;
}
