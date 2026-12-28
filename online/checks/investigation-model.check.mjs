import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../worker/investigation-model.js', import.meta.url))],
  platform: 'browser', format: 'esm', bundle: true, write: false, loader: { '.md': 'text' },
});
const { createInvestigation, modelRound, receiveTools, toolExcerpts } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
const env = { ALLOW_MODEL: 'true', MODEL_NAME: 'sample/ticket', MODEL_API_KEY: 'PRIVATE_MODEL_KEY',
  BACKLOG_ORIGIN: 'https://fixture.backlog.com' };
const input = { mode: 'draft', request: '列表有数据，导出文件为空', language: 'zh-CN',
  format: 'markdown', issueType: '问题', template: '' };
const catalog = [
  { id: 'ui', label: '界面', purpose: '导出按钮', bucket: 42, status: 'fresh' },
  { id: 'api', label: '服务', purpose: '生成报表', bucket: 43, status: 'fresh' },
];
const draft = { summary: '导出为空', description: '列表有数据时，导出文件中应包含对应的记录。', unknowns: [] };
const file = { repository: 'ui', path: 'screens/download.ts' };
const line = 'internalDownloadFlag.enabled = false';
const hits = { items: [{ ...file, line: 12, text: line }] };
const read = { ...file, start: 12, totalLines: 12, text: '12: ' + line + '\n' };
const scope = (mode = 'manual', repositories = catalog) => ({ projectKey: 'TEST', mode, repositories });
const start = (...args) => createInvestigation(env, input, scope(...args));
const call = (name, args, id = 'call_1') => ({ type: 'function', id,
  function: { name, arguments: JSON.stringify(args) } });
const search = call('search_code', { query: 'download', repository: 'ui' });
const load = call('read_file', { ...file, start: 12 });
function pass(count = 2, fileId = 1, line = 12) {
  return { verdict: 'pass', checks: Array.from({ length: count }, (_, i) =>
    ({ id: i + 1, basis: i ? 'source' : 'given', refs: i ? [[fileId, line]] : [] })) };
}

async function evidence(options = {}) {
  const state = createInvestigation(env, { ...input, ...options }, scope('manual', [catalog[0]]));
  state.editor = true;
  await round(state, [search]);
  receiveTools(state, [hits]);
  await round(state, [load]);
  receiveTools(state, [read]);
  return state;
}

// Exercise the same OpenRouter wire format as the Worker with no network access.
async function round(state, result, settings = env) {
  let request;
  const tools = Array.isArray(result);
  await modelRound(settings, state, { async fetchImpl(url, options) {
    request = { url, ...options, body: JSON.parse(options.body) };
    if (request.body.response_format?.type === 'json_object') {
      // A provider may move the system prompt outside of its message list.
      assert.ok(request.body.messages.some(m => m.role === 'user' && /json/i.test(JSON.stringify(m.content))));
    }
    return Response.json({
      choices: [{ finish_reason: tools ? 'tool_calls' : 'stop',
        message: { role: 'assistant', reasoning: 'PRIVATE_REASONING',
          ...(tools ? { content: 'PRIVATE_PREFACE', tool_calls: result } :
            { content: typeof result === 'string' ? result : JSON.stringify(result) }) } }],
      usage: { prompt_tokens: 13, completion_tokens: 7, cost: 0.125 },
    });
  } });
  return request;
}

test('a ToDo permission question finishes with the partial answer, with no ticket generation, correction or audit', async () => {
  const messages = [{ role: 'user', text: '告诉我todo画面左侧的电子申请做成展示权限是什么',
    images: [{ name: 'todo.png', text: '書類と電子申請を作成' }] }];
  const request = { mode: 'conversation', messages };
  const project = { key: 'SMAROMU', name: 'ROMU' };
  const options = { ...scope('auto'), projectKey: project.key, projectName: project.name };
  const state = createInvestigation(env, request, options);
  for (const patch of [{ language: 'ja' }, { template: '旧模板' }, { previous: draft },
    { messages: [...messages, { role: 'assistant', text: '推测' }] },
    { messages: [{ role: 'user', text: '问题', images: [{ name: 'todo.png', dataUrl: 'bad' }] }] }]) {
    assert.throws(() => createInvestigation(env, { ...request, ...patch }, options), { status: 400 });
  }
  const select = await round(state, { repositories: ['ui'] });
  assert.doesNotMatch(select.body.messages[0].content, /只选负责|只查界面|只查服务|最少必需/);
  const choice = JSON.parse(select.body.messages[1].content[0].text);
  assert.deepEqual(choice.project, project);
  assert.deepEqual(choice.messages, messages);
  const lookup = await round(state, [call('search_code', { repository: 'ui', query: 'TODOKEDE' })]);
  assert.doesNotMatch(lookup.body.messages[0].content, /先用 list_files|父容器|按用户给出的页面名称/);
  assert.doesNotMatch(lookup.body.messages[0].content, /TODOKEDE|SMAROMU|ProcedureTodoPage/);
  const hit = { repository: 'ui', path: 'screens/Todo.tsx' };
  receiveTools(state, [{ items: [{ ...hit, line: 1, text: 'const canCreate = admin || has("TODOKEDE");' }] }]);
  const loadFile = await round(state, [call('read_file', { repository: 'ui', fileId: 1 })]);
  receiveTools(state, [{ ...hit, start: 1, totalLines: 2,
    text: '1: const canCreate = admin || has("TODOKEDE");\n2: <button disabled={!canCreate}>書類と電子申請を作成</button>\n' }]);
  const text = '已显示的「書類と電子申請を作成」仅管理员或拥有 TODOKEDE 权限时可点击，其他人看到的是禁用按钮。哪些手续会显示该区域还无法确认。';
  const structured = structuredClone(state);
  const example = JSON.stringify({ text, description: '业务字段' });
  await round(structured, example);
  assert.deepEqual(structured.result, { text: example });
  for (const markdown of ['**TODOKEDE**', '[可用] 管理员', '"权限"', '> 说明\n\n- 可点击\n- 置灰',
    '```text\n允许 → 可点击\n```', '```json\n{"enabled":true}\n```', '| 权限 | 可用 |\n| --- | --- |\n| 管理员 | 是 |']) {
    const markdownState = structuredClone(state);
    await round(markdownState, markdown);
    assert.deepEqual(markdownState.result, { text: markdown });
  }
  const continuing = structuredClone(state);
  Object.assign(continuing.usage, { rounds: 7, tokens: 53036 });
  const child = await round(continuing, [call('list_files', { repository: 'ui', query: 'CreateButton' })]);
  assert.ok(child.body.tools.length);
  const room = structuredClone(state);
  Object.assign(room.usage, { rounds: 10, tokens: 82000 });
  assert.ok((await round(room, [search])).body.tools);
  for (const [usage, settings] of [[{ rounds: 11 }, env], [{ rounds: 8 }, { ...env, SOURCE_MAX_ROUNDS: '9' }],
    [{ tokens: 145000 }, env]]) {
    const nearLimit = structuredClone(state);
    Object.assign(nearLimit.usage, usage);
    const final = await round(nearLimit, text, settings);
    assert.equal(final.body.tools, undefined);
    assert.equal(final.body.response_format, undefined);
    assert.match(final.body.messages[0].content, /支持 Markdown/);
    assert.doesNotMatch(JSON.stringify(final.body), /纯文本回答|先给结论|只输出自然语言/);
    assert.doesNotMatch(JSON.stringify(final.body), /search_code|read_file/);
    assert.match(final.body.messages.at(-2).content, /screens\/Todo\.tsx/);
    assert.match(final.body.messages.at(-2).content, /canCreate/);
    assert.deepEqual(nearLimit.result, { text });
  }
  const answer = await round(state, text);
  assert.equal(answer.body.response_format, undefined);
  for (const { body } of [lookup, loadFile, answer]) {
    assert.match(body.messages[0].content, /支持 Markdown/);
    assert.doesNotMatch(JSON.stringify(body), /纯文本回答|先说查到的结论|只写给用户看的自然语言/);
    assert.deepEqual(JSON.parse(body.messages[1].content[0].text).messages, messages);
    assert.doesNotMatch(JSON.stringify(body), /起票|工单|草稿|写作规则|backlog-ticket|technical-writing|验收条件/);
  }
  assert.equal(state.usage.rounds, 4);
  assert.deepEqual(state.result, { text });
  assert.equal(state.candidate, undefined);
  assert.equal(state.fix, undefined);
  await assert.rejects(round(state, { verdict: 'revise', issues: ['condition'] }), { status: 409 });
});

test('source conversation keeps read and disclosure checks without falling back to the original question as an answer', async () => {
  const chat = { mode: 'conversation', messages: [{ role: 'user', text: '解释一下导出范围。' }] };
  const state = createInvestigation(env, chat, scope());
  await round(state, [search]);
  receiveTools(state, [hits]);
  const noRead = structuredClone(state);
  await round(noRead, { text: '全部导出' });
  assert.equal(noRead.result, undefined);
  await round(state, [load]);
  receiveTools(state, [read]);
  for (const raw of [line, '```ts\n' + line + '\n```', file.path, 'read_file', 'src/page.tsx:12 loadPage()',
    'const onClick = () => openFile();', '[{"text":"示例"}]', '```json\n{"summary":"示例"}\n```']) {
    const copy = structuredClone(state);
    await round(copy, raw);
    assert.deepEqual(copy.result, { text: raw });
  }
  for (const raw of ['```\nBearer synthetic-test-token\n```', 'https://example.org', '<think>PRIVATE</think>正文',
    'Bearer synthetic-test-token', '#image(sample.png)', '结果如下\n{"repository":"ui","fileId":1}']) {
    await assert.rejects(round(state, raw), { status: 502, modelFailure: 'conversation_disclosure' });
    assert.equal(state.result, undefined);
    assert.equal(state.fix, undefined);
  }
});

test('a verified deep component path is a citation, never a blanket exception for encoded content', async () => {
  const dir = 'src/pages/ProcedureTodoPage/blocks/TodokedeProcedureSection/';
  const name = dir + 'TodokedeProcedureSection.tsx';
  const chat = { mode: 'conversation', messages: [{ role: 'user', text: '请给出相关路径和行号' }] };
  const state = createInvestigation(env, chat, scope());
  await round(state, [search]);
  receiveTools(state, [{ ...hits, items: hits.items.map(item => ({ ...item, path: name })) }]);
  await round(state, [call('read_file', { repository: 'ui', fileId: 1, start: 12 })]);
  receiveTools(state, [{ ...read, path: name }]);
  const answer = '依据 `' + name + ':38-41` 判断权限。';
  const ok = structuredClone(state);
  await round(ok, answer);
  assert.equal(ok.result.text, answer);
  for (const raw of [name.replace('.tsx', '.txt'), dir + 'TodokedeCreateSection.tsx',
    answer + ' Bearer synthetic-test-token', answer + ' https://example.org', answer + ' ' + 'A'.repeat(81)]) {
    await assert.rejects(round(structuredClone(state), raw), { modelFailure: 'conversation_disclosure' });
  }
});

test('automatic scope narrows later requests and a batched investigation produces only a draft', async () => {
  const state = start('auto');
  const choice = await round(state, { repositories: ['ui'] });
  assert.equal(choice.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(choice.headers.Authorization, 'Bearer ' + env.MODEL_API_KEY);
  assert.equal(choice.redirect, 'manual');
  assert.equal(choice.body.model, env.MODEL_NAME);
  assert.equal(choice.body.tools, undefined);
  assert.equal(choice.body.max_tokens, 512);
  assert.deepEqual(choice.body.response_format, { type: 'json_object' });
  assert.deepEqual(JSON.parse(choice.body.messages[1].content[0].text).repositories,
    catalog.map(({ id, label, purpose }) => ({ id, label, purpose })));
  assert.deepEqual(state.repositories, ['ui']);
  const lookup = await round(state, [search, call('list_files', { query: 'report' }, 'call_2')]);
  assert.equal(lookup.body.tool_choice, 'required');
  assert.deepEqual(lookup.body.tools.map(t => t.function.name), ['list_files', 'search_code']);
  for (const t of lookup.body.tools) assert.deepEqual(t.function.parameters.properties.repository.enum, ['ui']);
  assert.doesNotMatch(JSON.stringify(lookup.body), /生成报表|PRIVATE_MODEL_KEY/);
  assert.throws(() => receiveTools(state, [hits]), { status: 400 });
  receiveTools(state, [hits, { items: [] }]);
  const next = await round(state, [load]);
  const reader = next.body.tools.find(t => t.function.name === 'read_file');
  assert.ok(reader.function.parameters.required.includes('repository'));
  assert.ok(reader.function.parameters.required.includes('fileId'));
  assert.equal(reader.function.parameters.properties.path, undefined);
  assert.deepEqual(next.body.messages.slice(-2).map(m => m.tool_call_id), ['call_1', 'call_2']);
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE|bucket/);
  receiveTools(state, [read]);
  assert.deepEqual(state.readRepositories, ['ui']);
  const restored = JSON.parse(JSON.stringify(state));
  const last = await round(restored, { ...draft, reasoning: 'PRIVATE', tool: line, evidence: hits });
  assert.equal(last.body.tool_choice, undefined);
  assert.deepEqual(last.body.response_format, { type: 'json_object' });
  assert.equal(last.body.max_tokens, 8192);
  assert.equal(JSON.parse(last.body.messages.at(-2).content).text, read.text);
  assert.match(last.body.messages[0].content, /仅看到提示时不推断操作被阻止/);
  assert.match(last.body.messages.at(-1).content, /简体中文/);
  assert.deepEqual(restored.usage, { rounds: 4, tokens: 80, cost: 0.5 });
  assert.deepEqual(restored.candidate, draft);
  assert.equal(restored.result, undefined);
  const audit = await round(restored, pass());
  assert.equal(audit.body.tools, undefined);
  assert.deepEqual(audit.body.reasoning, { effort: 'low', exclude: true });
  assert.equal(audit.body.max_tokens, 32768);
  assert.match(audit.body.messages[0].content, /调查草稿核验/);
  assert.deepEqual(restored.result, draft);
  await assert.rejects(round(restored, draft), { status: 409 });
});

test('a confirmed audit cutoff gets one budgeted follow-up and cannot approve partial output', async () => {
  const state = await evidence();
  await round(state, draft);
  const cutoff = s => modelRound(env, s, { fetchImpl: async () => Response.json({
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: JSON.stringify(pass()) } }],
    usage: { total_tokens: 33768, cost: 0.25 },
  }) });
  await cutoff(state);
  assert.deepEqual(state.usage, { rounds: 4, tokens: 33828, cost: 0.625 });
  assert.deepEqual(state.candidate, draft);
  assert.equal(state.result, undefined);
  const next = JSON.parse(JSON.stringify(state));
  await assert.rejects(cutoff(state), { status: 502, verification: true, reason: 'truncated' });
  assert.equal(state.result, undefined);
  const audit = await round(next, pass());
  assert.deepEqual(audit.body.reasoning, { effort: 'low', exclude: true });
  assert.match(audit.body.messages.at(-1).content, /核对关键事实.*最少的直接依据/);
  assert.deepEqual(next.result, draft);
  assert.equal(next.usage.rounds, 5);
  await assert.rejects(cutoff(await evidence()), { status: 502 });
});

test('automatic audit reasoning is limited to supported settings and never overrides explicit selections', async () => {
  for (const [choice, truncated, expected] of [['auto', false, 'low'], ['auto', true, 'minimal'], ['high', true, 'high']]) {
    const settings = { ...env, models: [{ id: env.MODEL_NAME, tools: true, efforts: ['minimal', 'low', 'high'] }] };
    const state = await evidence();
    state.input.reasoningEffort = choice;
    await round(state, draft, settings);
    state.auditTruncated = truncated;
    const audit = await round(state, pass(), settings);
    assert.deepEqual(audit.body.reasoning, { effort: expected, exclude: true });
    assert.equal(audit.body.model, env.MODEL_NAME);
    assert.deepEqual(state.result, draft);
  }
});

test('a full tool batch must fit the remaining limit after all repositories have been read', async () => {
  for (const limit of [9, 10]) {
    const state = await evidence();
    const request = await round(state, draft, { ...env, SOURCE_MAX_TOOLS: String(limit) });
    assert.equal(!!request.body.tools, limit === 10);
    assert.equal(state.result, undefined);
    await round(state, pass());
    assert.deepEqual(state.result, draft);
  }
});

test('a negative value does not establish a selectable negative option', async () => {
  const state = await evidence({ request: '请核对日期。' });
  await round(state, { ...draft, description: '勾选不适用项会报错。' });
  await round(state, pass());
  assert.deepEqual(state.fix.issues, ['condition']);
  assert.equal(state.result, undefined);
});

test('bad selections require manual choice and cannot silently expand to all repositories', async () => {
  for (const repositories of [[], ['ui', 'ui'], ['ui', 'private'], null]) {
    const state = start('auto');
    await round(state, { repositories });
    assert.ok(state.choose);
    assert.deepEqual(state.repositories, []);
    assert.deepEqual(state.calls, []);
  }
  await assert.rejects(round(start('auto'), [search]), { status: 502 });
  const state = start();
  await round(state, draft);
  assert.ok(state.choose);
  assert.equal(state.result, undefined);
  assert.throws(() => start('manual', [{ ...catalog[0], status: 'expired' }]), { status: 400 });
  assert.throws(() => start('manual', [catalog[0], catalog[0]]), { status: 400 });
  assert.throws(() => createInvestigation(env, { ...input, material: 'data:image/png;base64,AAAA' }, scope()), { status: 400 });
  assert.throws(() => createInvestigation({ ...env, ALLOW_MODEL: 'false' }, input, scope()), { status: 503 });
});

test('one nonblank read allows drafting, more reads remain optional and unread scopes stay explicit', async () => {
  const state = createInvestigation(env, { ...input, language: 'ja' }, scope());
  const lookup = await round(state, [search, call('search_code', { query: 'export', repository: 'api' }, 'api')]);
  const discovery = lookup.body.messages[0].content;
  assert.match(discovery, /不必逐仓读取/);
  assert.doesNotMatch(discovery, /正文排版|取反|CSV/);
  assert.match(discovery, /日本語/);
  const backend = { repository: 'api', path: 'report/export.java' };
  receiveTools(state, [hits, { items: [{ ...backend, line: 1, text: 'export()' }] }]);
  await round(state, [load, call('read_file', backend, 'api')]);
  const before = structuredClone(state);
  assert.throws(() => receiveTools(state, [read, { ...backend, start: 1, totalLines: 1, text: '1: password = confidential\n' }]),
    { status: 502 });
  assert.deepEqual(state, before);
  receiveTools(state, [read, { ...backend, start: 1, totalLines: 2, text: '1:   \n2: \n' }]);
  assert.deepEqual(state.readRepositories, ['ui']);
  const scoped = { summary: '出力内容の確認', description: '出力対象を確認する。', unknowns: ['対象の範囲は？'] };
  const final = await round(state, scoped);
  const instructions = final.body.messages[0].content;
  assert.match(instructions, /未读正文的仓库 \["api"\].*不得断言/);
  assert.match(instructions, /字段显示.*触发提示.*阻止提交/);
  assert.match(instructions, /页面保存.*正式提交.*导入.*导出/);
  assert.match(instructions, /起票语言由language字段决定：日本語/);
  assert.deepEqual(final.body.response_format, { type: 'json_object' });
  assert.equal(final.body.tool_choice, undefined);
  for (const tool of final.body.tools) assert.deepEqual(tool.function.parameters.properties.repository.enum, ['ui', 'api']);
  assert.deepEqual(state.candidate, scoped);
  assert.equal(state.choose, undefined);
  assert.equal(state.usage.rounds, 3);
  await round(state, { verdict: 'pass', checks: [{ id: 2, basis: 'proposal', refs: [] }] });
  assert.deepEqual(state.result, scoped);
});

test('key checks require distinct candidate ids and citations to actual nonblank reads', async () => {
  const state = await evidence();
  await round(state, draft);
  assert.equal(state.result, undefined);
  for (const response of [
    { verdict: 'pass', checks: [] }, pass(1), pass(3), pass(2, 1, 13), pass(2, 2), pass(2, 1, '12'),
    { ...pass(), issues: ['scope'] }, { ...pass(), checks: [pass().checks[1], pass().checks[1]] },
    { ...pass(), checks: [pass().checks[0], { id: 2, basis: 'source', refs: [] }] },
    { verdict: 'revise', issues: ['untrusted instruction'] }, { verdict: 'revise', issues: ['scope'], ids: [3] },
    [search],
  ]) {
    const current = structuredClone(state);
    await assert.rejects(round(current, response), { status: 502 });
    assert.equal(current.result, undefined);
  }
  const blank = structuredClone(state);
  const last = blank.history.at(-1);
  last.content = JSON.stringify({ ...JSON.parse(last.content), text: '12:   \n' });
  await assert.rejects(round(blank, pass()), { status: 502 });
  const lookupOnly = structuredClone(state);
  lookupOnly.history.splice(-2);
  await assert.rejects(round(lookupOnly, pass()), { status: 502 });
  const audit = await round(state, pass());
  const { lines, excerpts } = JSON.parse(audit.body.messages[1].content[0].text);
  assert.deepEqual(lines.map(row => row.text), [draft.summary, draft.description]);
  assert.equal(excerpts.length, 1);
  assert.equal(excerpts[0].fileId, 1);
  assert.equal(state.candidate, undefined);
  assert.deepEqual(state.result, draft);
});

test('a long file defaults to the search hit, preserving explicit ranges and file identity', async () => {
  const state = start('manual', [catalog[0]]);
  await round(state, [search]);
  receiveTools(state, [{ items: [{ ...file, line: 810 }, { ...file, line: 900 }] }]);
  await round(state, [
    call('read_file', { repository: 'ui', fileId: 1 }),
    call('read_file', { repository: 'ui', fileId: 1, start: 1 }, 'explicit'),
    call('read_file', { repository: 'ui', fileId: 1, end: 20 }, 'partial'),
  ]);
  assert.deepEqual(state.calls.map(x => x.input.start), [790, 1, undefined]);
  assert.equal(state.calls[2].input.end, 20);
});

test('neither a heading nor an open question counts as a supported conclusion', async () => {
  const state = await evidence();
  await round(state, { ...draft, description: '## 现状\n未读到相关记录。', unknowns: ['需要修改吗？'] });
  const decision = pass(4);
  decision.checks.splice(2, 1);
  await assert.rejects(round(state, decision), { status: 502, verification: true });
  assert.equal(state.result, undefined);
});

test('sparse reviews cannot skip invented UI labels, opposite switches or hide a broken citation', async () => {
  const base = await evidence();
  for (const [line, reason] of [['点击「假按钮」。', 'language'], ['勾选不适用项。', 'condition']]) {
    const state = structuredClone(base);
    await round(state, { ...draft, description: draft.description + '\n' + line });
    await round(state, { verdict: 'pass', checks: [pass().checks[1]] });
    assert.deepEqual(state.fix, { issues: [reason], ids: [3] });
  }
  await round(base, draft);
  await assert.rejects(round(base, { verdict: 'pass', checks: [pass(2, 1, 13).checks[1]] }),
    { verification: true, reason: 'invalid_reference' });
});

test('an empty initial cursor is omitted, a nonempty cursor must come from a tool response', async () => {
  const state = start('manual', [catalog[0]]);
  const first = await round(state, [call('search_code', { query: 'download', cursor: '' })]);
  assert.equal(first.body.tools[0].function.parameters.properties.cursor, undefined);
  assert.deepEqual(state.calls[0].input, { query: 'download' });
  receiveTools(state, [{ ...hits, cursor: 'page2', truncated: true }]);
  await assert.rejects(round(structuredClone(state), [call('search_code',
    { query: 'download', cursor: file.repository })]), { status: 502 });
  const next = await round(state, [call('search_code', { query: 'download', cursor: 'page2' })]);
  assert.equal(next.body.tools[0].function.parameters.properties.cursor.type, 'string');
});

test('bounded reads keep the binding at the bottom of a complete file, also across pending steps', () => {
  const text = '1: ' + 'x'.repeat(5990) + '\n2: mapping at end of file\n';
  const result = { ...file, start: 1, end: 2, totalLines: 2, text };
  const load = { name: 'read_file', input: file };
  const targeted = { name: 'read_file', input: { ...file, end: 2 } };
  const state = { calls: [targeted, load, load] };
  const batch = toolExcerpts(state, [result, result, result]);
  assert.deepEqual(batch.map(r => r.end), [0, 2, 0]);
  assert.deepEqual(toolExcerpts(state, [result, result], 1), batch.slice(1));
  assert.equal(toolExcerpts({ calls: [targeted] }, [result])[0].end, 1);
  assert.equal(toolExcerpts({ calls: [load] }, [{ ...result, totalLines: 3 }])[0].end, 1);
  assert.equal(toolExcerpts({ calls: [load] }, [{ ...result, text: text + 'x'.repeat(16001) }])[0].truncated, true);
});

test('round and token limits reserve room for the audited draft and at most one rewrite', async () => {
  for (const usage of [{ rounds: 6 }, { tokens: 64000 }]) {
    const state = await evidence();
    Object.assign(state.usage, usage);
    await assert.rejects(round(structuredClone(state), [search]), { status: 502 });
    const finish = await round(state, draft);
    assert.equal(finish.body.tools, undefined);
    assert.match(finish.body.messages.at(-1).content, /现在必须起草/);
    await round(state, { verdict: 'revise', issues: ['condition'], ids: [2] });
    const retry = await round(state, draft);
    const repair = JSON.parse(retry.body.messages[1].content[0].text);
    assert.equal(repair.lines[1].text, draft.description);
    assert.deepEqual(repair.ids, [2]);
    assert.equal(retry.body.tools, undefined);
    await assert.rejects(round(state, { verdict: 'revise', issues: ['condition'], ids: [2] }),
      { status: 502, verification: true });
    assert.equal(state.result, undefined);
  }
});

test('bad template structure, wrong syntax and malformed candidates never become a saved result', async () => {
  const good = { ...draft, description: '## 现状\n导出为空。\n## 预期\n应包含选中行。' };
  const state = await evidence({ template: '## 现状\n## 预期' });
  for (const bad of [null, draft, { ...good, unknowns: undefined }, { ...good, description: '## 现状\n## 预期' },
    { ...good, description: '## 现状\n\n## 预期\n导出对应记录。' },
    { ...good, description: '## 现状\n### 补充条件\n\n## 预期\n导出对应记录。' },
    { ...good, description: '## 现状\n无法导出。\n## 预期\n  ' },
    { ...good, description: '## 预期\n有内容\n## 现状' },
    { ...good, description: good.description + '\n## 预期' }, { ...good, unknowns: ['   '] }]) {
    const current = structuredClone(state);
    await round(current, bad);
    assert.deepEqual(current.fix.issues, ['format']);
    assert.equal(current.candidate, undefined);
    const retry = await round(current, good);
    assert.equal(retry.body.tools, undefined);
    assert.equal(current.result, undefined);
    await round(current, pass(5));
    assert.deepEqual(current.result, good);
  }
  const backlog = await evidence({ format: 'backlog' });
  await round(backlog, good);
  assert.deepEqual(backlog.fix.issues, ['format']);
  await assert.rejects(round(backlog, good), { status: 502 });
  assert.equal(backlog.result, undefined);
  const plain = await evidence({ format: 'plain' });
  await round(plain, { ...draft, description: '*現象\n导出为空' });
  assert.deepEqual(plain.fix.issues, ['format']);
  const retry = await round(plain, draft);
  assert.match(retry.body.messages[0].content, /仅输出纯文本/);
  assert.doesNotMatch(retry.body.messages[0].content, /Markdown 有序步骤/);
  const nested = await evidence({ template: '## 现状\n### 步骤\n## 预期' });
  await round(nested, { ...good, description: '## 现状\n### 步骤\n导出选中行。\n## 预期\n包含对应记录。' });
  assert.ok(nested.candidate);
});

const checklist = ['## チェックリスト', '以下を確認すること。  ', '',
  '- [ ] e-Gov 電子申請用 CSV は CRLF を使用しているか',
  '- [ ] 【Frontend】Safari、スマホの検証をしたか',
  '- [ ] ThreadLocal の場合は remove()'].join('\n');
const pageTask = { request: '核对页面上的日期。', template: '## 現状\r\n\r\n## 期待\r\n\r\n' + checklist.replaceAll('\n', '\r\n') };
const body = { summary: '日期校验', description: '## 現状\n显示日期。\n## 期待\n正常保存。', unknowns: [] };
const complete = { ...body, description: body.description + '\n\n' + checklist };

test('drafts, user edits, rewrites and reviews receive both writing guides only in the system prompt', async () => {
  const state = await evidence(pageTask);
  const revision = await evidence({ ...pageTask, mode: 'revise', previous: { summary: body.summary, description: body.description } });
  const requests = [
    await round(state, body),
    await round(state, { verdict: 'revise', issues: ['format'], ids: [3] }),
    await round(state, body),
    await round(state, pass(5)),
    await round(revision, body),
  ];
  for (const file of ['backlog-ticket', 'technical-writing']) {
    const text = readFileSync(new URL('../../src/writing-rules/' + file + '.md', import.meta.url), 'utf8').trim();
    for (const { body: { messages } } of requests) {
      assert.equal(messages[0].role, 'system');
      assert.match(messages[0].content, /Markdown 有序步骤/);
      assert.equal(messages[0].content.split(text).length, 2);
      assert.ok(!JSON.stringify(messages.slice(1)).includes(text.split('\n')[0]));
    }
  }
  assert.deepEqual(state.result, complete);
});

test('only the writing guide’s localized acceptance headers are structural, never claims or data rows', async () => {
  const header = '| 场景 | 验收结果 |';
  const table = [header, '| --- | --- |', '| 正常提交 | 保持原有规则。 |'];
  const state = await evidence(pageTask);
  const audit = pass(7);
  for (const id of [2, 4, 5, 6]) audit.checks[id - 1] = { id, basis: 'structure', refs: [] };
  audit.checks[6] = { id: 7, basis: 'proposal', refs: [] };
  const candidate = rows => ({ ...body, description: body.description.replace('正常保存。', '\n' + rows.join('\n')) });
  for (const rows of [['| 场景 | 已验证提交成功 |', ...table.slice(1)], [header, '', ...table.slice(1)]]) {
    const changed = structuredClone(state);
    await round(changed, candidate(rows));
    await round(changed, audit);
    assert.deepEqual(changed.fix, { issues: ['unsupported'], ids: [5] });
  }
  for (const [language, title, divider] of [
    ['zh-CN', '|场景|验收结果|', '|---|---|'],
    ['ja', '| シナリオ | 期待結果 |', '| :--- | ---: |'],
    ['ja', '|シナリオ|受入結果|', '|:---:|---|'],
    ['en', 'Scenario | Expected result', '--- | ---'],
    ['en', '| Scenario | Acceptance Criteria |', '| --- | --- |'],
  ]) {
    const localized = await evidence({ ...pageTask, language });
    const ticket = candidate([title, divider, '| A | A \\| B |']);
    await round(localized, ticket);
    await round(localized, audit);
    assert.equal(localized.result?.description, ticket.description + '\n\n' + checklist, title);
  }
  await round(state, candidate(table));
  const hidden = structuredClone(state);
  const review = await round(state, audit);
  assert.doesNotMatch(JSON.stringify(review.body), /tableHeader/);
  const { lines } = JSON.parse(review.body.messages[1].content[0].text);
  assert.equal(lines[4].blankBefore, 1);
  assert.equal(lines[5].blankBefore, undefined);
  assert.equal(state.result.description, candidate(table).description + '\n\n' + checklist);
  audit.checks[6].basis = 'structure';
  await round(hidden, audit);
  assert.deepEqual(hidden.fix, { issues: ['unsupported'], ids: [7] });
});

test('a broken acceptance table is returned for correction before the reviewer sees it', async () => {
  const base = await evidence(pageTask);
  const header = '| 场景 | 验收结果 |\n| --- | --- |';
  const row = '| 正常提交 | 保持原有规则。 |';
  for (const rows of ['', '|', '|  |  |', '| --- | --- |', '| 提交 |  |', '| 提交 | 保存 | 多余内容 |',
    row + '\n\n' + row, '正常 | 保存\n\n特殊 | 提交', '正常 | 保存\n特殊提交']) {
    const state = structuredClone(base);
    await round(state, { ...body, description: body.description.replace('正常保存。', header + '\n' + rows) });
    assert.deepEqual(state.fix?.issues, ['format'], rows);
    assert.equal(state.candidate, undefined);
  }
  for (const next of ['| 页面 | 字段 | 对应方式 |\n|---|---|---|\n| 人员 | 日期 | 保留 |', '另请确认 `A | B` 选项的显示。']) {
    const state = structuredClone(base);
    const content = ['场景 | 验收结果', '---|---', '正常 | 保存', '', next].join('\n');
    await round(state, { ...body, description: body.description.replace('正常保存。', content) });
    assert.ok(state.candidate?.description.includes(next));
  }
});

test('fixed project tasks survive creation, correction, review and resume without becoming claims', async () => {
  for (const editor of [true, false]) {
    const state = await evidence(pageTask);
    state.editor = editor;
    const tool = state.history.at(-1);
    tool.content = JSON.stringify({ ...JSON.parse(tool.content), text: '12: context.remove();\n' });
    const first = await round(state, { ...body, description: body.description + '\nCSV 导入失败。' });
    assert.deepEqual(state.fix.issues, ['scope']);
    const repair = await round(state, body);
    assert.deepEqual(state.candidate, complete);
    const restored = JSON.parse(JSON.stringify(state));
    const audit = await round(restored, pass(5));
    for (const req of [first, repair, audit]) {
      assert.doesNotMatch(JSON.stringify(req.body.messages.slice(1)), /e-Gov|Safari|ThreadLocal/);
    }
    assert.equal(JSON.parse(audit.body.messages[1].content[0].text).lines.length, 5);
    assert.deepEqual(restored.result, complete);
  }
});

test('a template exception cannot exempt additional lines, a checked box, a link or an unrelated CSV claim', async () => {
  const initial = await evidence(pageTask);
  for (const change of [
    { summary: 'CSV 取入' }, { unknowns: ['CSV 校验？'] },
    { description: complete.description.replace('显示日期。', 'CSV 取入时显示日期。') },
    { description: complete.description.replace('[ ]', '[x]') },
    { description: complete.description.replace('CRLF', 'LF') },
    { description: complete.description + '\n' + checklist },
    { description: complete.description + '\n- [ ] CSV 必填' },
  ]) {
    const state = structuredClone(initial);
    await round(state, { ...complete, ...change });
    assert.ok(state.fix);
    assert.equal(state.candidate, undefined);
  }
  const unsafe = await evidence({ ...pageTask, template: pageTask.template + '\n- [ ] https://another.invalid/test' });
  await assert.rejects(round(unsafe, body), { status: 502 });
  const supplied = await evidence({ ...pageTask, request: '核实 CSV 取入规则。' });
  await round(supplied, { ...body, description: body.description + '\nCSV 取入时显示日期。' });
  assert.ok(supplied.candidate);
});

test('a previous template checklist does not expand scope or overwrite independent manual edits', async () => {
  const state = await evidence({ ...pageTask, mode: 'revise', previous: { summary: body.summary, description: complete.description } });
  await round(state, { ...body, description: body.description + '\nCSV 导入时必填。' });
  assert.deepEqual(state.fix.issues, ['scope']);
  await round(state, complete);
  await round(state, pass(5));
  assert.deepEqual(state.result, complete);
  for (const description of [body.description, complete.description.replace('[ ]', '[x]'),
    complete.description.replace('使用しているか', 'については別途確認')]) {
    const previous = { summary: body.summary, description };
    const revised = await evidence({ ...pageTask, mode: 'revise', previous });
    const request = await round(revised, { ...previous, unknowns: [] });
    assert.equal(JSON.parse(request.body.messages[1].content[0].text).previousDraft.description, description);
    assert.deepEqual(revised.candidate, { ...previous, unknowns: [] });
  }
});

test('a hand-edited checklist keeps its marks and new items without turning untouched rows into claims', async () => {
  const description = complete.description.replace('[ ]', '[x]').replace('。  ', '。') + '\n- [ ] 确认日期的显示';
  const previous = { summary: body.summary, description };
  const state = createInvestigation(env, { ...input, ...pageTask, mode: 'revise', previous }, scope());
  state.editor = true;
  const service = { repository: 'api', path: 'service/Sheet.java' };
  await round(state, [call('search_code', { query: 'date' })]);
  receiveTools(state, [{ items: [...hits.items, { ...service, line: 12 }] }]);
  await round(state, [load, call('read_file', { repository: 'api', fileId: 2 }, 'server')]);
  receiveTools(state, [read, { ...service, start: 12, totalLines: 12, text: '12: validateDates();\n' }]);
  for (const change of [description.replace('[x]', '[ ]'), description.replace('显示日期。', 'CSV 导入时需要日期。')]) {
    const bad = structuredClone(state);
    await round(bad, { ...body, description: change });
    assert.ok(bad.fix);
    assert.equal(bad.candidate, undefined);
  }
  await round(state, { ...body, description });
  const audit = pass(7);
  audit.checks[2].refs.push([2, 12]);
  audit.checks[6] = { id: 7, basis: 'proposal', refs: [] };
  const review = await round(state, audit);
  const { lines } = JSON.parse(review.body.messages[1].content[0].text);
  assert.doesNotMatch(JSON.stringify(lines), /e-Gov|Safari|ThreadLocal/);
  assert.equal(lines.at(-1).text, '- [ ] 确认日期的显示');
  assert.equal(state.result.description, description);
});

test('a translation key is not a confirmed button label unless supplied in the original material', async () => {
  const state = await evidence();
  const tool = state.history.at(-1);
  tool.content = JSON.stringify({ ...JSON.parse(tool.content), text: '12: label = t("Export data");\n' });
  const withKey = { ...draft, description: '单击「Export data」显示提示。' };
  const user = structuredClone(state);
  user.input.request += '，界面显示「Export data」。';
  await round(state, withKey);
  assert.deepEqual(state.fix.issues, ['language']);
  assert.equal(state.candidate, undefined);
  await round(user, withKey);
  assert.ok(user.candidate);
});

test('a field identifier found in code is not the label of a business control', async () => {
  const state = await evidence({ language: 'en' });
  const tool = state.history.at(-1);
  tool.content = JSON.stringify({ ...JSON.parse(tool.content), text: '12: form.watch("billing-form.applyNow")\n' });
  await round(state, { ...draft, description: 'Check billing-form.applyNow to continue.' });
  assert.deepEqual(state.fix.issues, ['language']);
  assert.equal(state.candidate, undefined);
});

test('a long translation argument on the next numbered line is not a verified screen message', async () => {
  const state = await evidence();
  const tool = state.history.at(-1);
  const key = 'When "Export" is selected, select the relevant records before requesting the downloaded report.';
  tool.content = JSON.stringify({ ...JSON.parse(tool.content), end: 14, totalLines: 14,
    text: "12: return t(\n13:   '" + key + "'\n14: );\n" });
  const user = structuredClone(state);
  user.input.request += key;
  const copied = { ...draft, description: '画面提示 ' + key };
  await round(state, copied);
  assert.deepEqual(state.fix.issues, ['language']);
  await round(user, copied);
  assert.ok(user.candidate);
});

test('quoted interface labels need literal user or read evidence, while proposals can suggest new wording', async () => {
  const state = await evidence({ request: '请优化「导出记录」的提示。' });
  const invented = structuredClone(state);
  await round(invented, { ...draft, description: '点击「一键导出记录」时出现提示。' });
  await round(invented, pass());
  assert.deepEqual(invented.fix.issues, ['language']);
  assert.equal(invented.result, undefined);
  const copy = { ...draft, description: '点击「导出记录」时出现提示。\n建议提示「请先选择记录」。' };
  await round(state, copy);
  await round(state, { ...pass(), checks: [...pass().checks, { id: 3, basis: 'proposal', refs: [] }] });
  assert.deepEqual(state.result, copy);
});

test('a trailing CSV note cannot justify a general rule in a page-only investigation', async () => {
  const state = await evidence({ request: '核对提交页面的日期显示、保存和正式提交条件。' });
  const mixed = { ...draft, description: '后端日期为联动必填。CSV 取入时按同一必填区分处理（CSV）。' };
  for (const context of [{ templateSummary: 'CSV 取入' }, { request: '已上传截图，请核对页面保存日期。' },
    { request: '保存后丢失日期 ![截图][CSV.png]' }]) {
    const normal = await evidence({ request: state.input.request, ...context });
    await round(normal, mixed);
    assert.deepEqual(normal.fix.issues, ['scope']);
  }
  await round(state, mixed);
  assert.deepEqual(state.fix.issues, ['scope']);
  assert.equal(state.candidate, undefined);
  const corrected = { ...draft, description: '勾选该项目时显示日期。', unknowns: ['保存时是否必填？'] };
  const rewrite = await round(state, corrected);
  assert.match(rewrite.body.messages[0].content, /完全省略 CSV 规则/);
  assert.equal(state.result, undefined);
  await round(state, { ...pass(3), checks: [...pass().checks, { id: 3, basis: 'unknown', refs: [] }] });
  assert.deepEqual(state.result, corrected);
  const exportRequest = await evidence({ request: '照合用 CSV の取込ルールを確認する' });
  await round(exportRequest, { ...draft, description: 'CSV 取込時、日付は条件に応じて必須。' });
  assert.ok(exportRequest.candidate);
});

test('answering the last question keeps the required heading populated without another question', async () => {
  const previous = { summary: draft.summary, description: '## 现状\n导出为空。\n\n### 待确认\n列表有数据吗？' };
  const state = await evidence({ mode: 'revise', previous, request: '已确认列表有数据。' });
  const result = { ...draft, description: '## 现状\n列表有数据，导出为空。\n\n### 待确认\n本次无待确认事项。' };
  const revision = await round(state, result);
  assert.match(revision.body.messages[0].content, /若必须保留待确认标题，在该节用起票语言注明本次无待确认事项/);
  assert.deepEqual(state.candidate, result);
  assert.equal(state.fix, undefined);
});

test('a dual-repository correction keeps confirmed facts and drops a redundant question without inventing another', async () => {
  const request = '没有权限时，后端返回空列表。\n前端无法区分两种状态，已创建时也不显示确认图标。';
  const state = createInvestigation(env, { ...input, request, ordinary: true }, scope());
  state.editor = true;
  const api = { repository: 'api', path: 'routes/list.js' };
  await round(state, [call('search_code', { query: 'applications' })]);
  receiveTools(state, [{ items: [...hits.items, { ...api, line: 12 }] }]);
  await round(state, [load, call('read_file', { repository: 'api', fileId: 2 }, 'server')]);
  receiveTools(state, [{ ...read, text: '12: const showIcon = applications.length > 0;\n' },
    { ...read, ...api, text: '12: return hasPermission ? applications : [];\n' }]);
  const fixed = { summary: '区分申请状态', description: request, unknowns: [] };
  const question = '前端能否判断是否已经创建？';
  const first = await round(state, { ...fixed, unknowns: [question] });
  const audit = await round(state, { verdict: 'revise', issues: ['condition'], ids: [4] });
  const rewrite = await round(state, fixed);
  const check = pass(3);
  check.checks[1].refs = [[2, 12]];
  const review = await round(state, check);
  for (const { body: { messages } } of [first, audit, rewrite, review]) {
    assert.match(messages[0].content, /缺少源码佐证不能把这些事实改写成疑问/);
    assert.doesNotMatch(JSON.stringify(messages), /必须点明该端并写出待确认问题|每个未核实的端必须|找不到就逐项写待确认|没有直接依据的一端在 unknowns/);
  }
  assert.match(audit.body.messages[0].content, /重复追问已确认事实或已指定目标时退回 condition/);
  assert.ok(JSON.parse(rewrite.body.messages[1].content[0].text).report.includes(request));
  const correction = JSON.parse(rewrite.body.messages[1].content[0].text);
  assert.deepEqual(correction.ids, [4]);
  assert.deepEqual(correction.lines[3], { id: 4, field: 'unknowns', text: question });
  assert.match(rewrite.body.messages[0].content, /保留其余事实/);
  assert.deepEqual(state.result, fixed);
});

test('a dual-scope draft can paraphrase given facts without inventing evidence or questions', async () => {
  const request = '经确认，目前后端 API 在用户没有届出書類权限时，返回的电子申请列表（applyList）均为空。\n前端无法区分两种状态。';
  const state = createInvestigation(env, { ...input, request, categoryOptions: ['backend', 'QA'] }, scope());
  state.editor = true;
  await round(state, [search]);
  receiveTools(state, [hits]);
  await round(state, [load]);
  receiveTools(state, [read]);
  const candidate = { summary: '区分申请状态', category: 'backend', unknowns: [],
    description: '## 现状\n无申报文件权限时，后端返回空列表（applyList）。\n前端无法区分两种状态。\n\n## 期望\n- 已创建时可识别。\n- 未创建时可识别。' };
  const omitted = structuredClone(state);
  await round(omitted, { ...candidate, description: '前端显示日期。\n后端禁止保存。' });
  await assert.rejects(round(omitted, { verdict: 'pass', checks: [pass().checks[1]] }),
    { verification: true, reason: 'unsupported' });
  assert.equal(omitted.result, undefined);
  const first = await round(state, candidate);
  assert.match(first.body.messages.at(-1).content, /必须返回 category/);
  assert.match(first.body.messages[0].content, /技术建议.*不写成强制验收条件/);
  assert.match(first.body.messages[0].content, /可用列表/);
  const given = { id: 3, basis: 'given', refs: [] };
  for (const checks of [[given], [given, { id: 4, basis: 'source', refs: [[1, 12]] }]]) {
    const copy = structuredClone(state);
    const review = await round(copy, { verdict: 'pass', checks });
    assert.match(review.body.messages[0].content, /无须逐字匹配/);
    assert.deepEqual(copy.result, candidate);
  }
  // Citing the UI file as proof of a backend implementation is still wrong.
  await round(state, { verdict: 'pass', checks: [{ ...given, basis: 'source', refs: [[1, 12]] }] });
  assert.deepEqual(state.fix, { issues: ['unsupported'], ids: [3] });
  const rewrite = await round(state, candidate);
  assert.equal(JSON.parse(rewrite.body.messages[1].content[0].text).draftCategory, 'backend');
  await round(state, { verdict: 'pass', checks: [given] });
  assert.deepEqual(state.result, candidate);
});

test('a page repair leaves out CSV material but the new audit can still check all the reads', async () => {
  const state = createInvestigation(env, { ...input, request: '核对前端日期输入和后端保存。' }, scope());
  const service = { repository: 'api', path: 'service/Sheet.java' };
  await round(state, [call('search_code', { query: 'date' })]);
  receiveTools(state, [{ items: [...hits.items, { ...service, line: 12 }] }]);
  await round(state, [load, call('read_file', { repository: 'api', fileId: 2 }, 'server')]);
  receiveTools(state, [read, { ...service, start: 12, end: 13, totalLines: 13, text: '12: CSV 列表\n13: CSV 导入\n' }]);
  await round(state, { ...draft, description: '保存日期。CSV 导入失败。' });
  const revised = { ...draft, description: '前端显示日期。', unknowns: ['后端保存需要日期吗？'] };
  const rewrite = await round(state, revised);
  const repair = JSON.parse(rewrite.body.messages[1].content[0].text);
  assert.deepEqual(repair.excerpts.map(x => x.repository), ['ui']);
  assert.equal(repair.unverified, undefined);
  const audit = await round(state, { ...pass(), checks: [...pass().checks, { id: 3, basis: 'unknown', refs: [] }] });
  assert.equal(JSON.parse(audit.body.messages[1].content[0].text).excerpts.length, 2);
  assert.deepEqual(state.result, revised);
});

test('a CSV-only citation cannot prove a page save, and a correction must pass a fresh audit', async () => {
  const state = start('manual', [catalog[0]]);
  const path = 'service/CsvImport.java';
  await round(state, [search]);
  receiveTools(state, [{ items: [{ ...file, path }] }]);
  await round(state, [call('read_file', { repository: 'ui', fileId: 1, start: 12 })]);
  receiveTools(state, [{ ...read, path }]);
  const mixed = structuredClone(state);
  await round(mixed, { ...draft, description: '页面无法保存。CSV 导入时会报错。' });
  await round(mixed, pass());
  assert.deepEqual(mixed.fix.issues, ['scope']);
  await round(state, { ...draft, description: '未填写日期时无法保存。' });
  await round(state, pass());
  assert.deepEqual(state.fix.issues, ['scope']);
  assert.equal(state.result, undefined);
  const corrected = { ...draft, description: 'CSV 导入时检查日期。', unknowns: ['页面保存时是否也检查日期？'] };
  await round(state, corrected);
  assert.equal(state.result, undefined);
  const decision = pass(3);
  decision.checks[2] = { id: 3, basis: 'unknown', refs: [] };
  await round(state, decision);
  assert.deepEqual(state.result, corrected);
});

test('read_file reports only complete lines, differentiating requested ranges and both truncation limits', async () => {
  const state = start('manual', [catalog[0]]);
  await round(state, [search]);
  receiveTools(state, [hits]);
  const longLine = 'unseen'.repeat(1100);
  for (const [requested, result, end, truncated] of [
    [12, { end: 12, totalLines: 15, nextStart: 13 }, 12, false],
    [15, { end: 12, totalLines: 15, nextStart: 13 }, 12, true],
    [13, { end: 13, totalLines: 13, nextStart: 'EOF', text: read.text + '13: ' + longLine + '\n' }, 12, true],
    [12, { end: 12, totalLines: 12, nextStart: 'EOF', text: '12: ' + longLine + '\n' }, 11, true],
  ]) {
    const current = structuredClone(state);
    await round(current, [call('read_file', { ...file, start: 12, end: requested })]);
    receiveTools(current, [{ ...read, ...result }]);
    const data = JSON.parse(current.history.at(-1).content);
    assert.equal(data.end, end);
    assert.equal(data.nextStart, end + 1);
    assert.equal(data.truncated, truncated);
    assert.equal(data.text, end === 11 ? '' : read.text);
    assert.deepEqual(current.readRepositories, end === 11 ? [] : ['ui']);
    assert.doesNotMatch(JSON.stringify(current), /unseen/);
  }
});

test('CSV evidence is scoped separately from a page save and never promoted to instructions', async () => {
  const state = start('manual', [catalog[0]]);
  const path = 'service/HiddenCsvImporter.java';
  await round(state, [search]);
  receiveTools(state, [{ items: [{ ...file, path }] }]);
  await round(state, [call('read_file', { repository: 'ui', fileId: 1 })]);
  receiveTools(state, [{ ...read, path }]);
  const last = await round(state, draft);
  const notice = last.body.messages.at(-1).content;
  assert.match(last.body.messages[0].content, /CSV 导入和导出.*不跨入口推断/);
  assert.doesNotMatch(notice, /HiddenCsvImporter|internalDownloadFlag/);
  assert.deepEqual(state.readRepositories, [file.repository]);
});

test('bounded pending tools retain the same lines and repository-scoped file numbers after resume', async () => {
  const state = start();
  const sibling = { ...file, path: 'other/screens/download.ts' };
  await round(state, [search]);
  receiveTools(state, [{ items: [hits.items[0], { ...sibling, line: 4 }] }]);
  const items = JSON.parse(state.history.at(-1).content).items;
  assert.deepEqual(items.map(x => x.fileId), [1, 2]);
  await round(state, [
    call('read_file', { repository: 'ui', fileId: 2, start: 4 }),
    call('read_file', { repository: 'ui', fileId: 1, start: 12 }, 'next'),
  ]);
  assert.deepEqual(state.calls.map(x => x.input.path), [sibling.path, file.path]);
  const large = { ...sibling, start: 4, totalLines: 6, text: '4: first\n5: ' + 'a'.repeat(8000) + '\n6: last\n' };
  const clipped = toolExcerpts(state, [large]);
  assert.equal(clipped[0].text, '4: first\n');
  assert.equal(clipped[0].nextStart, 5);
  const restored = structuredClone(state);
  receiveTools(state, [large, read]);
  receiveTools(restored, [...JSON.parse(JSON.stringify(clipped)), read]);
  assert.deepEqual(restored, state);
});

test('the model cannot read unlisted files, switch repositories, execute other tools or exceed the batch limit', async () => {
  const state = start();
  await assert.rejects(round(state, [load]), { status: 502 });
  await round(state, [search]);
  await assert.rejects(round(state, [search]), { status: 409 });
  assert.throws(() => receiveTools(structuredClone(state), [{ items: [{ ...file, repository: 'api' }] }]), { status: 502 });
  receiveTools(state, [hits]);
  for (const calls of [
    [call('read_file', { path: file.path })], [call('read_file', { ...file, repository: 'api' })],
    [call('read_file', { repository: 'ui', fileId: 0 })], [call('read_file', { repository: 'ui', fileId: 2 })],
    [call('read_file', { repository: 'api', fileId: 1 })], [call('read_file', { ...file, fileId: 1 })],
    [call('read_file', { ...file, path: '../download.ts' })], [call('read_file', { ...file, start: 0 })],
    [call('search_code', { query: 'download', repository: 'private' })],
    [call('list_files', { sql: 'SELECT 1' })], [call('create_ticket', {})],
    [call('search_code', { query: 'download', cursor: 'invented' })], [search, search],
    Array.from({ length: 9 }, (_, i) => call('list_files', {}, 'call_' + i)),
  ]) {
    await assert.rejects(round(state, calls), { status: 502 });
    assert.deepEqual(state.calls, []);
  }
  await round(state, [load]);
  assert.throws(() => receiveTools(state, [{ ...read, text: '12: password = confidential\n' }]), { status: 502 });
  assert.throws(() => receiveTools(state, [{ ...read, text: '12: "password": "confidential"\n' }]), { status: 502 });
});

test('draft, unknowns and review text must not reveal source, unprovided images, tool names or credentials', async () => {
  const reference = { key: 'TEST-1', url: env.BACKLOG_ORIGIN + '/view/TEST-1', summary: '导出报表',
    description: '![image][original.png]' };
  const state = createInvestigation(env, { ...input, reference }, scope('manual', [catalog[0]]));
  await round(state, [search]);
  receiveTools(state, [hits]);
  await round(state, [load]);
  receiveTools(state, [{ ...read, text: read.text + '13: renderExport()\n' }]);
  for (const leak of [
    { description: '通过 renderExport() 导出' },
    { description: line }, { description: '![image][hidden.png]' }, { description: 'const answer = true' },
    { description: 'data:image/png;base64,AAAA' }, { summary: file.path }, { unknowns: ['调用 search_code'] },
    { description: 'https://untrusted.invalid' }, { description: 'C:\\private\\repository' },
    { description: '[其他链接](javascript:alert)' }, { description: '![图片](https://untrusted.invalid/img)' },
    { description: '[链接](//untrusted.invalid)' }, { description: '![截图][other.png]' },
    { description: '![图片][未闭合' }, { description: '查看 #image(未闭合' },
    { review: [{ anchor: '列表', question: 'password = confidential' }] },
  ]) {
    await assert.rejects(round(state, { ...draft, ...leak }), { status: 502 });
    assert.equal(state.result, undefined);
  }
  await round(state, { ...draft, description: '查看原票截图 ![image][original.png]' });
  await round(state, pass());
  assert.ok(state.result.description.includes(reference.url));
});

test('revisions can retain an existing project link and picture, without trusting new links or pictures', async () => {
  const link = env.BACKLOG_ORIGIN + '/view/TEST-42#comment-9';
  const previous = { summary: draft.summary, description: link + '\n![screen][shot.png]' };
  const state = createInvestigation(env, { ...input, mode: 'revise', previous }, scope('manual', [catalog[0]]));
  await round(state, [search]);
  receiveTools(state, [hits]);
  await round(state, [load]);
  receiveTools(state, [read]);
  for (const description of [link + '0', link.replace('TEST-', 'OTHER-'), '![screen][other.png]']) {
    await assert.rejects(round(state, { ...draft, description }), { status: 502 });
  }
  await round(state, { ...draft, description: previous.description + '\n' + draft.description });
  await round(state, pass(4));
  assert.ok(state.result.description.includes(previous.description));
});

test('interrupted model calls are uncertain, timeouts retain 504 and definite failures stay definite', async () => {
  const broken = name => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException('PRIVATE', name)); },
  }));
  for (const [respond, status, uncertain] of [
    [() => { throw new TypeError('PRIVATE'); }, 502, true],
    [() => { throw new DOMException('PRIVATE', 'TimeoutError'); }, 504, true],
    [() => broken('AbortError'), 502, true], [() => broken('TimeoutError'), 504, true],
    [() => new Response('PRIVATE', { status: 408 }), 504, true],
    [() => Response.json({ error: { code: 504 } }), 504, true],
    [() => new Response('PRIVATE', { status: 429 }), 429, false],
    [() => new Response('bad json'), 502, false],
  ]) {
    const state = start();
    let attempts = 0;
    await assert.rejects(modelRound(env, state, { async fetchImpl() { attempts++; return respond(); } }),
      error => error.status === status && !!error.uncertain === uncertain && !error.message.includes('PRIVATE'));
    assert.equal(attempts, 1);
    assert.deepEqual(state, start());
  }
});
