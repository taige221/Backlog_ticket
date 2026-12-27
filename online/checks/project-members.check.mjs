import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, backlog, origin } from './fixture.mjs';

async function setup(t) {
  const f = await fixture({ model: true, create: true, source: true });
  t.after(() => f.mf.dispose());
  await f.db.prepare(`INSERT INTO project_member_grants
    VALUES ('staging', ?, ?, 'alpha', 'A', 101, 1)`).bind(backlog, origin).run();
  return f;
}

test('project-wide access follows live membership, stays scoped and respects personal denials', async t => {
  const f = await setup(t);
  const user = f.provider.users.get(3);
  const [alpha, beta] = user.projects;
  const denied = async () => {
    const res = await f.finish(await f.start(), 'fixture-code-3');
    assert.equal(res.headers.get('location'), origin + '/login/denied');
  };
  user.projects = [beta];
  await denied();
  user.projects.push(alpha);
  const cookie = await f.login(3);
  const projects = async token => (await (await f.request('/api/session', token)).json()).projects.map(p => p.key);
  assert.deepEqual(await projects(cookie), ['A']);
  assert.deepEqual(await projects(await f.login(1)), ['A', 'B']);
  assert.equal((await f.request('/api/projects/beta', cookie)).status, 403);
  for (const change of [{ id: 999 }, { projectKey: 'OTHER' }, { archived: true }]) {
    user.projects = [{ ...alpha, ...change }];
    await denied();
  }
  user.projects = [beta];
  assert.equal((await f.request('/api/session', cookie)).status, 403);
  user.projects = [alpha];
  for (const [field, value, restore] of [
    ['environment', 'production', 'staging'], ['audience', 'other', origin], ['enabled', 0, 1],
  ]) {
    const update = f.db.prepare('UPDATE project_member_grants SET ' + field + '=?');
    await update.bind(value).run();
    await denied();
    assert.equal((await f.request('/api/projects/alpha', cookie)).status, 403);
    await update.bind(restore).run();
  }
  await f.db.prepare("INSERT INTO grants VALUES ('staging',?,?,'3','alpha',3,'Test',0)").bind(backlog, origin).run();
  await denied();
  await f.db.prepare("DELETE FROM grants WHERE project_id='alpha'").run();
  await assert.rejects(f.db.prepare("UPDATE projects SET backlog_project_id=201 WHERE id='alpha'").run(), /FOREIGN KEY/);
  assert.deepEqual(await projects(cookie), ['A']);
  await f.db.prepare("UPDATE projects SET enabled=0 WHERE id='alpha'").run();
  await denied();
});

test('a new member can draft and submit without a personal grant or inherited source access', async t => {
  const f = await setup(t);
  const cookie = await f.login(3);
  const { partition } = await (await f.request('/api/session', cookie)).json();
  const post = async (op, body, status = 200) => {
    const response = await f.request('/api/projects/alpha/' + op, cookie, {
      method: 'POST', body: JSON.stringify(body), headers: {
        Origin: origin, 'Content-Type': 'application/json', 'X-Ticket-Action': 'draft', 'X-Ticket-Partition': partition,
        'X-Ticket-Client': '3',
      },
    });
    assert.equal(response.status, status, op);
    return response.json();
  };
  assert.deepEqual(await post('investigate', { op: 'catalog' }), { repositories: [] });
  const job = crypto.randomUUID();
  assert.equal((await post('queue', { job, action: 'generate' })).ready, true);
  await post('generate', { job, input: {
    mode: 'draft', request: '导出为空', language: 'zh-CN', format: 'markdown', issueType: '问题', template: '',
  } });
  assert.equal(f.provider.modelCalls.length, 1);
  const draft = { rootId: crypto.randomUUID(), input: {
    summary: '测试标题', description: '正文。', typeId: 1, categoryId: 5, assigneeId: 3, notifiedUserIds: [],
    startDate: '', dueDate: '', format: 'markdown', attachments: [],
  } };
  const { token } = await post('preview', draft);
  const request = { ...draft, token, confirm: true };
  f.provider.users.get(3).projects = [];
  await post('create', request, 403);
  assert.ok(!f.provider.calls.includes('create'));
  f.provider.users.get(3).projects = f.provider.users.get(1).projects;
  assert.equal((await post('create', request)).state, 'created');
  assert.equal(await f.db.prepare("SELECT 1 FROM grants WHERE subject='3'").first(), null);
});
