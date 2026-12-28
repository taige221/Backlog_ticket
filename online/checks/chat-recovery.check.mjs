import { test } from 'node:test';
import assert from 'node:assert/strict';
import { investigateConversation, restoreConversation } from '../ui/investigation.js';

function interrupted(status) {
  const events = [];
  const thread = { id: 'chat', stamp: 'v1', messages: [] };
  const args = {
    thread, task: new AbortController().signal, images: [],
    store: {
      threadRun: async () => ({ id: 'run', stamp: 'v1', format: 'markdown', language: 'zh-CN' }),
      checkThread: async () => events.push('check'),
      checkThreadRun: async () => events.push('check run'),
      stopThreadRun: async (threadId, id) => events.push(['stopping', threadId, id]),
      forgetThreadRun: async (threadId, id) => events.push(['clear', threadId, id]),
    },
    api: {
      investigate: async ({ op, id }) => { events.push(op); return { id, status }; },
      closeConversationInvestigation: async (id, complete) => events.push(['close', id, complete]),
    },
    save: async () => events.push('append'),
  };
  return { args, events };
}

test('recovery shows a previous answer even if the old ticket auditor flagged its conditions', async () => {
  const { args } = interrupted('done');
  const text = '按钮可见但禁用，其他手续尚未核实。';
  const warning = '待人工核对。触发条件尚未核实，请检查各场景下的实际行为。';
  args.api.investigate = async ({ id }) => ({ id, status: 'done', needsReview: true, message: warning,
    repositories: [{ label: '前端' }], result: { summary: '展示权限', description: text, unknowns: [] } });
  let saved;
  await restoreConversation({ ...args, save: value => { saved = value; } });
  assert.equal(saved.text, text);
  assert.equal(saved.warning, warning);
});

test('a lost chat acknowledgement only retries cleanup and cannot duplicate a message', async () => {
  const { args, events } = interrupted('done');
  args.thread.messages.push({ kind: 'investigation', runId: 'run', text: '已保存' });
  const close = args.api.closeConversationInvestigation;
  args.api.closeConversationInvestigation = async () => { throw new Error('offline'); };
  await restoreConversation(args);
  assert.deepEqual(events, ['check']);
  args.api.closeConversationInvestigation = close;
  await restoreConversation(args);
  assert.deepEqual(events, ['check', 'check', ['close', 'run', true], ['clear', 'chat', 'run']]);
});

test('an old chat checkpoint does not overwrite later edits or start another model step', async () => {
  const { args, events } = interrupted('done');
  args.thread.stamp = 'v2';
  await assert.rejects(restoreConversation(args), /对话已经变更/);
  assert.deepEqual(events, ['status', ['clear', 'chat', 'run']]);
  for (const status of ['ready', 'waiting', 'running']) {
    const pending = interrupted(status);
    await restoreConversation(pending.args);
    assert.deepEqual(pending.events, ['status']);
  }
});

test('reading an interrupted job never stops another tab, explicit cancellation clears only after confirmation', async () => {
  for (const status of ['unknown', 'ready', 'waiting', 'running']) {
    const { args, events } = interrupted(status);
    assert.ok((await restoreConversation(args)).pending);
    assert.ok((await restoreConversation({ ...args, confirmStop: () => false })).pending);
    assert.deepEqual(events, ['status', 'status', 'check run']);
    await restoreConversation({ ...args, confirmStop: () => true });
    assert.deepEqual(events.slice(3), ['status', 'check run', ['stopping', 'chat', 'run'], ['close', 'run', false], ['clear', 'chat', 'run']]);
  }
});

test('lost cancellation response retains the recovery marker', async () => {
  const { args, events } = interrupted('waiting');
  args.api.closeConversationInvestigation = async () => { throw new Error('offline'); };
  await assert.rejects(restoreConversation({ ...args, confirmStop: () => true }), { code: 'STOP_UNCONFIRMED' });
  assert.deepEqual(events, ['status', 'check run', ['stopping', 'chat', 'run']]);
});

test('a locally saved result can retire its marker after the Worker has expired the acknowledgement', async () => {
  const { args, events } = interrupted('expired');
  args.thread.messages.push({ kind: 'investigation', runId: 'run', text: '已保存' });
  args.api.closeConversationInvestigation = async () => { throw Object.assign(new Error(), { status: 400 }); };
  await restoreConversation(args);
  assert.deepEqual(events, ['check', 'status', ['clear', 'chat', 'run']]);
});

test('an ambiguous acknowledgement failure never clears a live or unrelated checkpoint', async () => {
  for (const state of [{ id: 'run', status: 'done' }, { id: 'other', status: 'expired' }]) {
    const { args, events } = interrupted('done');
    args.thread.messages.push({ kind: 'investigation', runId: 'run', text: '已保存' });
    args.api.closeConversationInvestigation = async () => { throw Object.assign(new Error(), { status: 400 }); };
    args.api.investigate = async ({ op }) => { events.push(op); return state; };
    assert.ok((await restoreConversation(args)).pending);
    assert.deepEqual(events, ['check', 'status']);
  }
});

test('a peer stopping the investigation during recovery prevents appending its late result', async () => {
  const { args, events } = interrupted('done');
  args.api.investigate = async ({ id }) => {
    args.store.checkThreadRun = async () => { throw new Error('此调查已被停止'); };
    return { id, status: 'done', repositories: [{ label: '前端' }],
      result: { summary: '数据不完整', description: '只导出了第一页。', unknowns: [] } };
  };
  await assert.rejects(restoreConversation(args), /此调查已被停止/);
  assert.deepEqual(events, []);
});

test('cancellation starts before a slow local write finishes, but cleanup waits for the marker', async () => {
  const { args, events } = interrupted('running');
  const write = Promise.withResolvers();
  args.store.stopThreadRun = async () => {
    await write.promise;
    events.push('stored');
  };
  const stopping = restoreConversation({ ...args, confirmStop: () => true });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['status', 'check run', ['close', 'run', false]]);
  } finally {
    write.resolve();
    await stopping;
  }
  assert.deepEqual(events.slice(3), ['stored', ['clear', 'chat', 'run']]);
});

test('stopping recovery during the final version check does not append or acknowledge the result', async () => {
  const { args, events } = interrupted('done');
  const controller = new AbortController();
  args.api.investigate = async ({ id, op }) => {
    events.push(op);
    return { id, status: 'done', repositories: [{ label: '前端' }],
      result: { summary: '数据不完整', description: '只导出了第一页。', unknowns: [] } };
  };
  args.store.checkThreadRun = async () => controller.abort();
  await assert.rejects(restoreConversation({ ...args, task: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(events, ['status']);
});

test('interrupting a cancellation retry keeps the stop marker and never fetches a model result', async () => {
  const { args, events } = interrupted('done');
  const controller = new AbortController();
  args.store.threadRun = async () => ({ id: 'run', stopping: true });
  args.api.closeConversationInvestigation = async (id, complete, signal) => {
    events.push(['close', id, complete]);
    controller.abort();
    signal.throwIfAborted();
  };
  await assert.rejects(restoreConversation({ ...args, task: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(events, [['stopping', 'chat', 'run'], ['close', 'run', false]]);
});

test('a local write failure does not block an explicit stop from reaching the Worker', async () => {
  const { args, events } = interrupted('running');
  args.store.stopThreadRun = async () => { throw new Error('本机存储空间不足'); };
  await restoreConversation({ ...args, confirmStop: () => true });
  assert.deepEqual(events, ['status', 'check run', ['close', 'run', false], ['clear', 'chat', 'run']]);
});

function activeChat() {
  const { args, events } = interrupted('ready');
  const controller = new AbortController();
  let handle;
  Object.assign(args, {
    task: controller.signal, selection: { mode: 'auto' }, notify() {},
    body: { mode: 'conversation', messages: [{ role: 'user', text: '为什么？' }] },
  });
  Object.assign(args.store, {
    beginThreadRun: async (thread, run) => { handle = { ...run, stamp: thread.stamp }; },
    threadRun: async () => handle,
    checkThreadRun: async (_, id) => assert.equal(handle.id, id),
    stopThreadRun: async (_, id) => { if (handle?.id === id) handle.stopping = true; },
    forgetThreadRun: async (_, id) => { if (handle?.id === id) handle = undefined; },
  });
  return { args, events, controller };
}

test('stopping an active chat offline retains a retryable cancellation without resuming paid work', async () => {
  const { args, events, controller } = activeChat();
  args.api.investigate = async ({ op, id }) => {
    events.push(op);
    if (op === 'start') return { id, status: 'ready', version: 1 };
    controller.abort();
    throw controller.signal.reason;
  };
  const cancel = args.api.closeConversationInvestigation;
  args.api.closeConversationInvestigation = async () => { throw new Error('offline'); };
  await assert.rejects(investigateConversation(args), { code: 'STOP_UNCONFIRMED' });
  const run = await args.store.threadRun();
  assert.equal(run?.stopping, true);
  args.api.closeConversationInvestigation = cancel;
  await restoreConversation({ ...args, task: new AbortController().signal });
  assert.deepEqual(events, ['start', 'step', ['close', run.id, false]]);
  assert.equal(await args.store.threadRun(), undefined);
});

test('a lost step and a temporary status outage do not cancel a completed chat investigation', async () => {
  const { args, events } = activeChat();
  args.api.investigate = async ({ op, id }) => {
    events.push(op);
    if (op === 'start') return { id, status: 'ready', version: 1 };
    if (op === 'step') throw Object.assign(new Error('offline'), { code: 'RESULT_UNKNOWN' });
    throw Object.assign(new Error('unavailable'), { status: 503, code: 'REQUEST_FAILED' });
  };
  await assert.rejects(investigateConversation(args), /unavailable/);
  assert.deepEqual(events, ['start', 'step', 'status']);
  const run = await args.store.threadRun();
  assert.ok(run);
  args.api.investigate = async ({ id, op }) => {
    assert.equal(op, 'status');
    return { id, status: 'done', repositories: [{ label: '前端' }],
      result: { summary: '数据不完整', description: '只导出了第一页。', unknowns: [] } };
  };
  await restoreConversation(args);
  assert.deepEqual(events.slice(3), ['append', ['close', run.id, true]]);
  assert.equal(await args.store.threadRun(), undefined);
});
