import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { withBrowser } from './browser-fixture.mjs';
import { origin, backlog } from './fixture.mjs';
import { concurrency } from '../worker/queue.js';

const path = 'src/Export.ts';
const source = 'export function exportRows() { return visibleRecords; }';
function snapshot(id, label) {
  const body = source + ' // ' + id, digest = createHash('sha256').update(body).digest('hex');
  return { id, label, purpose: '导出', sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64), daily: true,
    files: [{ path, digest, body }] };
}
const respond = (value, tool) => Response.json({
  usage: { total_tokens: 20, cost: 0.001 },
  choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant',
    ...(tool ? { tool_calls: [{ id: tool, type: 'function',
      function: { name: tool, arguments: JSON.stringify(value) } }] } : { content: JSON.stringify(value) }),
  } }],
});
const draft = { summary: '导出数据不完整', description: '导出文件应包含列表中显示的数据。', unknowns: [] };
const rejected = { ...draft, description: '导出文件应包含所有仓库中的全部记录。' };

await withBrowser({ source: true, create: true }, async ({ f, p, L, ready, go, saved, val, layout, dropNextResponse }) => {
  const { db, provider } = f;
  await syncRepositories(db, 'alpha', [
    snapshot('web', '界面'), snapshot('service', '服务'), snapshot('other', '未授权仓库'),
  ]);
  for (const id of ['web', 'service']) {
    await db.prepare("INSERT INTO source_grants VALUES('staging',?,?,'1','alpha',?)").bind(backlog, origin, id).run();
  }
  const operations = [], responses = [], reviews = [];
  let drop, blockCancel = false, choose = false, timeout = false, answer = draft;
  let candidate = draft;
  const endpoint = '/api/projects/alpha/investigate';
  await p.route('**' + endpoint, async route => {
    const body = route.request().postDataJSON();
    operations.push(body);
    if (body.op === 'cancel' && blockCancel) {
      blockCancel = false;
      return route.abort();
    }
    if (body.op === drop) {
      drop = undefined;
      dropNextResponse(endpoint);
    }
    await route.continue();
  });
  p.on('response', async response => {
    if (response.url().endsWith(endpoint)) {
      const text = await response.text().catch(() => '');
      if (text) responses.push(text);
    }
  });
  provider.overrides.set('model', async body => {
    if (timeout) { timeout = false; return new Response(null, { status: 504 }); }
    const system = body.messages[0].content;
    if (system.includes('调查草稿核验')) {
      assert.equal(body.tools, undefined);
      const { lines } = JSON.parse(body.messages.find(m => m.role === 'user').content[0].text);
      const text = lines.find(l => l.field === 'description').text;
      // Observe the actual editor while the provider is still holding its verdict.
      reviews.push({ text, visible: await val('draft-body'), versions: await versions() });
      if (text === rejected.description) return respond({ verdict: 'revise', issues: ['scope'] });
      return respond({ verdict: 'pass', checks: [{ id: lines.find(l => l.field === 'description').id, basis: 'source', refs: [[1, 1]] }] });
    }
    if (system.includes('修订被退回的草稿')) {
      assert.equal(body.tools, undefined);
      return respond(answer);
    }
    if (!body.tools) return respond(choose ? { repositories: [] } : { repositories: ['web'] });
    const results = body.messages.filter(m => m.role === 'tool');
    if (!results.length) return respond({ repository: 'web', query: 'exportRows' }, 'search_code');
    if (results.length === 1) {
      const [hit] = JSON.parse(results[0].content).items;
      assert.equal(hit.fileId, 1);
      return respond({ repository: hit.repository, fileId: hit.fileId }, 'read_file');
    }
    assert.match(JSON.parse(results[1].content).text, /^1: export function exportRows/);
    return respond(candidate);
  });
  const select = async (mode = 'manual') => {
    await L('investigation-mode').selectOption(mode);
    await L('repository-list').waitFor();
  };
  const web = L('repository-list').getByRole('checkbox', { name: /界面/ });
  const start = () => operations.findLast(op => op.op === 'start');
  const status = () => db.prepare('SELECT status, data IS NULL AS cleared FROM investigations WHERE id=?')
    .bind(start().id).first();
  const prepare = async () => {
    await L('issue-type').selectOption('1');
    await L('request').fill('导出文件中缺少当前显示的记录');
  };
  const versions = () => L('version').locator('option[value]:not([value=""])').count();
  await prepare();
  assert.equal(await val('investigation-mode'), 'off');
  assert.equal(operations.length, 0);
  await select('auto');
  assert.doesNotMatch(await L('repository-list').innerText(), /未授权仓库/);
  assert.match(await L('send-scope').innerText(), /自动选仓/);
  choose = true;
  await go('generate');
  assert.equal(start().mode, 'auto');
  assert.deepEqual(start().repositories, []);
  assert.equal(await val('investigation-mode'), 'manual');
  assert.equal(await val('draft-body'), '');
  assert.equal(await web.isChecked(), false);
  await go('generate');
  assert.match(await L('feedback-text').innerText(), /至少选择/);
  assert.equal(provider.modelCalls.length, 1);
  choose = false;
  await web.check();
  await p.setViewportSize({ width: 390, height: 844 });
  await layout();
  await p.setViewportSize({ width: 1350, height: 800 });
  // Lose a model response after D1 has committed the checkpoint.
  drop = 'step';
  await go('generate');
  assert.equal(await val('draft-body'), draft.description, await L('feedback-text').textContent());
  assert.equal(start().input.mode, 'draft');
  assert.deepEqual(start().repositories, ['web']);
  assert.equal(start().mode, 'manual');
  assert.equal(provider.modelCalls.length, 5);
  await go('find-model');
  assert.equal(await L('model-matches').locator(':scope > button').getAttribute('value'), start().input.model);
  await L('close-model-search').click();
  assert.deepEqual(reviews, [{ text: draft.description, visible: '', versions: 0 }]);
  assert.equal(operations.filter(op => op.op === 'status').length, 1);
  assert.deepEqual(await status(), { status: 'acked', cleared: 1 });
  assert.match(await L('investigation-summary').innerText(), /界面.*4 轮.*2 次检索.*80 tokens/);
  assert.equal(await val('investigation-mode'), 'off');
  assert.equal(await versions(), 1);
  assert.match(JSON.stringify(provider.modelCalls.at(-2)), /visibleRecords/);
  assert.match(provider.modelCalls.at(-2).messages.at(-1).content, /categoryOptions/);
  assert.match(provider.modelCalls.at(-2).messages.at(-1).content, /"category":"项目分类原名"/);
  assert.equal(JSON.parse(provider.modelCalls.at(-1).messages[1].content[0].text).original.categoryOptions, undefined);
  assert.match(provider.modelCalls.at(-1).messages[0].content, /调查草稿核验/);
  assert.doesNotMatch(responses.join(''), /visibleRecords|Export\.ts|search_code|read_file|tool_calls|"verdict"|"checks"/);
  console.log('PASS scope fallback, manual selection, local D1 search/read, lost step response and summary');

  // Fail after staging the saved marker, but before adding the revision. Both
  // must roll back, so continuing can collect the result without another model call.
  await L('instruction').fill('明确导出的范围');
  await saved();
  await select('auto');
  candidate = rejected;
  answer = { ...draft, category: '导出', description: '导出文件应包含当前筛选范围内的全部记录。' };
  await p.evaluate(() => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'versions') {
        IDBObjectStore.prototype.add = add;
        throw new DOMException('quota', 'QuotaExceededError');
      }
      return add.apply(this, args);
    };
  });
  await go('generate');
  candidate = answer;
  assert.equal(start().input.mode, 'revise');
  assert.deepEqual(reviews.slice(1), [rejected, answer].map(item => ({
    text: item.description, visible: draft.description, versions: 1,
  })));
  assert.doesNotMatch(responses.join(''), /所有仓库中的全部记录|"verdict"|"checks"|"candidate"/);
  assert.equal(await val('draft-body'), draft.description);
  assert.equal(await versions(), 1);
  assert.match(await L('investigation-note').innerText(), /存储空间不足/);
  assert.equal(await val('category'), '');
  assert.equal(await val('draft-title'), draft.summary);
  assert.deepEqual(await status(), { status: 'done', cleared: 0 });
  const afterModel = provider.modelCalls.length;
  assert.equal(afterModel, 12);
  await L('mode').selectOption('title');
  drop = 'ack';
  await go('resume-investigation');
  assert.equal(await val('category'), '5');
  assert.equal(await val('draft-title'), '【导出】' + draft.summary);
  assert.equal(await val('draft-body'), answer.description);
  assert.equal(await versions(), 2);
  assert.equal(await L('resume-investigation').innerText(), '重新确认保存');
  assert.deepEqual(await status(), { status: 'acked', cleared: 1 });
  await p.reload();
  await ready();
  assert.equal(await L('investigation-recovery').isVisible(), false);
  assert.equal(await val('category'), '5');
  assert.equal(await val('draft-body'), answer.description);
  assert.match(await L('investigation-summary').innerText(), /界面.*7 轮.*2 次检索.*140 tokens/);
  assert.equal(await versions(), 2);
  assert.equal(provider.modelCalls.length, afterModel);
  assert.equal(operations.filter(op => op.op === 'ack' && op.id === start().id).length, 2);
  console.log('PASS hidden rejected draft, approved rewrite, local save recovery and ack loss without replay or duplicate versions');

  await go('new-draft');
  await prepare();
  await select();
  await web.check();
  timeout = true;
  await go('generate');
  assert.match(await L('investigation-note').innerText(), /再次计费/);
  assert.equal(await L('resume-investigation').innerText(), '确认重试本轮');
  await L('mode').selectOption('title');
  assert.equal(await L('investigation').isVisible(), false);
  assert.equal(await L('investigation-recovery').isVisible(), true);
  await p.reload();
  await ready();
  assert.equal(provider.modelCalls.length, afterModel + 1);
  assert.equal(await L('resume-investigation').innerText(), '确认重试本轮');
  await go('resume-investigation');
  const attempts = operations.filter(op => op.op === 'step' && op.id === start().id);
  assert.equal(attempts[1].retry, true);
  assert.notEqual(attempts[0].requestId, attempts[1].requestId);
  assert.equal(provider.modelCalls.length, afterModel + 5);
  assert.equal(await versions(), 1);
  assert.deepEqual(await status(), { status: 'acked', cleared: 1 });
  console.log('PASS unknown model outcome survives refresh and requires explicit, version-specific retry');

  // Exercise the real reservation queue while all model slots are busy.
  for (let i = 0; i < concurrency; i++) {
    await db.prepare(`INSERT INTO ai_jobs(job,actor,session,project,action,phase,expires)
      VALUES (?,?,'mock','alpha','generate','running',unixepoch()+60)`).bind('busy-' + i, 'actor-' + i).run();
  }
  await L('instruction').fill('保留原稿');
  await select();
  await web.check();
  const beforeStop = provider.modelCalls.length;
  await L('generate').click();
  await p.waitForFunction(() => document.querySelector('#feedback-text').textContent.includes('等待模型'));
  await go('stop-ai');
  assert.deepEqual(await status(), { status: 'cancelled', cleared: 1 });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ai_jobs WHERE phase='waiting'").first('n'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM source_leases').first('n'), 0);
  assert.equal(await val('draft-body'), answer.description);
  assert.equal(provider.modelCalls.length, beforeStop);
  blockCancel = true;
  await L('generate').click();
  await p.waitForFunction(() => document.querySelector('#feedback-text').textContent.includes('等待模型'));
  await go('stop-ai');
  assert.equal(await L('resume-investigation').innerText(), '重试停止');
  assert.match(await L('feedback-text').innerText(), /停止请求未确认/);
  assert.deepEqual(await status(), { status: 'ready', cleared: 0 });
  // Free all slots before reloading. A lost cancel must not turn into a model call.
  await db.prepare("DELETE FROM ai_jobs WHERE session='mock'").run();
  await p.reload();
  await ready();
  assert.equal(await L('investigation-recovery').isVisible(), false);
  assert.deepEqual(await status(), { status: 'cancelled', cleared: 1 });
  assert.equal(provider.modelCalls.length, beforeStop);
  assert.equal(await versions(), 1);
  console.log('PASS stop while queued, release reservations and pins, keep original and do not resume on reload');

  // Leave the upstream call running while the same account starts another
  // generation. A stopped browser request need not stop the provider.
  for (const source of [false, true]) {
    await go('new-draft');
    await prepare();
    if (source) {
      await select();
      await web.check();
    }
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const previous = provider.overrides.get('model');
    provider.overrides.set('model', async () => {
      entered.resolve();
      await finish.promise;
      return respond(rejected);
    });
    try {
      await L('generate').click();
      await Promise.race([entered.promise, ready().then(() => assert.fail('Generation ended before reaching the provider'))]);
      if (!source) dropNextResponse('/api/projects/alpha/cancel');
      await go('stop-ai');
      assert.equal(await val('draft-body'), '');
      assert.equal(await versions(), 0);
      if (source) assert.deepEqual(await status(), { status: 'cancelled', cleared: 1 });
      assert.equal(await db.prepare("SELECT count(*) AS n FROM ai_jobs WHERE phase='running' AND stopped=1").first('n'), 1);
      provider.overrides.set('model', source ? previous : () => respond(draft));
      if (source) {
        await go('new-draft');
        await prepare();
        await select();
        await web.check();
      }
      await go('generate');
      if (source) assert.deepEqual(await status(), { status: 'acked', cleared: 1 });
      assert.equal(await val('draft-body'), source ? answer.description : draft.description, await L('feedback-text').textContent());
    } finally {
      finish.resolve();
      provider.overrides.set('model', previous);
    }
    await saved();
    await p.reload();
    await ready();
    assert.equal(await val('draft-body'), source ? answer.description : draft.description);
    assert.equal(await versions(), 1);
  }
  console.log('PASS stop in-flight generation and investigation, restart immediately, ignore late results');

  const normalModel = provider.overrides.get('model');
  await go('new-draft');
  await prepare();
  await select();
  await web.check();
  await L('repository-list').getByRole('checkbox', { name: /服务/ }).check();
  candidate = draft;
  const callsBeforePartial = provider.modelCalls.length;
  await go('generate');
  assert.equal(await val('draft-body'), draft.description, await L('feedback-text').textContent());
  assert.equal(provider.modelCalls.length, callsBeforePartial + 4);
  assert.match(await L('investigation-summary').innerText(), /服务（未读取正文）/);
  assert.doesNotMatch(await L('investigation-summary').innerText(), /界面（未读取正文）/);
  assert.doesNotMatch(await L('review-warnings').innerText(), /待人工核对/);
  await saved();
  await p.reload();
  await ready();
  assert.match(await L('investigation-summary').innerText(), /服务（未读取正文）/);
  console.log('PASS partial repository coverage without a manufactured question, preserved on reload');

  for (const issue of ['unsupported', 'format']) {
    await go('new-draft');
    await prepare();
    await select();
    await web.check();
    candidate = draft;
    answer = { ...draft, category: '导出', description: '导出时应包含列表中的记录。' };
    const before = provider.modelCalls.length;
    provider.overrides.set('model', body => body.messages[0].content.includes('调查草稿核验')
      ? respond({ verdict: 'revise', issues: [issue] }) : normalModel(body));
    await go('generate');
    assert.equal(await val('draft-body'), answer.description, await L('feedback-text').textContent());
    assert.equal(provider.modelCalls.length, before + 6);
    assert.deepEqual(start().input.categoryOptions, ['导出']);
    const rewrite = provider.modelCalls.at(-2).messages;
    const repair = JSON.parse(rewrite[1].content[0].text);
    assert.equal(repair.lines.find(l => l.field === 'description').text, candidate.description);
    assert.deepEqual(repair.categoryOptions, ['导出']);
    assert.match(rewrite.at(-1).content, /"category":"项目分类原名"/);
    assert.equal(await val('category'), '5');
    assert.equal(await val('draft-title'), '【导出】' + draft.summary);
    assert.deepEqual(await status(), { status: 'acked', cleared: 1 });
    const warning = await L('review-warnings').innerText();
    assert.match(warning, /待人工核对/);
    assert.match(warning, issue === 'unsupported' ? /依据/ : /格式/);
    await saved();
    await p.reload();
    await ready();
    assert.equal(await val('draft-body'), answer.description);
    assert.equal(await L('review-warnings').innerText(), warning);
    assert.equal(await val('category'), '5');
    assert.equal(await val('draft-title'), '【导出】' + draft.summary);
    assert.equal(await versions(), 1);
    assert.equal(provider.modelCalls.length, before + 6);
    await L('submit-preview').click();
    await L('confirm-create').waitFor();
    assert.equal(await L('submission-summary').textContent(), '【导出】' + draft.summary);
    assert.equal(await L('submission-description').textContent(), answer.description);
    assert.ok((await L('submission-warning').textContent()).includes(warning));
    await L('dismiss-submit').click();
    await ready();
    provider.overrides.set('model', normalModel);
  }
  console.log('PASS unverified rewrite stays editable, reload does not replay and preview separates the warning from the ticket');

  const instruction = '请重新核对筛选后导出的记录范围，并保留已有标题。';
  await L('instruction').fill(instruction);
  await select();
  await web.check();
  provider.overrides.set('model', body => {
    if (!body.tools || body.messages.filter(m => m.role === 'tool').length >= 2) return respond({ invalid: 'discard' });
    return normalModel(body);
  });
  await go('generate');
  assert.match(await L('review-warnings').innerText(), /已保留原文/);
  assert.equal(await val('instruction'), instruction);
  await saved();
  await p.reload();
  await ready();
  assert.equal(await val('instruction'), instruction);
  assert.equal(await val('draft-body'), answer.description);
  assert.equal(await versions(), 2);
  console.log('PASS failed revision keeps the original body and the user’s instructions on reload');

  await go('new-draft');
  assert.equal(await L('review-warnings').isVisible(), false);
  await prepare();
  const beforePlain = operations.length;
  provider.overrides.set('model', () => respond(draft));
  await go('generate');
  await saved();
  assert.equal(await val('draft-body'), draft.description);
  assert.equal(operations.length, beforePlain);
  assert.equal(provider.modelCalls.at(-1).tools, undefined);
  assert.equal(await L('investigation-summary').isVisible(), false);
  for (const mode of ['title', 'translate']) {
    await L('mode').selectOption(mode);
    assert.equal(await L('investigation').isVisible(), false);
  }
  console.log('PASS no-source generation and title/translation compatibility');

  provider.overrides.set('categories', () => Response.json([
    { id: 6, name: 'UI・UX' }, { id: 7, name: '調査' }, { id: 8, name: '重名' }, { id: 9, name: '重名' },
  ]));
  await p.reload();
  await ready();
  await go('new-draft');
  await prepare();
  const calls = provider.modelCalls.length;
  provider.overrides.set('model', () => respond({ ...draft, summary: '【UI・UX】【UI】导出问题', category: '調査' }));
  await go('generate');
  await saved();
  assert.equal(provider.modelCalls.length, calls + 1);
  const sent = JSON.parse(provider.modelCalls.at(-1).messages[1].content[0].text);
  assert.deepEqual(sent.categoryOptions, ['UI・UX', '調査']);
  assert.equal(await val('category'), '7');
  assert.equal(await val('draft-title'), '【調査】【UI】导出问题');
  await p.reload();
  await ready();
  assert.equal(await val('category'), '7');
  await L('preview-view').click();
  await L('category').selectOption('6');
  assert.equal(await val('draft-title'), '【UI・UX】【UI】导出问题');
  assert.equal(await L('title-preview').textContent(), '【UI・UX】【UI】导出问题');
  await L('category').selectOption('');
  assert.equal(await val('draft-title'), '【UI】导出问题');
  assert.match(await L('send-scope').innerText(), /未选分类时由 AI 自动选择/);
  await L('source-view').click();
  await L('draft-title').fill('字'.repeat(254));
  await L('category').selectOption('7');
  assert.equal(await val('draft-title'), '字'.repeat(254));
  assert.match(await L('feedback-text').textContent(), /超过 255/);
  await go('new-draft');
  await prepare();
  await L('category').selectOption('6');
  assert.equal(await val('draft-title'), '');
  provider.overrides.set('model', () => respond({ ...draft, category: '調査' }));
  await go('generate');
  assert.equal(await val('draft-title'), '【UI・UX】' + draft.summary);
  assert.equal(await val('category'), '6');
  assert.equal(JSON.parse(provider.modelCalls.at(-1).messages[1].content[0].text).categoryOptions, undefined);
  console.log('PASS project category suggestion, manual override, preview and reload');
});
