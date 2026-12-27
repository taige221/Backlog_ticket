import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Forbidden, Unauthorized } from '../worker/access.js';
import { createIssue, lookupIssue, prepareSubmission, searchIssues, uploadAttachment } from '../worker/backlog-submit.js';

const env = { BACKLOG_ORIGIN: 'https://fixture.backlog.com' };
const user = { id: 7, access: 'fixture-only' };
const project = { id: 'pilot', key: 'APP_2', backlogProjectId: 105, textFormattingRule: 'markdown' };
const picture = { name: '截图.png', type: 'image/png', size: 3, digest: 'a'.repeat(64) };
const input = {
  summary: '【Frontend】导出缺少数据', description: '## 现状\n无数据\n\n## 预期\n显示数据', format: 'markdown',
  typeId: 11, categoryId: 14, assigneeId: 25, notifiedUserIds: [7, 25],
  startDate: '2028-02-29', dueDate: '2028-03-01', attachments: [picture],
};
const issue = {
  id: 42, projectId: 105, issueKey: 'APP_2-42', summary: input.summary, description: input.description,
  created: '2026-12-23T00:01:00Z', updated: '2026-12-23T00:02:00Z',
  createdUser: { id: user.id, name: '测试', mailAddress: 'private' },
  attachments: [{ id: 81, name: picture.name, size: picture.size }], private: 'private',
};

function mock(t) {
  const calls = [];
  const data = {
    'projects/105/issueTypes': [{ id: 11, name: '问题', templateDescription: 'private' }],
    'projects/105/categories': [{ id: 14, name: 'Frontend' }],
    'projects/105/users': [{ id: 7, name: '测试', mailAddress: 'private' }, { id: 25, name: '开发' }],
    priorities: [{ id: 3, name: '中' }], 'issues/APP_2-42': issue, search: [issue],
    'space/attachment': { id: 81, name: picture.name, size: picture.size },
    issues: Response.json(issue, { status: 201 }),
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    calls.push(request);
    const target = new URL(url);
    const response = data[target.search ? 'search' : target.pathname.slice('/api/v2/'.length)];
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  t.after(() => {
    for (const request of calls) {
      const url = new URL(request.url);
      assert.equal(url.origin, env.BACKLOG_ORIGIN);
      assert.equal(url.searchParams.has('apiKey'), false);
      assert.equal(request.redirect, 'manual');
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-only');
      assert.equal(request.headers.has('cookie'), false);
    }
  });
  return { data, calls };
}
const preview = (changes = {}, site = project) => prepareSubmission(env, user, site, { ...input, ...changes });
const invalid = { status: 422 };

test('preview resolves display names and all POST IDs without writes, in the current project format', async t => {
  const { calls } = mock(t);
  const content = await preview({ summary: '【Frontend】【frontend】 导出缺少数据' });
  assert.deepEqual(content, {
    ...input, description: '## 现状\n无数据\n\n![image][截图.png]\n\n## 预期\n显示数据',
    issueType: '问题', category: 'Frontend', assignee: '开发', notifiedUsers: ['测试', '开发'],
    priorityId: 3, priority: '中',
  });
  const literal = '\n{code}\n#image(missing.png)\n{/code}';
  const backlog = await preview({ format: 'backlog', description: '原位置 ![图注][截图.png]' + literal },
    { ...project, textFormattingRule: 'backlog' });
  assert.equal(backlog.description, '原位置 #image(截图.png)' + literal);
  const preserved = '![图注][截图.png]\n\`#image(example.png)\`';
  assert.equal((await preview({ description: preserved })).description, preserved);
  assert.match((await preview({ summary: '【Backend】冲突标题' })).titleWarning, /请核对负责方/);
  assert.equal(calls.filter(r => r.method !== 'GET').length, 0);
  assert.equal(calls.filter(r => r.url.endsWith('/priorities')).length, 4);
});

test('invalid or stale input, implicit mentions, broken image tags and forged fields do not reach Backlog', async t => {
  const { calls } = mock(t);
  for (const changes of [
    { typeId: '' }, { categoryId: 0 }, { assigneeId: '25' }, { notifiedUserIds: [7, 7] },
    { notifiedUserIds: [null] }, { summary: ' ' }, { summary: 'a'.repeat(256) }, { summary: 'a\nb' },
    { description: '' }, { description: 'x'.repeat(40_000) }, { startDate: '2027-02-29' },
    { dueDate: '2027-01-01' }, { startDate: null }, { format: 'backlog' }, { format: 'plain' },
    { projectId: 105 }, { attachmentId: 42 }, { priorityId: 2 }, { description: '#image(lost.png)' },
    { description: '![图][截图.png]', attachments: [] }, { description: '<@U12>' }, { description: '<@T3>' },
    { description: '<@project>' }, { description: '<@PROJECT>' },
  ]) await assert.rejects(preview(changes), invalid);
  assert.equal(calls.length, 0);
});

test('manifest validates names, types, checksums and limits before resolving any fields', async t => {
  const { calls } = mock(t);
  for (const attributes of [
    { digest: 'x'.repeat(64) }, { size: 0 }, { size: 10 * 1024 * 1024 + 1 }, { type: 'image/svg+xml' },
    { type: 'image/jpeg' }, { name: '../图.png' }, { name: '"evil.png' }, { name: 'x\n.png' },
    { name: 'x].png' }, { name: '图'.repeat(85) + '.png' }, { attachmentId: 23 },
  ]) await assert.rejects(preview({ attachments: [{ ...picture, ...attributes }] }), invalid);
  const files = Array.from({ length: 5 }, (_, i) => ({ ...picture, size: 2 * 1024 * 1024, name: i + '.png' }));
  for (const attachments of [
    [...files, picture], [...files.slice(1), { ...picture, size: files[0].size + 1 }],
    [picture, { ...picture, name: '截图.PNG' }], ['e\u0301', 'é'].map(name => ({ ...picture, name: name + '.png' })),
  ]) await assert.rejects(preview({ attachments }), invalid);
  assert.equal(calls.length, 0);
  assert.deepEqual((await preview({ attachments: files })).attachments, files);
});

test('preview stops on invalid or ambiguous people, options, priorities and changed membership', async t => {
  const { data } = mock(t);
  for (const changes of [{ categoryId: 22 }, { typeId: 5 }, { notifiedUserIds: [6] }, { assigneeId: 2 }]) {
    await assert.rejects(preview(changes), invalid);
  }
  for (const [name, value] of [
    ['projects/105/users', { id: 24, name: '开发' }], ['projects/105/users', { id: 26, name: '测试' }],
    ['projects/105/categories', { id: 15, name: 'Frontend' }], ['projects/105/issueTypes', { id: 12, name: '问题' }],
    ['priorities', { id: 5, name: 'Normal' }], ['priorities', { id: 3, name: 'High' }],
  ]) {
    data[name].push(value);
    await assert.rejects(preview(), invalid);
    data[name].pop();
  }
  data['projects/105/users'] = new Response(null, { status: 401 });
  await assert.rejects(preview(), Unauthorized);
  await assert.rejects(preview({}, { ...project, backlogProjectId: undefined }), Forbidden);
});

test('upload preserves original octets, checks the returned file, and never issues a create', async t => {
  const { data, calls } = mock(t);
  const bytes = Uint8Array.of(0, 255, 23);
  const fileId = await uploadAttachment(env, user, picture, bytes);
  assert.equal(fileId, 81);
  const upload = calls[0];
  assert.equal(upload.method, 'POST');
  const file = (await upload.formData()).get('file');
  assert.equal(file.name, picture.name);
  assert.equal(file.type, picture.type);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  for (const change of [{ id: 0 }, { name: 'other.png' }, { size: 2 }]) {
    data['space/attachment'] = { id: 81, name: picture.name, size: 3, ...change };
    await assert.rejects(uploadAttachment(env, user, picture, bytes), invalid);
  }
  assert.ok(calls.every(req => req.url.endsWith('/space/attachment')));
});

test('one ordered form POST uses preview fields and only server-supplied upload IDs', async t => {
  const { calls, data } = mock(t);
  const content = await preview({ attachments: [picture, { ...picture, name: 'b.JPEG', type: 'image/jpeg' }] });
  const create = ids => createIssue(env, user, project, content, ids);
  await assert.rejects(create([7]), invalid);
  await assert.rejects(create([7, 7]), invalid);
  assert.deepEqual(await create([81, 91]), { state: 'created', key: issue.issueKey });
  assert.equal(calls.filter(req => req.method === 'POST').length, 1);
  const post = calls.at(-1);
  assert.match(post.headers.get('content-type'), /^application\/x-www-form-urlencoded/);
  assert.deepEqual([...new URLSearchParams(await post.text())], [
    ['projectId', '105'], ['issueTypeId', '11'], ['priorityId', '3'],
    ['summary', content.summary], ['description', content.description], ['categoryId[]', '14'],
    ['assigneeId', '25'], ['notifiedUserId[]', '7'], ['notifiedUserId[]', '25'],
    ['startDate', '2028-02-29'], ['dueDate', '2028-03-01'], ['attachmentId[]', '81'], ['attachmentId[]', '91'],
  ]);

  data.issues = Response.json(issue, { status: 201 });
  const simple = await preview({ attachments: [], assigneeId: null, categoryId: null,
    notifiedUserIds: [], startDate: '', dueDate: '' });
  await createIssue(env, user, project, simple, []);
  assert.deepEqual([...new URLSearchParams(await calls.at(-1).text()).keys()],
    ['projectId', 'issueTypeId', 'priorityId', 'summary', 'description']);
});

test('unknown writes remain pending even on unexpected successes or redirects, with no implicit retry', async t => {
  const { calls, data } = mock(t);
  const content = await preview({ attachments: [] });
  for (const [response, expected] of [
    [new Error('connection lost')], [new Response(null, { status: 408 })],
    [new Response(null, { status: 500 })], [Response.redirect('https://other.example/')],
    [new Response('unexpected', { status: 201 })], [Response.json({ ...issue, projectId: 106 }, { status: 201 })],
    [Response.json({ ...issue, issueKey: 'B-3' }, { status: 201 })],
    [Response.json({ ...issue, id: 0 }, { status: 201 }), { state: 'pending', key: 'APP_2-42' }],
    [new Response(null, { status: 422 }), { state: 'rejected', status: 422 }],
    [new Response(null, { status: 429 }), { state: 'rejected', status: 429 }],
  ]) {
    data.issues = response;
    const before = calls.length;
    assert.deepEqual(await createIssue(env, user, project, content, []), expected ?? { state: 'pending' });
    assert.equal(calls.length, before + 1);
  }
});

test('reconciliation restricts project, creator search and issue key, exposing no provider secrets', async t => {
  const { data, calls } = mock(t);
  const get = key => lookupIssue(env, user, project, key);
  for (const key of ['APP_2-0', 'B-4', 'APP_2-42?key=x', 'https://other.example/view/APP_2-42',
    'https://fixture.backlog.com/view/../view/APP_2-42']) await assert.rejects(get(key), invalid);
  assert.equal(calls.length, 0);
  const view = { key: issue.issueKey, summary: issue.summary, created: issue.created };
  const normalized = { ...view, description: issue.description, updated: issue.updated, creator: '测试',
    creatorId: 7, attachments: [{ name: picture.name, size: 3 }] };
  assert.deepEqual(await get(env.BACKLOG_ORIGIN + '/view/APP_2-42'), normalized);
  assert.deepEqual(await searchIssues(env, user, project, '标题 + 关键词&'), [view]);
  const query = new URL(calls.at(-1).url).searchParams;
  assert.deepEqual(Object.fromEntries(query), {
    'projectId[]': '105', 'createdUserId[]': '7', keyword: '标题 + 关键词&', count: '20', sort: 'created', order: 'desc',
  });
  data.search = [{ ...issue, createdUser: { id: 8 } }];
  await assert.rejects(searchIssues(env, user, project, '标题'), Forbidden);
  for (const changes of [{ issueKey: 'APP_2-41' }, { projectId: 106 }, { updated: '' }, { attachments: null }]) {
    data['issues/APP_2-42'] = { ...issue, ...changes };
    await assert.rejects(get(issue.issueKey));
  }
});
