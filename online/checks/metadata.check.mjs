import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorize, Forbidden, Unauthorized } from '../worker/access.js';
import { fields, reference } from '../worker/metadata.js';

const origin = 'https://fixture.backlog.com';
const env = { BACKLOG_ORIGIN: origin, PUBLIC_ORIGIN: 'https://ticket-staging.pages.dev', TICKET_ENV: 'staging' };
const user = { id: 17, access: 'synthetic-bearer' };
const project = { id: 'pilot', name: '项目', key: 'TEAM_2', backlogProjectId: 101 };
const path = route => '/api/v2/' + route;

function fixture(t) {
  const calls = [];
  const responses = {
    'projects?all=false&archived=false': [{ id: 101, projectKey: 'TEAM_2', name: '项目', archived: false,
      textFormattingRule: 'markdown', irrelevant: 'private' }],
    'projects/101/issueTypes': [
      { id: 32, projectId: 101, name: 'タスク', templateDescription: '## 事象\n## 期待結果', templateSummary: '【分類】', color: 'private' },
      { id: 33, name: 'その他', templateDescription: null },
    ],
    'projects/101/categories': [{ id: 13, projectId: 101, name: 'Frontend', displayOrder: 0 }],
    'projects/101/users': [{ id: 24, name: '测试员', userId: 'private', mailAddress: 'private', nulabAccount: { name: 'private' } }],
    'issues/TEAM_2-42': { issueKey: 'TEAM_2-42', projectId: 101, summary: '原票', description: '# 内容\n![snapshot](https://cdn.example.test/1.png)',
      createdUser: { name: 'private' }, attachments: [{ id: 9, name: 'private' }], customFields: [{ value: 'private' }] },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    calls.push(request);
    const item = responses[request.url.slice((origin + '/api/v2/').length)];
    if (item instanceof Error) throw item;
    return item instanceof Response ? item : Response.json(item);
  });
  t.after(() => {
    for (const req of calls) {
      assert.equal(new URL(req.url).origin, origin);
      assert.equal(req.method, 'GET');
      assert.equal(req.body, null);
      assert.equal(req.redirect, 'manual');
      assert.deepEqual([...req.headers], [['authorization', 'Bearer synthetic-bearer']]);
    }
  });
  return { calls, responses };
}

test('live project metadata binds the numeric ID privately and only discloses supported formatting', async t => {
  const { responses } = fixture(t);
  const DB = { prepare: () => ({ bind: () => ({ all: () => ({
    results: [{ id: 'pilot', project_key: 'TEAM_2', backlog_project_id: 101 }],
  }) }) }) };
  for (const rule of ['markdown', 'backlog', 'html', undefined]) {
    responses['projects?all=false&archived=false'][0].textFormattingRule = rule;
    const { projects: [member] } = await authorize({ ...env, DB }, user, { projectId: 'pilot' });
    const valid = rule === 'markdown' || rule === 'backlog';
    assert.equal(member.backlogProjectId, 101);
    assert.deepEqual(JSON.parse(JSON.stringify(member)), {
      id: 'pilot', key: 'TEAM_2', name: '项目', ...(valid && { textFormattingRule: rule }),
    });
    assert.equal((await fields(env, user, member)).format, valid ? rule : 'plain');
    await assert.rejects(fields(env, user, { ...member }), Forbidden);
  }
});

test('field lookups use only the authorized project ID and strip personal and administrative metadata', async t => {
  const { calls } = fixture(t);
  assert.deepEqual(await fields(env, user, project), {
    types: [
      { id: 32, name: 'タスク', template: '## 事象\n## 期待結果', templateSummary: '【分類】' },
      { id: 33, name: 'その他', template: '' },
    ],
    categories: [{ id: 13, name: 'Frontend' }], users: [{ id: 24, name: '测试员' }],
    format: 'plain', issueUrl: origin + '/add/TEAM_2', warnings: [],
  });
  assert.deepEqual(calls.map(r => r.url), ['issueTypes', 'categories', 'users'].map(p => origin + path('projects/101/' + p)));
});

test('optional lookup errors are isolated, with no provider details or partial malformed lists', async t => {
  const { responses } = fixture(t);
  const key = 'projects/101/categories';
  for (const value of [new Error('private'), new Response('private', { status: 429 }),
    Response.redirect('https://example.test/private'), {}, [{ id: 0, name: 'wrong' }], [{ id: 1, name: '【wrong】' }],
    [{ id: 2, name: 'first' }, { id: 2, name: 'duplicate' }]]) {
    responses[key] = value;
    const result = await fields(env, user, project);
    assert.deepEqual(result.categories, []);
    assert.equal(result.types.length, 2);
    assert.equal(result.users.length, 1);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /分类/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  responses[key] = [];
  responses['projects/101/users'] = [{ id: 1, name: '\n' }];
  responses['projects/101/issueTypes'] = new Response('not json');
  const result = await fields(env, user, project);
  assert.equal(result.warnings.length, 2);
  assert.deepEqual(result.types, []);
  assert.deepEqual(result.users, []);
});

test('invalid grants and mismatched project IDs reject the whole field response', async t => {
  const { responses } = fixture(t);
  for (const [status, type] of [[401, Unauthorized], [403, Forbidden]]) {
    responses['projects/101/users'] = new Response('private', { status });
    await assert.rejects(fields(env, user, project), type);
  }
  responses['projects/101/users'] = [];
  responses['projects/101/issueTypes'] = [{ id: 1, projectId: 899, name: 'private' }];
  await assert.rejects(fields(env, user, project), Forbidden);
});

test('ticket key and same-space link resolve only to issue GET, preserving image links without fetching them', async t => {
  const { calls } = fixture(t);
  for (const value of ['team_2-42', ' TEAM_2-42 ', origin + '/view/TEAM_2-42']) {
    assert.deepEqual(await reference(env, user, project, value), {
      key: 'TEAM_2-42', url: origin + '/view/TEAM_2-42', summary: '原票',
      description: '# 内容\n![snapshot](https://cdn.example.test/1.png)',
    });
  }
  assert.deepEqual(calls.map(r => r.url), Array(3).fill(origin + path('issues/TEAM_2-42')));
});

test('invalid input, foreign accounts and ambiguous paths are rejected before any upstream request', async t => {
  const { calls } = fixture(t);
  const url = origin + '/view/TEAM_2-42';
  for (const value of [null, {}, ['TEAM_2-42'], 42, 'TEAM_2-0', 'TEAM_2-042', 'TEAM_2-9007199254740992',
    'TEAM_21-42', 'TEAM_2-', 'TEAM_2-1/2', 'TEAM_2-1\n-3', 'OTHER-1', origin + '/view/OTHER-1',
    'https://other.backlog.jp/view/TEAM_2-42', url.replace('https:', 'http:'), url.replace('://', '://user@'),
    url.replace('.com/', '.com.evil.example/'), url.replace('/view/', '/api/../view/'), url.replace('-', '%2d'),
    url.replace('/view/', '/view//'), url + '/', url + '?', url + '#comment', url + '?apiKey=ignored']) {
    await assert.rejects(reference(env, user, project, value), { status: 400 });
  }
  await assert.rejects(reference(env, user, { ...project, backlogProjectId: '101' }, 'TEAM_2-42'), Forbidden);
  await assert.rejects(fields({ ...env, BACKLOG_ORIGIN: 'https://other.test' }, user, project), Forbidden);
  assert.equal(calls.length, 0);
});

test('source requests verify project membership, issue identity and child IDs before returning data', async t => {
  const { calls, responses } = fixture(t);
  const input = 'TEAM_2-42', path = 'issues/' + input;
  const read = body => reference(env, user, project, input, { input, ...body });
  for (const body of [{ kind: 'comments', id: '1' }, { kind: 'attachment', id: -1 },
    { kind: 'comment', id: 0 }, { kind: 'attachment', id: 99, url: 'https://other.test' }]) {
    await assert.rejects(read(body), { status: 400 });
  }
  assert.equal(calls.length, 0);
  const src = responses[path];
  responses[path] = { ...src, id: 42, projectId: 102 };
  await assert.rejects(read({ kind: 'comment', id: 18 }), Forbidden);
  assert.equal(calls.length, 1);
  responses[path] = { ...src, id: 42, attachments: [{ id: 6, name: 'note.md', size: 2, createdUser: 'private' }] };
  await assert.rejects(read({ kind: 'attachment', id: 999 }), { status: 400 });
  assert.equal(calls.length, 2);
  responses[path + '/comments/18'] = { id: 18, projectId: 101, issueId: 99, content: 'wrong ticket' };
  await assert.rejects(read({ kind: 'comment', id: 18 }), { status: 400 });
  responses[path + '/attachments/6'] = Response.redirect('https://other.test');
  await assert.rejects(read({ kind: 'attachment', id: 6 }), /unavailable/);
  responses[path + '/attachments/6'] = new Response('ok');
  const file = await read({ kind: 'attachment', id: 6 });
  assert.equal(new TextDecoder().decode(file.bytes), 'ok');
  assert.equal(file.type, 'text/plain');
  assert.equal((await read({})).attachments, undefined);
  assert.deepEqual((await read({ kind: 'issue' })).attachments, [{ id: 6, name: 'note.md', size: 2 }]);
});

test('issue response must match both identities and contain a complete, bounded draft reference', async t => {
  const { responses } = fixture(t);
  const route = 'issues/TEAM_2-42', original = responses[route];
  for (const patch of [{ projectId: 102 }, { projectId: '101' }, { issueKey: 'TEAM_2-41' }, { projectId: null }]) {
    responses[route] = { ...original, ...patch };
    await assert.rejects(reference(env, user, project, 'TEAM_2-42'), Forbidden);
  }
  for (const patch of [{ summary: ' ' }, { description: [] }]) {
    responses[route] = { ...original, ...patch };
    await assert.rejects(reference(env, user, project, 'TEAM_2-42'), /Invalid issue/);
  }
  responses[route] = { ...original, description: '文'.repeat(40_000) };
  assert.equal((await reference(env, user, project, 'TEAM_2-42')).description.length, 40_000);
  responses[route].description += '。';
  await assert.rejects(reference(env, user, project, 'TEAM_2-42'), { status: 413 });
  responses[route] = Response.redirect('https://example.test/private');
  await assert.rejects(reference(env, user, project, 'TEAM_2-42'), /Backlog unavailable/);
});
