import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directory, refreshCatalog, withCatalog } from '../worker/model-catalog.js';
import { digest } from '../worker/cookies.js';
import { fixture, origin } from './fixture.mjs';

const text = { input_modalities: ['text'], output_modalities: ['text'] };
const models = [
  { id: 'sample/image', architecture: { ...text, output_modalities: ['image', 'text'] }, supported_parameters: ['tools'] },
  { id: 'sample/another', name: 'Another', architecture: text, supported_parameters: ['tools', 'response_format'],
    reasoning: { mandatory: true, supported_efforts: ['high', 'none', 'low', 'invalid'] },
    top_provider: { max_completion_tokens: 4096 }, description: 'never-visible' },
  { id: 'sample/text', architecture: text, supported_parameters: [] },
];

test('accepts multimodal input but requires text input support and exclusively text output', () => {
  const model = (id, inputs, outputs) => ({ id, architecture: { input_modalities: inputs, output_modalities: outputs } });
  assert.deepEqual(directory([
    model('chat', ['text', 'image', 'file'], ['text']),
    model('audio', ['text'], ['text', 'audio']),
    model('video', ['text'], ['video', 'text']),
    model('transcription', ['audio'], ['text']),
    model('unknown', ['text'], []),
    model('malformed', ['text'], 'text'),
  ]).map(m => m.id), ['chat']);
});

test('the directory projects text models, tool support and known effort levels only', () => {
  const list = directory([...models, ...models, null, { id: 'https://elsewhere.invalid/', architecture: text },
    { id: 'test/only-image', architecture: { ...text, output_modalities: ['image'] } },
    { id: 'test/text:batch', architecture: text }, { id: '~z/latest', architecture: text, reasoning: { supported_efforts: null } }]);
  assert.deepEqual(list.slice(0, -1), [
    { id: 'sample/another', name: 'Another', tools: true, json: true, efforts: ['low', 'high'], maxTokens: 4096 },
    { id: 'sample/text', name: 'sample/text', tools: false, efforts: [] },
  ]);
  assert.deepEqual(list.at(-1).efforts, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.throws(() => directory({}));
});

test('only an authenticated member loads the provider directory and a new key cannot use its cache', async t => {
  const f = await fixture({ model: true, models });
  t.after(() => f.mf.dispose());
  assert.equal((await f.request('/api/session')).status, 401);
  assert.equal(f.provider.calls.length, 0);
  const cookie = await f.login();
  const caps = async () => (await (await f.request('/api/session', cookie)).json()).capabilities;
  assert.deepEqual((await caps()).models, directory(models).reverse());
  assert.equal((await caps()).models.length, 2);
  assert.equal(f.provider.calls.filter(s => s === 'models').length, 1);
  const row = await f.db.prepare('SELECT * FROM model_catalog').first();
  assert.doesNotMatch(JSON.stringify(row), /synthetic-model|never-visible|fixture-access/);
  const env = { ...f.bindings, DB: f.db };
  assert.equal((await withCatalog({ ...env, MODEL_API_KEY: 'rotated' })).models, undefined);
  const oldScope = await digest(JSON.stringify([env.TICKET_ENV, env.PUBLIC_ORIGIN, env.MODEL_API_KEY]));
  await f.db.prepare('UPDATE model_catalog SET scope=?, models=?').bind(oldScope, '[{"id":"sample/image"}]').run();
  assert.equal((await withCatalog(env)).models, undefined);
  assert.deepEqual((await caps()).models, directory(models).reverse());
  await refreshCatalog(env, async () => Response.json({ data: [] }));
  assert.equal((await caps()).ai, false);
  await f.db.prepare('UPDATE model_catalog SET updated=0').run();
  f.provider.overrides.set('models', () => new Response(null, { status: 503 }));
  const fallback = await caps();
  assert.deepEqual(fallback.models, [{ id: 'sample/text', name: 'sample/text' }]);
  assert.equal(fallback.catalogUnavailable, true);
});

test('ordinary drafts use the selected model and effort, rejected choices never claim a model call', async t => {
  const f = await fixture({ model: true, models });
  t.after(() => f.mf.dispose());
  const cookie = await f.login();
  const { partition } = await (await f.request('/api/session', cookie)).json();
  const post = (op, body) => f.request('/api/projects/alpha/' + op, cookie, {
    method: 'POST', body: JSON.stringify(body), headers: { Origin: origin, 'Content-Type': 'application/json',
      'X-Ticket-Action': 'draft', 'X-Ticket-Partition': partition, 'X-Ticket-Client': '3' },
  });
  const job = crypto.randomUUID();
  const input = { mode: 'draft', request: '导出为空', language: 'zh-CN', format: 'markdown', issueType: '问题',
    template: '', model: 'sample/another', reasoningEffort: 'high' };
  assert.equal((await post('queue', { job, action: 'generate' })).status, 200);
  for (const invalid of [{ model: 'sample/image', reasoningEffort: 'auto' },
    { model: 'forged/other' }, { model: 'sample/text' }, { reasoningEffort: 'none' },
    { reasoningEffort: ['high'] }, { reasoningEffort: 'medium' }, { reasoning: { enabled: true } }]) {
    assert.equal((await post('generate', { job, input: { ...input, ...invalid } })).status, 400);
  }
  assert.equal(f.provider.modelCalls.length, 0);
  assert.equal(await f.db.prepare('SELECT count(*) n FROM ai_daily').first('n'), 0);
  assert.equal((await post('generate', { job, input })).status, 200);
  const [wire] = f.provider.modelCalls;
  assert.equal(wire.model, input.model);
  assert.deepEqual(wire.reasoning, { effort: 'high', exclude: true });
  assert.deepEqual(wire.response_format, { type: 'json_object' });
  assert.equal(wire.max_tokens, 4096);
  assert.doesNotMatch(JSON.stringify(wire.messages), /sample\/another|reasoningEffort/);
});
