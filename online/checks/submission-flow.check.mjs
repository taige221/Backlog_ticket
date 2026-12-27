import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submissionFlow } from '../ui/submission-flow.js';
import { matchesAttempt, matchesLegacyReceipt, receiptPhase } from '../ui/receipt-state.js';
import { comparisonNote } from '../ui/receipt-recovery.js';
import { conflict, locked } from '../ui/database.js';

test('persisted receipt flags have an unambiguous precedence and never authorize a different token', () => {
  const pending = { state: 'pending', token: 'a' };
  for (const [row, phase] of [
    [undefined, 'idle'], [pending, 'pending'], [{ ...pending, preparing: true }, 'preparing'],
    [{ ...pending, preparing: true, cancelling: true }, 'cancelling'],
    [{ ...pending, state: 'created', cancelling: true }, 'created'], [{ state: 'future' }, 'unknown'],
  ]) {
    assert.equal(receiptPhase(row), phase);
    assert.equal(matchesAttempt(row, 'a'), phase === 'pending');
    assert.equal(matchesAttempt(row, 'b'), false);
  }
  assert.equal(matchesAttempt({ state: 'pending' }, undefined), false);
  assert.throws(() => conflict(), { code: 'DRAFT_CONFLICT' });
  assert.throws(() => locked(), { code: 'RECEIPT_LOCKED' });
});

test('a legacy receipt is inspectable by timestamp but cannot finish a submission without a bound token', () => {
  const old = { state: 'pending', at: 1200 };
  assert.equal(matchesLegacyReceipt(old, old.at), true);
  assert.equal(matchesLegacyReceipt({ state: 'pending' }, undefined), true);
  assert.equal(matchesAttempt(old, undefined), false);
  assert.equal(matchesLegacyReceipt(old, 1300), false);
  for (const change of [{ token: 'new' }, { state: 'created' }, { preparing: true }, { cancelling: true }]) {
    assert.equal(matchesLegacyReceipt({ ...old, ...change }, old.at), false);
  }
});

test('manual recovery distinguishes a mismatch from an unavailable comparison', () => {
  const { text, warning } = comparisonNote({ creator: true, time: null, summary: false, description: true });
  assert.equal(warning, true);
  assert.equal(text, '请检查以下差异：标题。缺少原始记录，无法比对：创建时间、附件');
});

function preview({ files = [], create, upload, reserve } = {}) {
  const trace = [];
  const send = submissionFlow({
    store: {
      checkDraft: async () => trace.push('check'),
      beginSubmission: async () => trace.push('begin'),
      endPreparation: async () => trace.push('activate'),
    },
    api: {
      async status(body) {
        trace.push(body.reserve ? 'reserve' : 'inspect');
        return body.reserve ? reserve ? reserve() : { state: 'reserved' } : { state: 'preview', uploaded: 1 };
      },
      async upload(token, i) { trace.push('upload ' + i); return upload(i); },
      async create() { trace.push('create'); return create(); },
    },
    signal: new AbortController().signal, guardSubmission: action => action(),
    cancelPreparation: async () => trace.push('cancel'), publish() {},
  })({
    record: { rootId: 'root' }, request: {}, files, unchanged() {}, progress() {},
    response: { token: 'a', state: 'preview', uploaded: 0, content: {} },
  });
  return { send, trace };
}

test('only an explicit non-send unlocks creation, an old or unknown 422 stays protected', async () => {
  for (const outcome of [undefined, 'not_sent']) {
    const { send, trace } = preview({ create() { throw Object.assign(new Error('e'), { status: 422, outcome }); } });
    const first = send();
    await assert.rejects(send(), { code: 'SUBMISSION_LOCKED' });
    const { result, sending } = await first;
    assert.equal(result?.state, outcome ? 'rejected' : undefined);
    assert.equal(sending.state, 'pending');
    await assert.rejects(send(), { code: 'SUBMISSION_LOCKED' });
    assert.deepEqual(trace, ['check', 'begin', 'reserve', 'activate', 'create']);
  }
});

test('lost upload response resumes from the server offset and sends once', async () => {
  const { send, trace } = preview({
    files: [{ name: '1.png' }, { name: '2.png' }],
    upload(i) {
      if (i === 0) throw new Error('offline');
      return { state: 'preview', uploaded: i + 1 };
    },
    create: () => ({ state: 'created' }),
  });
  await assert.rejects(send(), /offline/);
  assert.equal((await send()).result.state, 'created');
  assert.deepEqual(trace, ['check', 'upload 0', 'check', 'inspect', 'upload 1', 'begin', 'reserve', 'activate', 'create']);
});

test('a lost reservation is cancelled and the preview cannot be reactivated', async () => {
  const { send, trace } = preview({ reserve() { throw new Error('offline'); } });
  await assert.rejects(send(), /offline/);
  await assert.rejects(send(), { code: 'SUBMISSION_LOCKED' });
  assert.deepEqual(trace, ['check', 'begin', 'reserve', 'cancel']);
});
