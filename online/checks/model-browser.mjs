import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { backlog, origin } from './fixture.mjs';
import { withBrowser } from './browser-fixture.mjs';

const architecture = { input_modalities: ['text'], output_modalities: ['text'] };
const models = [
  { id: 'sample/text', name: 'Text only', architecture },
  { id: '~sample/latest', name: 'Sample: Latest', architecture },
  { id: 'sample/reranker', name: 'Reranker', architecture, supported_parameters: ['tools'] },
  { id: 'openrouter/free', name: 'Free', architecture, supported_parameters: ['tools'] },
  { id: 'sample/media', name: 'Media', architecture: { ...architecture, output_modalities: ['text', 'image'] },
    supported_parameters: ['tools'] },
  { id: 'sample/tools', name: 'Tools', architecture: { ...architecture, input_modalities: ['text', 'image'] }, supported_parameters: ['tools'],
    reasoning: { supported_efforts: ['low', 'high'] } },
  { id: 'another/long', name: 'Long model name '.repeat(7), architecture,
    reasoning: { supported_efforts: ['medium', 'none'] } },
];
await withBrowser({ models, source: true }, async ({ f, p, go, ready, L, val, login, layout }) => {
  const selected = () => L('find-model').getAttribute('title');
  const matches = L('model-matches');
  const recent = () => matches.locator(':scope > button').evaluateAll(nodes => nodes.map(n => n.value));
  const choose = async id => {
    await go('find-model');
    await L('model-query').fill(id);
    await matches.locator('button[value="' + id + '"]').click();
  };
  assert.equal(await selected(), 'sample/text');
  assert.equal(await L('model-effort').isDisabled(), true);
  await go('find-model');
  assert.equal(await matches.locator('details').count(), 2);
  assert.equal(await matches.locator('details[open]').count(), 0);
  await matches.locator('summary').filter({ hasText: 'Sample' }).click();
  await matches.locator('button[value="~sample/latest"]').waitFor();
  assert.equal(await matches.getByRole('button').count(), 3);
  for (const term of ['sample/media', 'rerank', 'openrouter/free']) {
    await L('model-query').fill(term);
    assert.equal(await matches.innerText(), '没有匹配的模型');
  }
  await L('model-query').fill('SAMPLE/TOOL');
  await L('model-query').press('Enter');
  assert.equal(await selected(), 'sample/tools');
  assert.deepEqual(await L('model-effort').locator('option').allTextContents(), ['默认', '低', '高']);
  await L('model-effort').selectOption('high');
  await choose('another/long');
  assert.equal(await val('model-effort'), 'auto');
  await L('model-effort').selectOption('none');
  for (const width of [1350, 1024, 390]) {
    await p.setViewportSize({ width, height: 800 });
    await layout();
    assert.ok(await p.locator('.generation-options').evaluate(node => node.scrollWidth <= node.clientWidth));
  }
  await p.setViewportSize({ width: 1350, height: 800 });
  await L('investigation-mode').selectOption('manual');
  assert.equal(await L('generate').isDisabled(), true);
  assert.match(await L('model-hint').innerText(), /不支持源码调查/);
  await go('find-model');
  assert.deepEqual(await recent(), []);
  await matches.locator('summary').click();
  await matches.locator('button').waitFor();
  assert.equal(await L('model-matches').getByRole('button').count(), 1);
  await L('model-matches').getByRole('button').click();
  assert.equal(await val('model-effort'), 'high');
  await L('investigation-mode').selectOption('off');
  await p.reload();
  await ready();
  assert.equal(await selected(), 'sample/tools');
  assert.equal(await val('model-effort'), 'high');
  const body = 'export const visible = true;', digest = createHash('sha256').update(body).digest('hex');
  await syncRepositories(f.db, 'alpha', [{ id: 'web', label: '界面', purpose: '显示',
    sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64), daily: true, files: [{ path: 'src/List.ts', digest, body }] }]);
  await f.db.prepare("INSERT INTO source_grants VALUES('staging',?,?,'1','alpha','web')").bind(backlog, origin).run();
  f.provider.overrides.set('model', () => Response.json({ choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: '{"repositories":[]}' } },
  ] }));
  await L('issue-type').selectOption('1');
  await L('request').fill('测试自动选择源码仓库');
  await L('investigation-mode').selectOption('auto');
  await L('repository-list').waitFor();
  await go('generate');
  assert.equal(await val('investigation-mode'), 'manual');
  assert.deepEqual(f.provider.modelCalls.map(c => [c.model, c.reasoning]), [
    ['sample/tools', { effort: 'high', exclude: true }],
  ]);
  f.provider.overrides.delete('model');
  await L('investigation-mode').selectOption('off');
  await L('request').fill('测试普通起票');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await L('file-input').setInputFiles({ name: 'example.png', mimeType: 'image/png', buffer: png });
  await go('generate');
  assert.deepEqual(f.provider.modelCalls.slice(1).map(c => [c.model, c.reasoning]), [
    ['sample/vision', { enabled: false }], ['sample/tools', { effort: 'high', exclude: true }],
  ]);
  await go('find-model');
  assert.deepEqual(await recent(), ['sample/tools']);
  await L('close-model-search').click();
  await choose('another/long');
  assert.equal(await val('model-effort'), 'none');
  await p.reload();
  await ready();
  assert.equal(await selected(), 'another/long');
  await go('find-model');
  assert.deepEqual(await recent(), ['sample/tools']);
  await p.setViewportSize({ width: 390, height: 800 });
  assert.ok(await L('model-query').isVisible());
  await layout();
  await matches.locator(':scope > button').click();
  await p.setViewportSize({ width: 1350, height: 800 });
  assert.equal(await selected(), 'sample/tools');
  assert.equal(await val('model-effort'), 'high');
  await L('logout').click();
  await p.locator('.login-action').waitFor();
  await login(2);
  assert.equal(await selected(), 'sample/text');
  await go('find-model');
  assert.deepEqual(await recent(), []);
  await L('close-model-search').click();
  await choose('sample/tools');
  assert.equal(await val('model-effort'), 'auto');
  console.log('PASS searchable model list, reasoning options, isolation, image analysis and source capability');
});

const choices = Array.from({ length: 6 }, (_, i) => ({ id: 'chat/model-' + i, architecture,
  supported_parameters: i % 2 ? ['tools'] : [] }));
await withBrowser({ models: choices, source: true }, async ({ p, L, go, val, ready }) => {
  const recent = () => L('model-matches').locator(':scope > button').evaluateAll(nodes => nodes.map(n => n.value));
  for (const i of [0, 1, 2, 3, 4, 5, 3]) {
    await go('find-model');
    await L('model-query').fill(choices[i].id);
    await L('model-query').press('Enter');
    await L('request').fill('生成测试工单');
    await go('generate');
    assert.ok(await val('draft-body'));
    await go('new-draft');
  }
  await p.reload();
  await ready();
  await go('find-model');
  assert.deepEqual(await recent(), [3, 5, 4, 2, 1].map(i => choices[i].id));
  await L('close-model-search').click();
  await L('investigation-mode').selectOption('auto');
  await go('find-model');
  assert.deepEqual(await recent(), [3, 5, 1].map(i => choices[i].id));
  console.log('PASS five distinct recent models, most recent first and filtered by investigation support');
});

await withBrowser({}, async ({ f, L, go, val }) => {
  await L('draft-title').fill('保留标题');
  await L('draft-body').fill('保留原文');
  await L('mode').selectOption('draft');
  await L('request').fill('核对导出功能');
  for (const [reply, expected] of [
    [() => new Response(null, { status: 524 }), /模型响应超时/],
    [() => Response.json({ choices: [{ finish_reason: 'length' }] }), /输出达到上限/],
    [() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'private' } }] }), /草稿格式不符合要求/],
    [() => Response.json({ error: { message: 'private' } }), /模型服务未返回可用的正文/],
  ]) {
    const before = f.provider.modelCalls.length;
    f.provider.overrides.set('model', reply);
    await go('generate');
    const feedback = await L('feedback-text').textContent();
    assert.match(feedback, expected);
    assert.doesNotMatch(feedback, /private/);
    assert.equal(await val('draft-title'), '保留标题');
    assert.equal(await val('draft-body'), '保留原文');
    assert.equal(f.provider.modelCalls.length, before + 1);
  }
  console.log('PASS distinguish timeout, truncation, bad draft format and provider failure without replacing a draft or retrying');
});
