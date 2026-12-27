import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queuedTask } from '../ui/ai-task.js';
import { workbenchError } from '../ui/errors.js';

// The same rejection before and after a reservation has different cleanup
// requirements. Only an actual dispatch can be an image recognition failure.
for (const [failure, code, status, expected] of [
  ['first check', 'DRAFT_CONFLICT', undefined, ['first check']],
  ['queue', 'REQUEST_FAILED', 429, ['first check', 'queue']],
  ['queue', 'RESULT_UNKNOWN', undefined, ['first check', 'queue', 'cancel']],
  ['second check', 'RECEIPT_LOCKED', undefined, ['first check', 'queue', 'second check', 'cancel']],
  ['analyze', 'REQUEST_FAILED', 502, ['first check', 'queue', 'second check', 'analyze', 'cancel']],
]) {
  test(`image task preserves the reason and releases only a possible slot on ${failure} (${code})`, async () => {
    const events = [];
    let job;
    const visit = stage => {
      events.push(stage);
      if (stage === failure) throw workbenchError(code, stage, { status });
    };
    const run = queuedTask({
      lifetime: new AbortController().signal,
      async send(action, ticket) {
        job = ticket.job;
        visit(action);
        return { ready: true };
      },
      async cancelJob(ticket) { events.push(ticket.job === job ? 'cancel' : 'wrong job'); },
    });
    await assert.rejects(run('analyze', {}, {
      beforeSend: () => visit(job ? 'second check' : 'first check'),
    }), error => {
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(!!error.preflight, failure !== 'analyze');
      return true;
    });
    assert.deepEqual(events, expected);
  });
}
