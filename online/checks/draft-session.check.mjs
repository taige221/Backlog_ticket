import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftSession } from '../ui/draft-session.js';
import { categorySuggestions, prepareEvidence } from '../ui/draft-generation.js';

function fixture(save) {
  const current = { summary: '旧标题', files: ['第一张'] };
  const saved = [];
  const session = draftSession({
    store: { save }, signal: new AbortController().signal,
    getFiles: () => current.files, snapshot: () => ({ summary: current.summary }),
    onSaving() {}, onSaved: clean => saved.push(clean), saveError() {},
  });
  return { current, saved, session };
}

test('a delayed save captures its own files and title but uses the last committed stamp', async () => {
  const writes = [];
  const gate = Promise.withResolvers();
  const { session, current, saved } = fixture(async row => {
    writes.push(row);
    if (writes.length === 1) await gate.promise;
    return { ...row, rootId: 'root', stamp: 'v' + writes.length };
  });
  session.changed(true);
  const first = session.save(true);
  current.summary = '新标题';
  current.files.push('第二张');
  session.changed(true);
  const last = session.save();
  gate.resolve();
  await Promise.all([first, last]);
  assert.deepEqual(saved, [false, true]);
  assert.deepEqual(writes.map(row => [row.stamp, row.data.summary, row.files]), [
    [undefined, '旧标题', ['第一张']], ['v1', '新标题', ['第一张', '第二张']],
  ]);
  assert.equal(session.ticketEdited, true);
  assert.equal(session.dirty, false);
  assert.equal(session.record.stamp, 'v2');
});

test('a staged investigation write can fail and retry without changing the working version', async () => {
  let attempt = 0;
  const { session } = fixture(async (row, options) => {
    assert.equal(row.stamp, 'v1');
    assert.equal(options.investigation, 'run');
    if (++attempt === 1) throw new Error('storage full');
    return { ...row, stamp: 'v2' };
  });
  const before = { rootId: 'root', stamp: 'v1', data: { summary: '旧标题' } };
  session.reset(before);
  const save = () => session.save(true, false, { id: 'run', draft: { summary: '新标题' } });
  await assert.rejects(save(), /storage full/);
  assert.equal(session.record, before);
  await session.save();
  assert.equal(attempt, 1);
  await save();
  assert.equal(session.record.data.summary, '新标题');
  assert.equal(session.record.stamp, 'v2');
});

test('ambiguous categories and removed comment links cannot silently change draft input', () => {
  const categories = [{ name: 'A', id: 1 }, { name: 'B', id: 2 }, { name: 'A', id: 3 }];
  const { categoryOptions, suggestedCategory } = categorySuggestions({ categories }, 100);
  assert.deepEqual(categoryOptions, ['B']);
  assert.equal(suggestedCategory({ category: 'A', summary: '问题' }), undefined);
  const input = { mode: 'draft', request: 'A-1#comment-7' };
  prepareEvidence(input, { sourceFiles: [], documents: [], shots: [], raw: input.request, direct: true,
    references: [{ key: 'A-1', summary: '业务问题' }], sendOriginal: true, material: '' });
  assert.equal(input.request, '');
  assert.equal(input.reference.key, 'A-1');
});

test('organizing an untitled body keeps the report separate from a pasted comment or description', () => {
  const options = { sourceFiles: [], documents: [], shots: [], sendOriginal: true,
    bodyAsReport: true, material: '仅限批量导出' };
  const report = '导出缺少明细';
  const linked = { mode: 'draft', request: report };
  prepareEvidence(linked, { ...options, raw: 'A-1#comment-7', direct: true,
    references: [{ key: 'A-1', summary: '业务问题' }] });
  assert.equal(linked.request, report);
  assert.equal(linked.reference.key, 'A-1');
  assert.equal(linked.material, options.material);

  const plain = { mode: 'draft', request: report };
  prepareEvidence(plain, { ...options, raw: '原始需求', direct: false, references: [] });
  assert.equal(plain.request, report);
  assert.equal(plain.material, '原始需求\n\n仅限批量导出');
});
