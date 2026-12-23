import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundle the same two writing-rule files as the Worker. No outbound requests in these tests.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../worker/ai.js', import.meta.url))],
  platform: 'browser', format: 'esm', bundle: true, write: false, loader: { '.md': 'text' },
});
const { aiCapabilities, generate, analyze, prepareGenerate, prepareAnalyze } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
const env = {
  BACKLOG_ORIGIN: 'https://fixture.backlog.com', ALLOW_MODEL: 'true',
  MODEL_NAME: 'sample/ticket', VISION_MODEL_NAME: 'sample/vision', MODEL_API_KEY: 'MODEL_KEY_PRIVATE',
  SESSION_KEY: 'SESSION_PRIVATE', BACKLOG_CLIENT_SECRET: 'BACKLOG_PRIVATE',
};
const input = { mode: 'draft', request: '打印空白', language: 'zh-CN', format: 'markdown', issueType: '', template: '' };
const draft = { summary: '打印空白', description: '打印文件时内容为空。', unknowns: [] };
const issue = { key: 'TEST-1', url: env.BACKLOG_ORIGIN + '/view/TEST-1', summary: '打印异常',
  description: '![image][from-source.png]\n#image(old.png)\n```\n#image(literal.png)\n```' };
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = { name: 'local-only.png', dataUrl: png };
function response(result, extra = {}, finish = 'stop') {
  return Response.json({ choices: [{ finish_reason: finish,
    message: { role: 'assistant', content: JSON.stringify(result), reasoning: 'PRIVATE_REASONING', ...extra } }] });
}
function mock(result) {
  const calls = [];
  return {
    calls,
    async fetchImpl(url, options) {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return typeof result === 'function' ? result() : response(result);
    },
  };
}
function status(code) {
  return error => error.status === code && error.message === 'Model request failed';
}

test('model access requires an explicit switch, a server key and an explicitly configured model for each capability', async () => {
  const disabled = { ai: false, vision: false, models: [] };
  const text = { ai: true, vision: false, models: [{ id: env.MODEL_NAME, name: env.MODEL_NAME }] };
  const provider = mock(draft);
  for (const change of [{ ALLOW_MODEL: true }, { ALLOW_MODEL: 'false' }, { MODEL_API_KEY: undefined },
    { MODEL_API_KEY: '  ' }, { MODEL_NAME: undefined, VISION_MODEL_NAME: '' }]) {
    const config = { ...env, ...change };
    assert.deepEqual(aiCapabilities(config), disabled);
    await assert.rejects(generate(config, input, provider), status(503));
    await assert.rejects(analyze(config, image, provider), status(503));
  }
  assert.deepEqual(aiCapabilities({ ...env, MODEL_NAME: 'https://elsewhere.invalid/' }), { ...disabled, vision: true });
  assert.deepEqual(aiCapabilities({ ...env, VISION_MODEL_NAME: undefined }), text);
  assert.deepEqual(aiCapabilities(env), { ...text, vision: true });
  assert.equal(provider.calls.length, 0);
});

test('validation occurs before spending a model slot, and preparing a request never contacts the provider', async () => {
  const provider = mock(draft);
  assert.throws(() => prepareGenerate(env, { ...input, tools: [] }, provider), status(400));
  assert.throws(() => prepareAnalyze(env, { ...image, dataUrl: 'invalid' }, provider), status(400));
  const generateLater = prepareGenerate(env, input, provider);
  const analyzeLater = prepareAnalyze(env, image, provider);
  assert.equal(typeof analyzeLater, 'function');
  assert.equal(provider.calls.length, 0);
  assert.deepEqual(await generateLater(), draft);
  assert.equal(provider.calls.length, 1);
});

test('draft requests use only the pinned model, shared writing rules, category and template, with no tools or raw output', async () => {
  const provider = mock({ ...draft, summary: '【QA】打印空白 /Frontend名/Backend名',
    description: ['## 現象', { orderedSteps: ['打印', '打开文件'] }, '## 期待\n显示内容'],
    source: { evidence: ['PRIVATE_EVIDENCE'] }, reasoning: 'PRIVATE_REASONING', assignee: 'not-selected' });
  const result = await generate(env, { ...input, model: env.MODEL_NAME, category: 'QA', issueType: 'バグ',
    templateSummary: '【QA】印刷', template: '## 現象\n（请描述现象）\n## 期待' }, provider);
  assert.deepEqual(result, { summary: '【QA】打印空白', description: '## 現象\n\n1. 打印\n2. 打开文件\n\n## 期待\n显示内容', unknowns: [] });
  const [req] = provider.calls;
  assert.equal(req.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(req.headers.Authorization, 'Bearer ' + env.MODEL_API_KEY);
  assert.equal(req.method, 'POST');
  assert.equal(req.redirect, 'manual');
  assert.ok(req.signal instanceof AbortSignal);
  assert.equal(req.body.model, env.MODEL_NAME);
  assert.equal(req.body.tools, undefined);
  assert.doesNotMatch(JSON.stringify(req.body), /PRIVATE|请描述现象/);
  const [system, user] = req.body.messages;
  assert.match(system.content, /工单内容（backlog-ticket）/);
  assert.match(system.content, /正文排版（technical-writing）/);
  assert.match(system.content, /无代码工具/);
  const data = JSON.parse(user.content[0].text);
  assert.equal(data.template.summary, '【QA】印刷');
  assert.equal(data.template.description, '## 現象\n## 期待');
  assert.equal(data.source, '源码未读取');
});

test('a reference alone defaults to a frontend ticket and links to the original attachments outside code', async () => {
  for (const request of ['', issue.key, issue.key.toLowerCase(), issue.url, issue.url.toLowerCase()]) {
    const provider = mock(draft);
    await generate(env, { ...input, reference: issue, request }, provider);
    const data = JSON.parse(provider.calls[0].body.messages[1].content[0].text);
    assert.match(data.report, /前端配合工单/);
    assert.doesNotMatch(data.references.issue.description, /from-source|old.png/);
    assert.ok(data.references.issue.description.includes(issue.url));
    assert.ok(data.references.issue.description.includes('#image(literal.png)'));
  }
  const cleared = mock(draft);
  await generate(env, { ...input, reference: null }, cleared);
  assert.equal(JSON.parse(cleared.calls[0].body.messages[1].content[0].text).references, undefined);
});

test('both editor paths send every reference in order and link each image to its own source', async () => {
  const { editorDraft } = await import('../../src/core/editor-draft.js');
  const other = { ...issue, key: 'TEST-2', url: env.BACKLOG_ORIGIN + '/view/TEST-2', description: '#image(two.png)' };
  const source = { ...input, request: '', reference: [issue, other], material: '补充' };
  for (const editor of [false, true]) {
    const provider = mock(draft);
    await generate(env, editor ? editorDraft(source).input : source, { ...provider, editor, projectKey: 'TEST' });
    const data = JSON.parse(provider.calls[0].body.messages[1].content[0].text);
    assert.match(data.report, /前端配合工单/);
    assert.deepEqual(data.references.issues.map(row => row.key), ['TEST-1', 'TEST-2']);
    assert.ok(data.references.issues[0].description.includes(issue.url));
    assert.equal(data.references.issues[1].description, '（截图见原票 ' + other.url + '）');
    assert.equal(data.references.material, '补充');
    assert.equal(data.references.issue, undefined);
  }
  assert.equal(other.description, '#image(two.png)');
});

test('invalid, duplicate and oversized reference batches never reach the model', async () => {
  const provider = mock(draft);
  const batch = Array.from({ length: 6 }, (_, i) => ({
    ...issue, key: 'TEST-' + (i + 1), url: env.BACKLOG_ORIGIN + '/view/TEST-' + (i + 1),
  }));
  for (const reference of [[], [issue, issue], [issue, null], [issue, { ...batch[1], url: issue.url }],
    [issue, { ...batch[1], extra: true }], [issue, { ...batch[1], url: 'https://other.test/view/TEST-2' }], batch]) {
    await assert.rejects(generate(env, { ...input, reference }, provider), status(400));
  }
  await assert.rejects(generate(env, { ...input, reference: [issue, { ...batch[1], description: 'a'.repeat(40001) }] }, provider), status(413));
  assert.equal(provider.calls.length, 0);
  await generate(env, { ...input, reference: batch.slice(0, 5) }, provider);
  assert.equal(JSON.parse(provider.calls[0].body.messages[1].content[0].text).references.issues.length, 5);
});

test('a title edit keeps the exact body and revisions preserve the active branch instead of applying a new template', async () => {
  const previous = { summary: '标题', description: '## 现象\n原文！\n## 预期\n预期结果' };
  const provider = mock({ summary: '新标题', description: '错误替换正文', unknowns: ['另一份工单的提问'] });
  const title = await generate(env, { ...input, mode: 'title', previous, template: '## 不适用的新模板' }, provider);
  assert.deepEqual(title, { summary: '新标题', description: previous.description, unknowns: [] });
  const data = JSON.parse(provider.calls[0].body.messages[1].content[0].text);
  assert.equal(data.previousDraft.description, previous.description);
  assert.equal(data.references, undefined);
  assert.equal(data.template, undefined);
  await assert.rejects(generate(env, { ...input, mode: 'revise', previous },
    mock({ ...draft, description: '## 预期\n已修改\n## 现象\n原文！' })), status(502));
  const edited = await generate(env, { ...input, mode: 'revise', previous, template: '## 新模板' },
    mock({ ...draft, description: '## 现象\n原文！\n## 预期\n已修改' }));
  assert.match(edited.description, /已修改/);
  const translated = await generate(env, { ...input, mode: 'translate', request: '', language: 'ja',
    template: '## 现象', previous }, mock({ ...draft, description: '## 现象\n原文！\n## 期待\n期待する結果' }));
  assert.equal(translated.description, '## 现象\n原文！\n## 期待\n期待する結果');
});

test('only the selected image reaches the vision model, then only the summary reaches the text model', async () => {
  const provider = mock({ text: '画面显示在库，数量不清晰。', hidden: 'PRIVATE' });
  assert.deepEqual(await analyze(env, image, provider), { text: '画面显示在库，数量不清晰。' });
  const [req] = provider.calls;
  assert.equal(req.body.model, env.VISION_MODEL_NAME);
  assert.equal(req.body.messages[1].content[1].image_url.url, png);
  assert.doesNotMatch(JSON.stringify(req.body), /local-only|PRIVATE/);
  for (const format of ['backlog', 'markdown', 'plain']) {
    const writer = mock(draft);
    await generate(env, { ...input, format, request: '', images: [{ name: image.name, text: '数量不清晰' }] }, writer);
    const sent = writer.calls[0].body.messages[1].content;
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].text, /data:image|PRIVATE/);
    const [evidence] = JSON.parse(sent[0].text).images;
    assert.equal(evidence.text, '数量不清晰');
    assert.equal(evidence.sentToModel, false);
    assert.equal(evidence.reference, { backlog: '#image(local-only.png)', markdown: '![image][local-only.png]' }[format]);
  }
});

test('vision checks JPEG and WebP signatures before forwarding the exact scaled copy', async () => {
  for (const [mime, signature] of [['jpeg', '\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01'], ['webp', 'RIFF\x14\x00\x00\x00WEBP']]) {
    const provider = mock({ text: '仅检查传输' });
    const dataUrl = 'data:image/' + mime + ';base64,' + btoa(signature + 'synthetic payload');
    await analyze(env, { ...image, dataUrl }, provider);
    assert.equal(provider.calls[0].body.messages[1].content[1].image_url.url, dataUrl);
    const wrong = dataUrl.replace(mime, mime === 'webp' ? 'jpeg' : 'webp');
    await assert.rejects(analyze(env, { ...image, dataUrl: wrong }, provider), status(400));
    assert.equal(provider.calls.length, 1);
  }
});

test('malformed payloads, unsupported features and excessive inputs are rejected before contacting the provider', async () => {
  const provider = mock(draft);
  for (const change of [
    { mode: 'submit' }, { model: 'other/model' }, { baseUrl: 'https://untrusted.invalid/' },
    { apiKey: 'other' }, { language: 'it' }, { source: true }, { tools: [] }, { request: ' ' },
    { previous: draft }, { mode: 'revise' }, { mode: 'title', previous: { ...draft, hidden: true } },
    { category: '【invalid】' }, { material: [1] }, { reference: { ...issue, url: 'https://untrusted.invalid/view/TEST-1' } },
    { reference: { ...issue, comments: [] } }, { images: [image] }, { images: Array(6).fill({ name: 'a', text: 'x' }) },
    { images: [{ name: '../test', text: 'x' }] }, { images: [{ name: 'a', text: 'x', secret: 'hidden' }] },
  ]) await assert.rejects(generate(env, { ...input, ...change }, provider), status(400));
  await assert.rejects(generate(env, { ...input, material: 'a'.repeat(40_001) }, provider), status(413));
  for (const dataUrl of ['https://untrusted.invalid/1.png', png.replace('png', 'jpeg'), png + '\n', png + '    ', png + '%%%@', png + 'aaaa', 'data:image/png;base64,ABCD',
    'data:image/webp;base64,aaa&aaa=aaa=aaaa', png.replace('png', 'svg')]) {
    await assert.rejects(analyze(env, { ...image, dataUrl }, provider), status(400));
  }
  await assert.rejects(analyze(env, { ...image, dataUrl: 'a'.repeat(307201) }, provider), status(413));
  assert.equal(provider.calls.length, 0);
});

test('text generation allows a long reasoning envelope while vision keeps its smaller budget', async t => {
  const timer = t.mock.method(AbortSignal, 'timeout');
  const reasoning = '示例'.repeat(16_000);
  const writer = mock(() => response(draft, { reasoning, reasoning_details: [{ text: reasoning }] }));
  const vision = mock({ text: '导出' });
  assert.deepEqual(await generate(env, input, writer), draft);
  assert.deepEqual(await analyze(env, image, vision), { text: '导出' });
  assert.equal(writer.calls[0].body.max_tokens, 32_768);
  assert.equal(vision.calls[0].body.max_tokens, 1_200);
  assert.deepEqual(timer.mock.calls.map(call => call.arguments[0]), [180_000, 45_000]);
});

test('oversized provider envelopes are rejected even with valid draft or image content', async () => {
  const oversized = (value, bytes) => mock(() => response(value, { reasoning: 'x'.repeat(bytes) }));
  await assert.rejects(generate(env, input, oversized(draft, 512 * 1024)), status(502));
  await assert.rejects(analyze(env, image, oversized({ text: '导出' }, 128 * 1024)), status(502));
});

test('provider errors, tool calls and malformed replies fail closed without leaking data or retrying an uncertain call', async () => {
  for (const [reply, expected = 502] of [
    [() => Response.redirect('https://untrusted.invalid/')], [() => Response.json({ error: 'PRIVATE' }, { status: 401 })],
    [() => Response.json({ error: 'PRIVATE' }, { status: 429 }), 429], [() => Response.json({}, { status: 504 }), 504],
    [() => Response.json({ error: { code: 429, message: 'PRIVATE' } }), 429],
    [() => Response.json({ error: { code: 408, message: 'PRIVATE' } }), 504],
    [() => { throw new DOMException('PRIVATE', 'TimeoutError'); }, 504],
    [() => new Response('PRIVATE')],
    [() => response(draft, { tool_calls: [{ id: 'tool', function: { name: 'search_code', arguments: '{}' } }] })],
    [() => response(draft, {}, 'length')], [() => response(draft, {}, 'tool_calls')],
    [{ ...draft, summary: 'a'.repeat(256) }], [{ ...draft, description: '报告称，打印异常' }],
  ]) {
    const provider = mock(reply);
    await assert.rejects(generate(env, input, provider), status(expected));
    assert.equal(provider.calls.length, 1);
  }
  await assert.rejects(generate(env, { ...input, template: '## 現象' }, mock(draft)), status(502));
  await assert.rejects(analyze(env, image, mock({ text: ' ' })), status(502));
});

test('editor preparation and output checks match older open tabs, including references and translations', async () => {
  const { editorDraft } = await import('../../src/core/editor-draft.js');
  const source = { ...input, reference: issue, template: '## 现象\n（请描述现象）\n## 预期', category: 'QA' };
  const previous = { summary: '标题', description: '## 现象\n未显示记录\n## 预期\n应当显示' };
  const original = structuredClone(source);
  for (const [body, response] of [
    [source, { ...draft, description: '## 现象\n（请描述现象）\n打印空白\n## 预期\n显示明细' }],
    [{ ...source, previous, mode: 'revise' }, { ...draft, description: previous.description }],
    [{ ...source, previous, mode: 'title' }, { ...draft, description: '错误替换' }],
    [{ ...source, previous, mode: 'translate', language: 'ja', template: '## 现象' },
      { ...draft, description: '## 现象\n原文！\n## 期待\n期待する結果' }],
  ]) {
    const { input: prepared, finish } = editorDraft(body);
    const modern = mock({ ...response, reasoning: 'hidden', privateField: 'hidden' });
    const legacy = mock(response);
    const old = await generate(env, body, legacy);
    const wire = await generate(env, prepared, { ...modern, editor: true });
    assert.deepEqual(Object.keys(wire).sort(), ['description', 'summary', 'unknowns']);
    assert.doesNotMatch(JSON.stringify(wire), /hidden/);
    assert.deepEqual(finish(wire), old);
    assert.deepEqual(modern.calls[0].body, legacy.calls[0].body);
    assert.doesNotMatch(prepared.reference.description, /from-source|old.png/);
    assert.match(prepared.reference.description, /#image\(literal.png\)/);
  }
  assert.deepEqual(source, original);
});

test('the editor blocks lost sections and narration before replacing a draft, and the Worker still restricts output', async () => {
  const { editorDraft } = await import('../../src/core/editor-draft.js');
  const { finish } = editorDraft({ ...input, template: '## 现象\n## 预期' });
  assert.throws(() => finish({ ...draft, description: '## 预期\n## 现象\n错误顺序' }));
  assert.throws(() => finish({ ...draft, description: '## 现象\n报告称，页面空白。\n## 预期' }));
  const editor = editorDraft(input);
  for (const bad of [{ ...draft, summary: 'a'.repeat(256) }, { ...draft, description: '' },
    { ...draft, unknowns: [false] }, { ...draft, description: 'x'.repeat(40001) }]) {
    await assert.rejects(generate(env, editor.input, { ...mock(bad), editor: true }), status(502));
  }
  const vision = mock({ text: '订单 523' });
  await analyze(env, image, vision);
  assert.deepEqual(vision.calls[0].body.reasoning, { enabled: false });
  const text = mock(draft);
  await generate(env, input, text);
  assert.equal(text.calls[0].body.reasoning, undefined);
});
