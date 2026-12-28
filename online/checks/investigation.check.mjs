import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { fixture, origin } from './fixture.mjs';
import { concurrency } from '../worker/queue.js';

const input = { mode: 'draft', request: '导出文件只有表头', language: 'zh-CN', format: 'markdown', issueType: '问题', template: '' };
const draft = { summary: '导出数据缺失', description: '未选中记录时导出文件只有表头。', unknowns: ['应导出全部记录吗？'] };
const path = 'src/ExportPanel.ts';
const marker = 'OnlyForInternalModelContext';
const start = () => ({ op: 'start', id: crypto.randomUUID(), input, mode: 'manual', repositories: ['web'] });
const step = ({ id, version }) => ({ op: 'step', id, version, requestId: crypto.randomUUID() });

function snapshot(id, body) {
  const digest = createHash('sha256').update(body).digest('hex');
  return { id, label: 'Demo ' + id, sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64), files: [{ path, digest, body }] };
}

async function login(f, user = 1) {
  const cookie = await f.login(user);
  const { partition, capabilities } = await (await f.request('/api/session', cookie)).json();
  async function post(body, status = 200, project = 'alpha', stream = false) {
    const response = await f.request('/api/projects/' + project + '/investigate', cookie, {
      method: 'POST', body: JSON.stringify(body), headers: {
        Origin: origin, 'Content-Type': 'application/json', 'X-Ticket-Action': 'draft',
        'X-Ticket-Partition': partition, 'X-Ticket-Editor': '1', 'X-Ticket-Client': '3',
        ...(stream && { Accept: 'application/x-ndjson' }),
      },
    });
    const raw = await response.text();
    assert.equal(response.status, status, body.op + ': ' + raw);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.doesNotMatch(raw, /src\/|ExportPanel|exportRows|OnlyForInternalModelContext|RestrictedRepo|private reasoning|synthetic-model|fixture-access|search_code|read_file|tool_calls|p4:/);
    if (stream) return raw.trim().split('\n').map(line => JSON.parse(line));
    const data = JSON.parse(raw);
    if (status !== 200) assert.deepEqual(data, { error: 'access_denied' });
    return data;
  }
  return { post, capabilities };
}

async function setup(t, models) {
  const f = await fixture({ model: true, source: true, models });
  t.after(() => f.mf.dispose());
  const { db } = f;
  await syncRepositories(db, 'alpha', [
    snapshot('web', 'function exportRows() {\n' + marker + '\nreturn selectedRows;\n}'),
    snapshot('RestrictedRepo', 'exportRows must never see this repository'),
  ]);
  await db.prepare(`INSERT INTO source_grants SELECT environment,issuer,audience,subject,project_id,'web'
    FROM grants WHERE project_id='alpha' AND subject='1'`).run();
  const { post, capabilities } = await login(f);
  assert.equal(capabilities.source, true);
  const countLeases = () => db.prepare('SELECT count(*) AS n FROM source_leases').first('n');
  const checkpoint = id => db.prepare('SELECT data FROM investigations WHERE id=?').bind(id).first('data');
  return { ...f, post, countLeases, checkpoint };
}

async function otherMember(f) {
  await f.db.prepare(`INSERT INTO grants SELECT environment,issuer,audience,'2',project_id,2,member_name,1
    FROM grants WHERE project_id='alpha' AND subject='1'`).run();
  await f.db.prepare(`INSERT INTO source_grants SELECT environment,issuer,audience,'2',project_id,repo FROM source_grants`).run();
  return login(f, 2);
}

function reply(content, tools) {
  const message = { role: 'assistant', reasoning: 'private reasoning', content: JSON.stringify(content), tool_calls: tools };
  return Response.json({ usage: { total_tokens: 100, cost: 0.125 },
    choices: [{ finish_reason: tools ? 'tool_calls' : 'stop', message }] });
}
const call = (name, args) => reply(null, [{ type: 'function', id: 'call_' + name,
  function: { name, arguments: JSON.stringify(args) } }]);
const search = () => call('search_code', { query: 'exportRows', repository: 'web' });

function review(body, candidate, pass = true) {
  assert.equal(body.tools, undefined);
  assert.match(body.messages[0].content, /调查草稿核验/);
  const { lines } = JSON.parse(body.messages.find(m => m.role === 'user').content[0].text);
  assert.ok(lines.some(({ text }) => text.includes(candidate.description)));
  return reply(pass ? {
    verdict: 'pass', checks: [{ id: lines.find(l => l.field === 'description').id, basis: 'source', refs: [[1, 1]] }],
  } : { verdict: 'revise', issues: ['scope'] });
}

function hidden(run) {
  assert.ok(!('result' in run));
  assert.doesNotMatch(JSON.stringify(run), /导出数据缺失|未选中记录时导出文件只有表头|仅导出已选中的记录|"candidate"|"verdict"|"checks"/);
}

// Drive the next action from the actual tool messages, so a missing D1 result
// cannot be hidden by a sequence of canned provider responses.
function model(body, result = draft) {
  assert.doesNotMatch(JSON.stringify(body), /RestrictedRepo|private reasoning|fixture-access|synthetic-model/);
  if (body.messages[0].content.includes('调查草稿核验')) return review(body, result);
  if (!body.tools) return reply({ repositories: ['web'] });
  const previous = body.messages.findLast(message => message.role === 'tool') ?? body.messages.at(-1);
  if (previous.role === 'user') {
    assert.equal(body.tool_choice, 'required');
    assert.ok(!body.tools.some(t => t.function.name === 'read_file'));
    return search();
  }
  assert.equal(previous.role, 'tool');
  const data = JSON.parse(previous.content);
  if (previous.tool_call_id === 'call_search_code') {
    const [hit] = data.items;
    assert.equal(hit.file, path);
    assert.equal(hit.fileId, 1);
    assert.equal(hit.repository, 'web');
    assert.match(hit.text, /exportRows/);
    return call('read_file', { repository: hit.repository, fileId: hit.fileId, start: 1, end: 4 });
  }
  assert.equal(previous.tool_call_id, 'call_read_file');
  assert.ok(data.text.includes(marker));
  if (typeof result === 'string') {
    assert.equal(body.response_format, undefined);
    return Response.json({ choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: result, reasoning: 'PRIVATE' } }] });
  }
  return reply(result);
}

test('source selection, tool rounds, draft and review keep one model and effort across login', async t => {
  const architecture = { input_modalities: ['text'], output_modalities: ['text'] };
  const f = await setup(t, [{ id: 'sample/text', architecture },
    { id: 'sample/tools', architecture, reasoning: { supported_efforts: ['high'] }, supported_parameters: ['tools'] }]);
  const request = { ...start(), mode: 'auto', repositories: [],
    input: { ...input, model: 'sample/tools', reasoningEffort: 'high' } };
  for (const patch of [{ model: 'sample/text', reasoningEffort: 'auto' }, { model: 'unlisted' }, { reasoningEffort: 'low' }]) {
    await f.post({ ...request, input: { ...request.input, ...patch } }, 400);
  }
  assert.equal(f.provider.modelCalls.length, 0);
  f.provider.overrides.set('model', body => {
    assert.equal(body.model, 'sample/tools');
    assert.deepEqual(body.reasoning, { effort: 'high', exclude: true });
    assert.doesNotMatch(JSON.stringify(body.messages), /private reasoning|reasoning_details/);
    switch (f.provider.modelCalls.length) {
      case 1: return reply({ repositories: ['web'] });
      case 2: return search();
      case 3:
        assert.match(JSON.stringify(body.messages), /exportRows/);
        assert.match(body.messages.find(m => typeof m.content === 'string' &&
          m.content.startsWith('已执行的只读工具结果')).content, /search_code/);
        return call('read_file', { repository: 'web', fileId: 1 });
      case 4:
        assert.match(JSON.stringify(body.messages), new RegExp(marker));
        return reply(draft);
      case 5: return review(body, draft, false);
      case 6: return reply(draft);
      case 7: return review(body, draft);
      default: assert.fail('unexpected model call');
    }
  });
  let run = await f.post(request);
  await f.post({ ...request, input: { ...request.input, reasoningEffort: 'auto' } }, 400);
  run = await f.post(step(run));
  const fresh = await login(f);
  const saved = await f.db.prepare('SELECT models FROM model_catalog').first('models');
  await f.db.prepare("UPDATE model_catalog SET models='[]'").run();
  await fresh.post(step(run), 400);
  assert.equal(f.provider.modelCalls.length, 1);
  await f.db.prepare('UPDATE model_catalog SET models=?').bind(saved).run();
  for (let i = 0; i < 8; i++) run = await fresh.post(step(run));
  assert.equal(run.status, 'done');
  assert.equal(f.provider.modelCalls.length, 7);
  assert.deepEqual(run.result, draft);
});

test('conversation investigations return only the answer and never retry as ticket drafts', async t => {
  const f = await setup(t);
  const messages = [{ role: 'user', text: '哪些记录能导出？' }];
  const text = '仅导出所选记录，未选中时的提示尚未查明。';
  for (const answer of [text, { text, summary: '示例' }, draft, { text: 'Bearer synthetic-test-token' }]) {
    const before = f.provider.modelCalls.length;
    f.provider.overrides.set('model', body => {
      assert.doesNotMatch(body.messages[0].content, /调查草稿核验|修订被退回的草稿|工单内容/);
      assert.deepEqual(JSON.parse(body.messages[1].content[0].text).messages, messages);
      if (!body.tools) {
        assert.match(body.messages.at(-1).content, /重新概括/);
        assert.doesNotMatch(JSON.stringify(body), /PRIVATE|unused|导出为空|read_file/);
        return reply(answer);
      }
      return model(body, answer);
    });
    let run = await f.post({ ...start(), input: { mode: 'conversation', messages } });
    for (let i = 0; i < 5; ++i) run = await f.post(step(run));
    assert.equal(f.provider.modelCalls.length - before, 3);
    assert.equal(run.needsReview, undefined);
    if (answer === text || answer.text === text || answer === draft) {
      assert.equal(run.status, 'done');
      assert.doesNotMatch(await f.checkpoint(run.id), /PRIVATE|unused|哪些记录能导出|OnlyForInternalModelContext/);
      assert.equal(run.result.text, typeof answer === 'string' ? answer : JSON.stringify(answer));
      assert.ok(run.result.reading);
      assert.deepEqual(await f.post({ op: 'status', id: run.id }), run);
      await f.post({ op: 'ack', id: run.id });
      assert.equal(await f.checkpoint(run.id), null);
    } else {
      assert.equal(run.status, 'ready');
      assert.equal(run.result, undefined);
      assert.ok(!JSON.parse(await f.checkpoint(run.id)).state.result);
      run = await f.post(step(run));
      assert.equal(f.provider.modelCalls.length - before, 4);
      assert.equal(run.status, 'failed');
      assert.doesNotMatch(await f.checkpoint(run.id), /PRIVATE|unused|哪些记录能导出|OnlyForInternalModelContext/);
      assert.equal(run.result, undefined);
      assert.doesNotMatch(run.message, /工单|草稿/);
      assert.match(run.message, /不能直接展示/);
      assert.equal(JSON.stringify(run).includes(path), false);
      assert.deepEqual(await f.post({ op: 'status', id: run.id }), run);
    }
    assert.equal(await f.countLeases(), 0);
  }
});

test('an unusable conversation answer gets one separately authorized plain response using only read evidence', async t => {
  const f = await setup(t);
  const answer = '只有已选择的记录会导出。';
  const rejected = 'UNSAFE_REPLY Bearer synthetic-test-token';
  f.provider.overrides.set('model', body => {
    if (body.tools) return model(body, { text: rejected });
    assert.match(body.messages.at(-1).content, /重新概括/);
    assert.match(body.messages[0].content, /支持 Markdown/);
    assert.doesNotMatch(JSON.stringify(body), /纯文本回答|先给结论|几句简短的业务说明/);
    assert.match(body.messages.at(-2).content, /return selectedRows/);
    assert.doesNotMatch(JSON.stringify(body), /UNSAFE_REPLY|read_file|调查草稿核验/);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: answer } }] });
  });
  let run = await f.post({ ...start(), input: { mode: 'conversation', messages: [{ role: 'user', text: '导出哪些记录？' }] } });
  for (let i = 0; i < 5; i++) run = await f.post(step(run));
  assert.equal(run.status, 'ready');
  assert.equal(run.usage.rounds, 3);
  assert.doesNotMatch(await f.checkpoint(run.id), /UNSAFE_REPLY/);
  run = await f.post(step(run));
  assert.equal(run.status, 'done');
  assert.equal(run.result.text, answer);
  assert.equal(run.usage.rounds, 4);
  assert.equal(run.usage.tools, 2);
  assert.equal(f.provider.modelCalls.length, 4);
  await f.post({ op: 'ack', id: run.id });
});

for (const revoke of [false, true]) test('chat stream blocks ' + (revoke ? 'revoked source access' : 'fragmented credentials') + ' before display', async t => {
  const f = await setup(t);
  f.provider.overrides.set('model', model);
  let run = await f.post({ ...start(), input: { mode: 'conversation', messages: [{ role: 'user', text: '导出哪些记录？' }] } });
  for (let i = 0; i < 4; i++) run = await f.post(step(run));
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.provider.overrides.set('model', async body => {
    assert.ok(body.stream);
    entered.resolve();
    await resume.promise;
    const parts = revoke ? ['UNAUTHORIZED\n'] : ['Bearer syn', 'thetic-test-token\n'];
    const data = parts.map((content, index) => 'data: ' + JSON.stringify({ choices: [
      { delta: { content }, finish_reason: index === parts.length - 1 ? 'stop' : null },
    ] }) + '\n\n').join('');
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const pending = f.post(step(run), 200, 'alpha', true);
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('missing stream request'))]);
    if (revoke) await f.db.prepare("DELETE FROM source_grants WHERE subject='1'").run();
  } finally { resume.resolve(); }
  const frames = await pending;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].result.status, revoke ? 'failed' : 'ready');
  if (revoke) {
    assert.equal(await f.countLeases(), 0);
    assert.doesNotMatch(await f.checkpoint(run.id), /"state"|"result"|OnlyForInternalModelContext/);
  }
  assert.doesNotMatch(JSON.stringify(frames) + await f.checkpoint(run.id), /UNAUTHORIZED|synthetic-test-token/);
});

test('chat reuses verified read ranges only for the same actor and current repository build', async t => {
  const f = await setup(t);
  const next = reading => ({ ...start(), reading, input: { mode: 'conversation',
    messages: [{ role: 'user', text: '说明导出逻辑' }] } });
  f.provider.overrides.set('model', body => model(body, '导出的是选中记录'));
  let run = await f.post(next());
  for (let i = 0; i < 5; i++) run = await f.post(step(run));
  const { reading } = run.result;
  assert.ok(reading);
  await f.post({ op: 'ack', id: run.id });
  const before = f.provider.modelCalls.length;
  run = await f.post(next(reading));
  run = await f.post(step(run));
  assert.equal(run.usage.tools, 1);
  assert.equal(f.provider.modelCalls.length, before);
  f.provider.overrides.set('model', body => {
    assert.ok(body.messages.some(m => m.role === 'tool' && m.content.includes(marker)));
    return reply('完成');
  });
  run = await f.post(step(run));
  assert.equal(run.status, 'done');
  await f.post({ op: 'ack', id: run.id });
  const other = await otherMember(f);
  async function noReuse(member, token) {
    const fresh = await member.post(next(token));
    assert.deepEqual(JSON.parse(await f.checkpoint(fresh.id)).state.calls, []);
    await member.post({ op: 'cancel', id: fresh.id });
  }
  await noReuse(other, reading);
  await noReuse(f, 'invalid');
  await syncRepositories(f.db, 'alpha', [snapshot('web', 'new source')]);
  await noReuse(f, reading);
});

test('P4 auto scope, search, read and draft survive a new login until local save is acknowledged', async t => {
  const f = await setup(t);
  f.provider.overrides.set('model', model);
  const request = { ...start(), mode: 'auto', repositories: [] }, { id } = request;
  let run = await f.post(request);
  assert.deepEqual(run.repositories, []);
  assert.equal(await f.countLeases(), 0);
  for (const [rounds, tools] of [[1, 0], [2, 0], [2, 1], [3, 1], [3, 2], [4, 2], [5, 2]]) {
    const action = step(run);
    run = await f.post(action);
    assert.equal(run.status, rounds === 5 ? 'done' : 'ready');
    assert.equal(run.version, action.version + 1);
    assert.equal(f.provider.modelCalls.length, rounds);
    assert.equal(run.usage.tools, tools);
    assert.equal(run.usage.rounds, rounds);
    assert.deepEqual(run.repositories.map(r => r.id), ['web']);
    assert.deepEqual(Object.keys(run.repositories[0]).sort(), ['checkedAt', 'id', 'label']);
    if (run.status !== 'done') hidden(run);
    if (rounds === 4) {
      assert.deepEqual(await f.post({ op: 'status', id }), run);
      assert.deepEqual(await f.post(request), run);
      assert.equal(await f.countLeases(), 1);
    }
    assert.deepEqual(await f.post(action), run);
  }
  assert.deepEqual(run.result, draft);
  assert.ok(run.usage.reads > 0);
  assert.equal(run.usage.tokens, 500);
  assert.equal(run.usage.cost, 0.625);
  assert.doesNotMatch(await f.checkpoint(id), /private reasoning|ExportPanel|OnlyForInternalModelContext|"request":/);
  assert.equal(await f.countLeases(), 1);
  const fresh = await login(f);
  assert.deepEqual(await fresh.post({ op: 'status', id }), run);
  assert.deepEqual(await fresh.post(request), run);
  const ack = await fresh.post({ op: 'ack', id });
  assert.equal(ack.status, 'acked');
  assert.ok(!('result' in ack));
  assert.deepEqual(await fresh.post({ op: 'ack', id }), ack);
  assert.deepEqual(await f.post(request), ack);
  assert.equal(f.provider.modelCalls.length, 5);
  assert.equal(await f.checkpoint(id), null);
  assert.equal(await f.countLeases(), 0);
});

test('P4 an audit cutoff stays private and consumes a separate claim for the next check', async t => {
  const f = await setup(t);
  let checks = 0;
  f.provider.overrides.set('model', body => {
    if (!body.messages[0].content.includes('调查草稿核验')) return model(body);
    if (++checks === 1) return Response.json({
      usage: { total_tokens: 33400, cost: 0.25 },
      choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'CUT_OFF_CONTENT' } }],
    });
    assert.doesNotMatch(JSON.stringify(body), /CUT_OFF_CONTENT/);
    return review(body, draft);
  });
  let run = await f.post(start());
  for (const rounds of [1, 1, 2, 2, 3, 4]) {
    const action = step(run);
    run = await f.post(action);
    assert.equal(run.status, 'ready');
    assert.equal(run.usage.rounds, rounds);
    hidden(run);
    if (rounds === 4) assert.deepEqual(await f.post(action), run);
  }
  assert.equal(checks, 1);
  assert.doesNotMatch(await f.checkpoint(run.id), /CUT_OFF_CONTENT/);
  assert.equal(run.usage.tokens, 33700);
  run = await f.post(step(run));
  assert.equal(checks, 2);
  assert.equal(run.status, 'done');
  assert.equal(run.usage.rounds, 5);
  assert.equal(run.usage.cost, 0.75);
  assert.deepEqual(run.result, draft);
});

test('P4 delivers the rewritten draft after the final audit and flags it when evidence is missing', async t => {
  const f = await setup(t);
  const revision = { ...draft, description: '仅导出已选中的记录。' };
  for (const pass of [true, false]) {
    const before = f.provider.modelCalls.length;
    const stages = [];
    f.provider.overrides.set('model', body => {
      const system = body.messages[0].content;
      if (system.includes('调查草稿核验')) {
        const revised = stages.includes('rewrite');
        stages.push('review');
        return revised && !pass ? reply({ verdict: 'revise', issues: ['unsupported'] }) :
          review(body, revised ? revision : draft, revised && pass);
      }
      if (system.includes('修订被退回的草稿')) {
        assert.equal(body.tools, undefined);
        stages.push('rewrite');
        return reply(revision);
      }
      return model(body);
    });
    let run = await f.post(start());
    for (const rounds of [1, 1, 2, 2, 3, 4, 5, 6]) {
      const action = step(run);
      run = await f.post(action);
      assert.equal(run.version, action.version + 1);
      assert.equal(run.usage.rounds, rounds);
      assert.equal(f.provider.modelCalls.length - before, rounds);
      if (rounds < 6) {
        assert.equal(run.status, 'ready');
        hidden(run);
      }
      if (rounds >= 3) {
        assert.deepEqual(await f.post(action), run);
        assert.deepEqual(await f.post({ op: 'status', id: run.id }), run);
      }
    }
    assert.deepEqual(stages, ['review', 'rewrite', 'review']);
    assert.equal(run.usage.tools, 2);
    assert.equal(run.usage.tokens, 600);
    assert.equal(run.usage.cost, 0.75);
    assert.deepEqual(await f.post(step(run)), run);
    assert.equal(f.provider.modelCalls.length - before, 6);
    assert.doesNotMatch(await f.checkpoint(run.id), /未选中记录时导出文件只有表头|OnlyForInternalModelContext|"verdict"|"checks"/);
    assert.equal(run.status, 'done');
    assert.deepEqual(run.result, revision);
    assert.equal(run.needsReview, pass ? undefined : true);
    if (!pass) assert.match(run.message, /待人工核对.*依据/);
    assert.deepEqual(await f.post({ op: 'status', id: run.id }), run);
    assert.doesNotMatch(await f.checkpoint(run.id), /"candidate"|"fallback"|"state"/);
    await f.post({ op: 'ack', id: run.id });
    assert.equal(await f.checkpoint(run.id), null);
    assert.equal(await f.countLeases(), 0);
  }
});

test('P4 uses only a readable, disclosure-checked draft when verification cannot finish', async t => {
  const f = await setup(t);
  const broken = () => reply({ debug: 'PRIVATE_INVALID_REVIEW' });
  const length = () => Response.json({ choices: [{ finish_reason: 'length', message: { content: 'PRIVATE_CUTOFF' } }] });
  for (const [kind, expectedRounds] of [['invalid', 4], ['cutoff', 5], ['bad rewrite', 5],
    ['short rewrite', 5], ['empty rewrite', 5], ['incomplete template', 4]]) {
    f.provider.overrides.set('model', body => {
      const system = body.messages[0].content;
      if (system.includes('调查草稿核验')) {
        if (kind === 'cutoff') return length();
        if (kind.endsWith('rewrite')) return review(body, draft, false);
        return broken();
      }
      if (system.includes('修订被退回的草稿')) {
        if (kind === 'short rewrite') return length();
        if (kind === 'empty rewrite') return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '' } }] });
        return kind === 'incomplete template' ? reply(draft) : broken();
      }
      return model(body);
    });
    const request = start();
    if (kind === 'incomplete template') request.input = { ...input, template: '## 现状\n## 预期' };
    let run = await f.post(request);
    for (let i = 0; run.status === 'ready' && i < 9; i++) run = await f.post(step(run));
    assert.equal(run.status, 'done', kind);
    assert.equal(run.needsReview, true);
    if (kind.endsWith('rewrite')) assert.match(run.message, /保留首稿/);
    assert.equal(run.usage.rounds, expectedRounds);
    assert.deepEqual(run.result, draft);
    assert.doesNotMatch(JSON.stringify(run) + await f.checkpoint(run.id), /PRIVATE_|"candidate"|"fallback"|"state"/);
    await f.post({ op: 'ack', id: run.id });
  }
});

test('P4 two unusable drafts keep the original report and fixed checklist without a third generator call', async t => {
  const f = await setup(t);
  const checklist = '## チェックリスト\n- [ ] 保留固定项';
  const request = { ...start(), input: { ...input, template: '## 现状\n## 预期\n' + checklist } };
  const empty = { ...draft, description: '## 现状\n## 预期' };
  f.provider.overrides.set('model', body => {
    if (body.messages[0].content.includes('修订被退回的草稿')) return reply({ description: 'PRIVATE_PARTIAL' });
    return model(body, empty);
  });
  let run = await f.post(request);
  for (let i = 0; run.status === 'ready' && i < 8; i++) run = await f.post(step(run));
  assert.equal(run.status, 'done');
  assert.equal(run.needsReview, true);
  assert.equal(run.usage.rounds, 4);
  assert.match(run.message, /起票资料/);
  assert.equal(run.result.summary, input.request);
  assert.match(run.result.description, /## 现状\s+导出文件只有表头\s+## 预期/);
  assert.ok(run.result.description.endsWith(checklist));
  assert.doesNotMatch(JSON.stringify(run), /PRIVATE_PARTIAL/);
  await f.post({ op: 'ack', id: run.id });
});

test('P4 a cancellation arriving before start prevents a late start from locking the account', async t => {
  const f = await setup(t);
  const other = await otherMember(f);
  const delayed = start(), { id } = delayed;
  const stop = { op: 'cancel', id };
  const cancelled = await f.post(stop);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.id, id);
  await other.post(stop, 403);
  await f.post(stop, 403, 'beta');
  assert.deepEqual(await f.post(stop), cancelled);
  assert.deepEqual(await f.post(delayed), cancelled);
  assert.equal(await f.checkpoint(id), null);
  assert.equal(await f.countLeases(), 0);
  const next = await f.post(start());
  assert.equal(next.status, 'ready');
  await other.post({ op: 'cancel', id: next.id }, 403);
  assert.equal((await f.post({ op: 'status', id: next.id })).status, 'ready');
  await f.post({ op: 'cancel', id: next.id });
  assert.equal(f.provider.modelCalls.length, 0);
});

test('P4 an in-flight step cannot be double billed or resurrect a cancelled investigation', async t => {
  const f = await setup(t);
  const request = start(), { id } = request;
  const run = await f.post(request);
  assert.deepEqual(await f.post(request), run);
  await f.post({ ...request, input: { ...input, request: '更改需求' } }, 400);
  await f.post({ op: 'ack', id }, 400);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.provider.overrides.set('model', async () => {
    entered.resolve();
    await resume.promise;
    return search();
  });
  const action = step(run);
  const pending = f.post(action);
  let cancelled;
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('model was not called'))]);
    assert.equal((await f.post(action)).status, 'running');
    cancelled = await f.post({ op: 'cancel', id });
    assert.equal(cancelled.status, 'cancelled');
    // Keep the original provider response outstanding until the next
    // investigation has actually completed its first model round.
    f.provider.overrides.set('model', model);
    const next = await f.post(start());
    const advanced = await f.post(step(next));
    assert.equal(advanced.status, 'ready');
    assert.equal(advanced.usage.rounds, 1);
    assert.deepEqual(await f.post({ op: 'cancel', id }), cancelled);
    assert.deepEqual(await f.post({ op: 'status', id: next.id }), advanced);
    await f.post({ op: 'cancel', id: next.id });
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await pending, cancelled);
  assert.deepEqual(await f.post(action), cancelled);
  assert.deepEqual(await f.post(request), cancelled);
  assert.equal(f.provider.modelCalls.length, 2);
  assert.equal(await f.checkpoint(id), null);
  assert.equal(await f.countLeases(), 0);
});

test('P4 each provider timeout counts as one round and needs an explicit retry with a new request ID', async t => {
  const f = await setup(t);
  f.provider.overrides.set('model', () => new Response(null, { status: 504 }));
  const action = step(await f.post(start()));
  const unknown = await f.post(action);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.usage.rounds, 1);
  assert.deepEqual(await f.post(action), unknown);
  assert.deepEqual(await f.post(step(unknown)), unknown);
  assert.deepEqual(await f.post({ ...step(unknown), requestId: action.requestId, retry: true }), unknown);
  assert.equal(f.provider.modelCalls.length, 1);
  const second = await f.post({ ...step(unknown), retry: true });
  assert.equal(second.status, 'unknown');
  assert.equal(second.usage.rounds, 2);
  assert.deepEqual(await f.post({ op: 'status', id: second.id }), second);
  assert.deepEqual(await f.post(step(second)), second);
  assert.equal(f.provider.modelCalls.length, 2);
  f.provider.overrides.set('model', model);
  const retry = { ...step(second), retry: true };
  const resumed = await f.post(retry);
  assert.equal(resumed.status, 'ready');
  assert.equal(resumed.usage.rounds, 3);
  assert.deepEqual(await f.post(retry), resumed);
  assert.equal(f.provider.modelCalls.length, 3);
  const usage = await f.db.prepare('SELECT sum(started) AS started, sum(completed) AS completed FROM ai_daily').first();
  assert.deepEqual(usage, { started: 3, completed: 1 });
  await f.post({ op: 'cancel', id: resumed.id });
});

test('P4 a disconnected waiting client can reclaim its turn after the queue reservation expires', async t => {
  const f = await setup(t);
  f.provider.overrides.set('model', model);
  // Saturate the shared slots without starting other provider calls.
  for (let i = 0; i < concurrency; i++) {
    await f.db.prepare(`INSERT INTO ai_jobs(job,actor,session,project,action,phase,expires)
      VALUES (?,?,'other','alpha','generate','running',unixepoch()+120)`).bind(crypto.randomUUID(), 'other' + i).run();
  }
  const run = await f.post(start());
  const waiting = await f.post(step(run));
  assert.equal(waiting.status, 'waiting');
  assert.equal(f.provider.modelCalls.length, 0);
  // A waiting slot created before migration 0015 has no investigation ID.
  await f.db.prepare("UPDATE ai_jobs SET investigation_id=NULL WHERE phase='waiting'").run();
  assert.equal((await f.post(step(run))).status, 'waiting');
  assert.equal(await f.db.prepare("SELECT investigation_id FROM ai_jobs WHERE phase='waiting'").first('investigation_id'), run.id);
  await f.db.prepare('UPDATE ai_jobs SET expires=unixepoch()-1').run();
  const resumed = await f.post(step(await f.post({ op: 'status', id: run.id })));
  assert.equal(resumed.status, 'ready');
  assert.equal(resumed.version, run.version + 1);
  assert.equal(f.provider.modelCalls.length, 1);
  await f.post({ op: 'cancel', id: run.id });
});

test('P4 project members can investigate without personal grants and lose access when membership ends', async t => {
  const f = await setup(t);
  const { db } = f;
  await db.prepare(`INSERT INTO project_member_grants
    SELECT environment,issuer,audience,project_id,'A',101,1 FROM grants WHERE project_id='alpha'`).run();
  await db.prepare(`INSERT INTO project_source_grants
    SELECT environment,issuer,audience,project_id,repo FROM source_grants WHERE project_id='alpha'`).run();
  const { post } = await login(f, 3);
  assert.deepEqual((await post({ op: 'catalog' })).repositories.map(r => r.id), ['web']);
  assert.deepEqual((await f.post({ op: 'catalog' })).repositories.map(r => r.id), ['web']);
  await post({ ...start(), repositories: ['web', 'RestrictedRepo'] }, 403);
  f.provider.overrides.set('model', model);
  const run = await post(start());
  const next = await post(step(run));
  assert.equal(next.status, 'ready');
  assert.equal(f.provider.modelCalls.length, 1);
  await f.post({ op: 'status', id: run.id }, 403);
  const member = f.provider.users.get(3);
  const joined = member.projects;
  member.projects = joined.filter(p => p.id !== 101);
  await post({ op: 'catalog' }, 403);
  await post(step(next), 403);
  member.projects = joined;
  const searched = await post(step(next));
  assert.equal(searched.usage.tools, 1);
  await db.prepare('DELETE FROM project_source_grants').run();
  await post({ op: 'status', id: run.id }, 403);
  await post(step(searched), 403);
  assert.equal(f.provider.modelCalls.length, 1);
  assert.equal((await post({ op: 'cancel', id: run.id })).status, 'cancelled');
  assert.equal(await f.countLeases(), 0);
});

test('P4 repository, owner and project authorization is rechecked for every resume', async t => {
  const f = await setup(t);
  const { post, db } = f;
  assert.deepEqual((await post({ op: 'catalog' })).repositories.map(r => r.id), ['web']);
  await post({ ...start(), repositories: ['web', 'RestrictedRepo'] }, 403);
  await post({ ...start(), tools: ['read_file'] }, 400);
  const other = await otherMember(f);
  assert.equal((await other.post({ op: 'catalog' })).repositories[0].id, 'web');
  const request = start(), { id } = request;
  let run = await post(request);
  for (const action of [{ op: 'status', id }, step(run), { op: 'cancel', id }, { op: 'ack', id }]) {
    await other.post(action, 403);
    await post(action, 403, 'beta');
  }
  f.provider.overrides.set('model', model);
  for (let i = 0; i < 6; i++) run = await post(step(run));
  assert.equal(run.status, 'done');
  await db.prepare("DELETE FROM source_grants WHERE subject='1'").run();
  for (const action of [request, { op: 'status', id }, step(run)]) await post(action, 403);
  assert.equal((await post({ op: 'cancel', id })).status, 'cancelled');
  assert.equal(await f.countLeases(), 0);
  assert.equal(f.provider.modelCalls.length, 4);
});

for (const verified of [true, false]) test('P4 revocation during review discards the ' +
  (verified ? 'approved' : 'unverified') + ' draft without losing or duplicating billing', async t => {
  const f = await setup(t);
  const billing = () => f.db.prepare('SELECT sum(started) AS started, sum(completed) AS completed FROM ai_daily').first();
  f.provider.overrides.set('model', model);
  let run = await f.post(start());
  for (let i = 0; i < 5; i++) run = await f.post(step(run));
  assert.equal(run.status, 'ready');
  hidden(run);
  assert.equal(run.usage.tools, 2);
  assert.deepEqual(await billing(), { started: 3, completed: 3 });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.provider.overrides.set('model', async body => {
    const response = verified ? review(body, draft) : reply({ verdict: 'pass', checks: [] });
    entered.resolve();
    await resume.promise;
    return response;
  });
  const action = step(run);
  const pending = f.post(action);
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('final model call was not reached'))]);
    assert.equal(await f.countLeases(), 1);
    assert.deepEqual(await billing(), { started: 4, completed: 3 });
    const removed = await f.db.prepare("DELETE FROM source_grants WHERE subject='1' AND project_id='alpha' AND repo='web' RETURNING repo").first();
    assert.equal(removed.repo, 'web');
  } finally {
    resume.resolve();
  }
  const blocked = await pending;
  assert.equal(blocked.status, 'failed');
  hidden(blocked);
  assert.equal(blocked.usage.rounds, 4);
  assert.equal(blocked.usage.tokens, 400);
  assert.equal(blocked.usage.cost, 0.5);
  assert.equal(await f.countLeases(), 0);
  assert.doesNotMatch(await f.checkpoint(run.id), /"result"|"state"|ExportPanel|OnlyForInternalModelContext|导出数据缺失/);
  assert.deepEqual(await f.post(action), blocked);
  assert.deepEqual(await f.post({ op: 'status', id: run.id }), blocked);
  assert.equal(f.provider.modelCalls.length, 4);
  assert.deepEqual(await billing(), { started: 4, completed: 4 });
  assert.equal(await f.db.prepare("SELECT count(*) AS n FROM ai_jobs WHERE phase!='done'").first('n'), 0);
});

test('P4 echoed source and credential-like drafts fail before review and leave no content', async t => {
  const f = await setup(t);
  for (const description of [marker, 'password=synthetic-test-only']) {
    const before = f.provider.modelCalls.length;
    f.provider.overrides.set('model', body => model(body, { ...draft, description }));
    let run = await f.post(start());
    for (let i = 0; i < 5; i++) run = await f.post(step(run));
    assert.equal(f.provider.modelCalls.length - before, 3);
    assert.equal(run.status, 'failed');
    hidden(run);
    assert.ok(!JSON.stringify(run).includes(description));
    assert.doesNotMatch(await f.checkpoint(run.id), /ExportPanel|OnlyForInternalModelContext|private reasoning|synthetic-test-only/);
    assert.equal(await f.countLeases(), 0);
  }
});

test('P4 neither source nor model access alone enables investigations', async t => {
  for (const options of [{ model: true }, { source: true }]) {
    const f = await fixture(options);
    t.after(() => f.mf.dispose());
    const { post, capabilities } = await login(f);
    assert.equal(capabilities.source, false);
    await post({ op: 'catalog' }, 503);
    await post(start(), 503);
    assert.equal(f.provider.modelCalls.length, 0);
  }
});
