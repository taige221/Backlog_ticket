import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { fixture, origin, backlog } from './fixture.mjs';

let f, cookie, partition, second, other;
const base = '/api/projects/alpha/';
const input = { mode:'draft', request:'导出为空', language:'zh-CN', format:'markdown', issueType:'问题', template:'' };
const uuid = () => crypto.randomUUID();
const ticket = () => ({ job: uuid(), action: 'generate' });
const post = (operation, body, options = {}) => f.request(base + operation, options.session ?? cookie, {
  method:'POST', body:JSON.stringify(body), headers: {
    Origin: origin, 'Content-Type':'application/json', 'X-Ticket-Action':'draft',
    'X-Ticket-Partition': partition, ...(!options.legacy && { 'X-Ticket-Client': '3' }), ...options.headers,
  },
});
before(async () => {
  f = await fixture({ model:true });
  f.provider.users.get(1).projects[0].textFormattingRule = 'markdown';
  cookie = await f.login();
  second = await f.login(2);
  const session = async auth => (await (await f.request('/api/session', auth)).json()).partition;
  partition = await session(cookie);
  other = await session(second);
  assert.notEqual(partition, other);
  assert.equal(await session(await f.login()), partition);
});
after(async () => f?.mf.dispose());

test('P2 read routes verify the current identity, site and project every time', async () => {
  const headers = { 'X-Ticket-Partition': partition };
  const fields = await f.request(base+'fields', cookie, { headers });
  assert.equal(fields.status, 200);
  const data = await fields.json();
  assert.equal(data.types[1].template, '## 現状\n\n## 期待する結果');
  assert.equal(data.format, 'markdown');
  assert.doesNotMatch(JSON.stringify(data), /private@example|fixture-access/);
  assert.equal((await f.request(base+'fields',second,{headers})).status,403);
  assert.equal((await f.request(base+'fields',cookie,{headers:{'X-Ticket-Partition':other}})).status,409);
  assert.equal((await post('reference',{input:'B-42'})).status,400);
  assert.equal((await post('reference',{input:'https://other.test/view/A-42'})).status,400);
  const issue = await post('reference',{input:'A-42'});
  assert.equal(issue.status,200);
  assert.doesNotMatch(await issue.text(),/not-for-browser/);
  assert.equal(f.provider.modelCalls.length,0);
});

test('P2 cannot accept cross-site writes, unknown paths or forged account selection', async () => {
  const before = f.provider.calls.length;
  for (const headers of [{Origin:'https://other.test'},{'X-Ticket-Action':'no'},{'Content-Type':'text/plain'},
    {'Sec-Fetch-Site':'cross-site'}]) assert.equal((await post('queue',ticket(),{headers})).status,403);
  assert.equal((await f.request(base+'queue',cookie)).status,405);
  assert.equal((await post('source',{})).status,405);
  assert.equal(f.provider.calls.length,before);
  assert.equal((await post('create',{})).status,403); // disabled by default
  assert.equal((await post('queue',ticket(),{headers:{'X-Ticket-Partition':other}})).status,409);
  assert.equal((await post('reference',{input:'x'.repeat(2049)})).status,413);
  assert.equal((await post('queue',ticket(),{session:second})).status,403);
  assert.equal(f.provider.modelCalls.length,0);
});

test('old tabs cannot spend an existing slot or send cached draft data after a client upgrade', async () => {
  const before = f.provider.modelCalls.length;
  const legacy = { legacy: true, headers: { 'X-Ticket-Editor': '1' } };
  for (const action of ['generate', 'analyze']) {
    const slot = { job: uuid(), action };
    assert.equal((await post('queue', slot, legacy)).status, 412);
    assert.equal((await post('queue', slot, { headers: { 'X-Ticket-Client': '2' } })).status, 412);
    assert.equal((await post('queue', slot)).status, 200);
    assert.equal((await post(action, { job: slot.job, input: { ...input, request: '内部追问' } }, legacy)).status, 412);
    assert.equal((await post('cancel', slot, legacy)).status, 200);
  }
  for (const op of ['start', 'step']) {
    assert.equal((await post('investigate', { op, id: uuid() }, legacy)).status, 412);
  }
  assert.equal(f.provider.modelCalls.length, before);
});

test('only an authorized queue claim sends the validated body once, never persisted in D1', async () => {
  const {job,action}=ticket();
  const waiting = await post('queue',{job,action});
  assert.deepEqual(await waiting.json(),{ready:true,position:0});
  assert.equal((await post('queue',ticket())).status,429);
  assert.equal((await post('generate',{job,input:{...input,tools:['search_code']}})).status,400);
  assert.equal((await post('generate',{job,input:{...input,reference:{key:'B-42'}}})).status,400);
  const reference = ['A-42', 'B-42'].map(key => ({ key, url: backlog + '/view/' + key, summary: key, description: '内容' }));
  assert.equal((await post('generate', { job, input: { ...input, reference } })).status, 400);
  const sameUser = await f.login();
  assert.equal((await post('generate',{job,input},{session:sameUser})).status,429);
  assert.equal(f.provider.modelCalls.length,0);
  const answer=await post('generate',{job,input});
  assert.equal(answer.status,200);
  assert.match(answer.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await answer.json(),{summary:'导出文件缺少数据',description:'导出文件中只有表头。',unknowns:[]});
  assert.equal((await post('generate',{job,input})).status,429);
  assert.equal(f.provider.modelCalls.length,1);
  const query=await f.db.prepare('SELECT * FROM ai_jobs').all();
  assert.doesNotMatch(JSON.stringify(query.results),/导出|fixture-access|synthetic-model|private reasoning/);
  assert.equal(query.results[0].phase,'done');
  assert.deepEqual(await f.db.prepare('SELECT started,completed FROM ai_daily').first(),{started:1,completed:1});
});

test('P2 fails closed without a provider key, while manual drafts and fields stay available', async t => {
  const off=await fixture();
  t.after(()=>off.mf.dispose());
  const auth=await off.login();
  const session=await (await off.request('/api/session',auth)).json();
  assert.deepEqual(session.capabilities,{draft:true,source:false,create:false,ai:false,vision:false,models:[]});
  const headers={'X-Ticket-Partition':session.partition, 'X-Ticket-Client':'3', Origin:origin,'X-Ticket-Action':'draft','Content-Type':'application/json'};
  assert.equal((await off.request(base+'fields',auth,{headers})).status,200);
  assert.equal((await off.request(base+'queue',auth,{method:'POST',headers,body:JSON.stringify(ticket())})).status,503);
  assert.equal(off.provider.modelCalls.length,0);
});

test('five full CJK sources fit in one generation request and the total byte limit still applies', async () => {
  const slot = ticket();
  const reference = Array.from({ length: 5 }, (_, index) => {
    const key = 'A-' + (index + 1);
    return { key, url: backlog + '/view/' + key, summary: key, description: '设计仕様'.repeat(10000) };
  });
  const before = f.provider.modelCalls.length;
  assert.equal((await post('queue', slot)).status, 200);
  const send = material => post('generate', { job: slot.job, input: { ...input, reference, material } },
    { headers: { 'X-Ticket-Editor': '1' } });
  assert.equal((await send('x'.repeat(1024 * 1024))).status, 413);
  assert.equal(f.provider.modelCalls.length, before);
  assert.equal((await send('补充资料')).status, 200);
  const prompt = JSON.parse(f.provider.modelCalls.at(-1).messages[1].content[0].text);
  assert.deepEqual(prompt.references.issues.map(issue => issue.description.length), Array(5).fill(40000));
});

test('large image requests remain bounded and invalid base64 cannot spend the reservation', async () => {
  const { job } = ticket();
  const payload = { job, action: 'analyze' };
  const before = f.provider.modelCalls.length;
  assert.equal((await post('queue', payload)).status, 200);
  const send = suffix => post('analyze', { job, input: {
    name: '测试画面.jpg', dataUrl: 'data:image/jpeg;base64,/9j/AAECAwQFBgcI' + suffix,
  } });
  assert.equal((await send('A'.repeat(330000))).status, 413);
  assert.equal((await send('A'.repeat(247000) + '    ')).status, 400);
  assert.equal((await send('A'.repeat(247000) + '@@!!')).status, 400);
  assert.equal(f.provider.modelCalls.length, before);
  const result = await send('A'.repeat(247000));
  assert.equal(result.status, 200);
  assert.equal(f.provider.modelCalls.length, before + 1);
  assert.equal((await result.json()).text, '点击导出后只有表头。');
});

test('only the editor opts into local wording checks, other current clients receive fully validated drafts', async () => {
  const { editorDraft } = await import('../../src/core/editor-draft.js');
  const body = { ...input, template: '## 现象\n## 预期' };
  const { input: prepared, finish } = editorDraft(body);
  const candidate = { summary: '导出异常', description: '## 预期\n## 现象\n导出为空', unknowns: [] };
  f.provider.overrides.set('model', () => Response.json({ choices: [{
    finish_reason: 'stop',
    message: { content: JSON.stringify({ ...candidate, privateField: 'secret' }), reasoning: 'hidden' },
  }] }));
  try {
    for (const rev of ['1', '', 'other']) {
      const slot = ticket();
      assert.equal((await post('queue', slot)).status, 200);
      const result = await post('generate', { job: slot.job, input: prepared }, { headers: { 'X-Ticket-Editor': rev } });
      if (rev === '1') {
        assert.equal(result.status, 200);
        const wire = await result.json();
        assert.deepEqual(wire, candidate);
        assert.throws(() => finish(wire));
      } else assert.equal(result.status, 502);
    }
  } finally { f.provider.overrides.delete('model'); }
});

test('failed generations expose a reason without disclosing private replies or replaying them', async () => {
  const cases = [
    [() => Response.json({ choices: [{ finish_reason: 'length', message: { content: 'private reply' } }] }), 'truncated'],
    [() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'private reply' } }] }), 'draft_format'],
    [() => Response.json({ error: { message: 'private error' } }), 'upstream'],
  ];
  try {
    for (const [respond, failure] of cases) {
      f.provider.overrides.set('model', respond);
      const slot = ticket(), before = f.provider.modelCalls.length;
      assert.equal((await post('queue', slot)).status, 200);
      const res = await post('generate', { job: slot.job, input: { ...input, ordinary: true } },
        { headers: { 'X-Ticket-Editor': '1' } });
      assert.equal(res.status, 502);
      assert.deepEqual(await res.json(), { failure });
      assert.equal(f.provider.modelCalls.length, before + 1);
      assert.equal(f.provider.modelCalls.at(-1).response_format, undefined);
    }
  } finally { f.provider.overrides.delete('model'); }
});
