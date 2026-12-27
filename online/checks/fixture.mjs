import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { bundle } from '../build.mjs';

export const origin = 'https://ticket-staging.pages.dev';
export const backlog = 'https://fixture.backlog.com';
export const callback = origin + '/auth/backlog/callback';
const client = 'fixture-client', secret = 'fixture-secret';
const projects = [
  ['alpha', 'A', '票据管理', 1, 101], ['beta', 'B', '报表与导出', 1, 102],
  ['private', 'HIDDEN', '未授权', 1, 103], ['off', 'OFF', '已停用', 0, 104],
];

async function seed(db) {
  for (const file of ['0001_access', '0002_project_identity', '0003_oauth', '0004_oauth_project_identity',
    '0005_oauth_cleanup', '0006_ai_queue', '0007_ai_usage', '0008_submissions', '0009_source', '0010_investigations',
    '0011_source_dirty', '0012_project_member_grants', '0013_project_source_grants', '0014_model_catalog',
    '0015_ai_stop', '0016_oauth_refresh', '0017_login_summary', '0018_submission_outcomes', '0019_preview_retention',
    '0020_legacy_claims', '0021_submission_acknowledgements']) {
    const sql = await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8');
    // Trigger bodies contain semicolons and must be applied as a single statement.
    const parts = file.endsWith('_identity') || file.endsWith('_cleanup') ? [sql]
      : sql.split(sql.includes('-- statement-breakpoint') ? '-- statement-breakpoint' : ';');
    for (const part of parts) {
      if (part.trim()) await db.prepare(part).run();
    }
  }
  for (const [id, key, name, enabled, remoteId] of projects) {
    await db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?)').bind(id, backlog, key, name, enabled, remoteId).run();
  }
  for (const [user, id, env = 'staging'] of [
    [1, 'alpha'], [1, 'beta'], [1, 'off'], [2, 'private'], [1, 'private', 'production'],
  ]) {
    await db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
      .bind(env, backlog, origin, String(user), id, user, '备注昵称').run();
  }
}

function fakeBacklog(create, models) {
  const calls = [], overrides = new Map(), modelCalls = [];
  const users = new Map(['测试成员', '第二成员', '没有授权'].map((name, i) => [i + 1, {
    id: i + 1, name,
    projects: projects.map(([, projectKey, name, , id]) => ({ id, projectKey, name, archived: false, ...(create && {textFormattingRule: 'markdown'}) })),
  }]));
  async function respond(req) {
    const url = new URL(req.url);
    if (url.origin === 'https://openrouter.ai') {
      assert.equal(req.headers.get('authorization'), 'Bearer synthetic-model');
      assert.equal(req.headers.has('cookie'), false);
      if (url.pathname === '/api/v1/models/user' && models) {
        assert.equal(req.method, 'GET');
        assert.equal(url.search, '');
        calls.push('models');
        return overrides.get('models')?.() ?? Response.json({ data: models });
      }
      assert.equal(url.pathname, '/api/v1/chat/completions');
      const body = await req.json();
      modelCalls.push(body);
      if (overrides.has('model')) return overrides.get('model')(body);
      const result = body.model === 'sample/vision' ? { text: '点击导出后只有表头。' } :
        { summary: '导出文件缺少数据', description: '导出文件中只有表头。', unknowns: [] };
      return Response.json({ choices: [{ finish_reason: 'stop', message: {
        role: 'assistant', content: JSON.stringify(result), reasoning: 'private reasoning',
      } }] });
    }
    assert.equal(url.origin, backlog);
    for (const key of ['cookie', 'cf-access-jwt-assertion', 'x-internal-user']) assert.equal(req.headers.has(key), false);
    if (url.pathname === '/api/v2/oauth2/token') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.has('authorization'), false);
      assert.match(req.headers.get('content-type'), /^application\/x-www-form-urlencoded/i);
      assert.equal(url.search, '');
      const form = new URLSearchParams(await req.text());
      assert.equal(form.get('client_id'), client);
      assert.equal(form.get('client_secret'), secret);
      if (form.get('grant_type') === 'refresh_token') {
        calls.push('refresh');
        assert.deepEqual([...form.keys()].sort(), ['client_id', 'client_secret', 'grant_type', 'refresh_token']);
        if (overrides.has('refresh')) return overrides.get('refresh')(form.get('refresh_token'));
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      calls.push('token');
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('redirect_uri'), callback);
      if (overrides.has('token')) return overrides.get('token')();
      const id = /^fixture-code-(\d+)$/.exec(form.get('code'))?.[1];
      if (!users.has(Number(id))) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({
        token_type: 'Bearer', expires_in: 3600,
        access_token: 'fixture-access-' + id, refresh_token: 'fixture-refresh-' + id,
      });
    }
    const user = users.get(Number(/^Bearer fixture-access-(\d+)(?:-new)?$/.exec(req.headers.get('authorization'))?.[1]));
    assert.ok(user, 'expected a synthetic Bearer token');
    if (create && req.method === 'POST') {
      assert.equal(url.search, '');
      const upload = url.pathname === '/api/v2/space/attachment';
      if (!upload) assert.equal(url.pathname, '/api/v2/issues');
      const action = upload ? 'upload' : 'create';
      calls.push(action);
      if (overrides.has(action)) return overrides.get(action)(req);
      if (upload) {
        const file = (await req.formData()).get('file');
        return Response.json({ id: calls.length, name: file.name, size: file.size });
      }
      const data = new URLSearchParams(await req.text());
      assert.equal(data.get('projectId'), '101');
      return Response.json({ id: 77, projectId: 101, issueKey: 'A-77' }, { status: 201 });
    }
    assert.equal(req.method, 'GET');
    if (url.pathname === '/api/v2/priorities') {
      calls.push('priorities');
      return overrides.get('priorities')?.() ?? Response.json([{ id: 3, name: 'Normal' }]);
    }
    if (url.pathname === '/api/v2/issues' && overrides.has('search')) return overrides.get('search')(url);
    if (url.pathname === '/api/v2/users/myself') {
      calls.push('myself');
      assert.equal(url.search, '');
      return overrides.get('myself')?.() ?? Response.json({ id: user.id, name: user.name, mailAddress: 'private@example.test' });
    }
    const options = /^\/api\/v2\/projects\/(\d+)\/(issueTypes|users|categories)$/.exec(url.pathname);
    if (options) {
      const [, value, kind] = options;
      const projectId = Number(value);
      assert.ok(user.projects.some(p => p.id === projectId));
      calls.push(kind);
      const rows = {
        issueTypes: [{ id: 1, name: '问题' }, { id: 2, name: '依頼', templateSummary: '【依頼】',
          templateDescription: '## 現状\n\n## 期待する結果' }],
        users: [{ id: user.id, name: user.name, mailAddress: 'private@example.test' }],
        categories: [{ id: 5, name: '导出', projectId }],
      };
      return overrides.get(kind)?.() ?? Response.json(rows[kind]);
    }
    if (url.pathname.startsWith('/api/v2/issues/') && overrides.has('sources')) {
      const result = overrides.get('sources')(url);
      if (result) return result;
    }
    if (url.pathname === '/api/v2/issues/A-43') {
      calls.push('issue');
      return overrides.get('issue')?.() ?? Response.json({
        issueKey: 'A-43', projectId: 101, summary: '设计票', description: '设计规范',
      });
    }
    if (url.pathname === '/api/v2/issues/A-42') {
      calls.push('issue');
      return overrides.get('issue')?.() ?? Response.json({
        issueKey: 'A-42', projectId: 101, summary: '关联票', description: '原票内容', privateField: 'not-for-browser',
      });
    }
    assert.equal(url.pathname, '/api/v2/projects');
    assert.deepEqual([...url.searchParams].sort(), [['all', 'false'], ['archived', 'false']]);
    calls.push('projects');
    return overrides.get('projects')?.() ?? Response.json(user.projects);
  }
  return { calls, overrides, users, respond, modelCalls };
}

export function setCookie(response, name) {
  const line = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
  assert.ok(line, 'missing ' + name);
  return line;
}

export async function fixture({ configured = true, model = false, create = false, source = false, models } = {}) {
  const { pages, worker } = await bundle();
  const provider = fakeBacklog(create, models);
  const bindings = {
    TICKET_ENV: 'staging', PUBLIC_ORIGIN: origin, BACKLOG_ORIGIN: backlog,
    ...(create && { ALLOW_CREATE: 'true' }),
    ...(source && { ALLOW_SOURCE: 'true' }),
    ...(models && { MODEL_CATALOG: 'openrouter' }),
    ...(model && { MODEL_API_KEY: 'synthetic-model', MODEL_NAME: 'sample/text', VISION_MODEL_NAME: 'sample/vision',
      ALLOW_MODEL: 'true' }),
    ...(configured && { BACKLOG_CLIENT_ID: client, BACKLOG_CLIENT_SECRET: secret, SESSION_KEY: 'ab'.repeat(32) }),
  };
  // Block all network access on both sides. Surface mock failures even if the Worker catches them.
  const failures = [];
  const intercept = handler => async req => {
    try { return await handler(req); }
    catch (error) { failures.push(error); return new Response(null, { status: 500 }); }
  };
  const options = {
    host: '127.0.0.1', cf: false,
    workers: [
      { name: 'entry', modules: true, compatibilityDate: '2026-02-01', script: pages,
        serviceBindings: { ENGINE: 'engine' }, bindings: { PUBLIC_ORIGIN: origin },
        outboundService: intercept(() => assert.fail('Pages must not send external requests')) },
      { name: 'engine', modules: true, compatibilityDate: '2026-02-01', script: worker,
        d1Databases: { DB: 'ticket' }, bindings, outboundService: intercept(provider.respond) },
    ],
  };
  const mf = new Miniflare({ ...convertV4MiniflareOptions(options), telemetry: { enabled: false } });
  try {
    const db = await mf.getD1Database('DB', 'engine');
    await seed(db);

    async function request(path, cookie, options = {}) {
      const res = await mf.dispatchFetch(new URL(path, origin).href, {
        method: options.method ?? 'GET', redirect: 'manual', body: options.body,
        headers: { ...(cookie && { Cookie: cookie }), ...options.headers },
      });
      if (failures.length) throw failures.shift();
      return res;
    }
    async function start() {
      const response = await request('/auth/backlog/start');
      assert.equal(response.status, 303);
      const redirect = new URL(response.headers.get('location'));
      const cookie = setCookie(response, '__Host-ticket-state').split(';')[0];
      return { response, redirect, cookie, state: redirect.searchParams.get('state') };
    }
    function exchangeCode({ state, cookie }, code = 'fixture-code-1') {
      return request(callback + '?' + new URLSearchParams({ state, code }), cookie,
        { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    }
    function complete(cookie) {
      return request('/auth/backlog/complete', cookie, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    }
    async function finish(start, code) {
      const response = await exchangeCode(start, code);
      if (response.headers.get('location') !== origin + '/auth/backlog/complete') return response;
      return complete(setCookie(response, '__Host-ticket-state').split(';')[0]);
    }
    async function login(id = 1) {
      const res = await finish(await start(), 'fixture-code-' + id);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), origin + '/');
      return setCookie(res, '__Host-ticket-session').split(';')[0];
    }
    return { mf, db, bindings, provider, request, start, exchangeCode, complete, finish, login };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
