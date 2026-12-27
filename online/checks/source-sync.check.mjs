import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSource, withLocalStore } from '../../scripts/source-sync/local.mjs';
import { syncRepositories, rollbackRepositories, sourceStatus, verifyAllIndexes, repairIndexes } from '../../scripts/source-sync/sync.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const scan = (id, rev, files = { 'src/file.ts': 'version ' + rev }) => ({
  id, sha: hash(rev), ruleHash: hash('v1'), excluded: {},
  files: Object.entries(files).map(([path, body]) => ({ path, body, digest: hash(body) })),
});
const sync = (db, ...scans) => syncRepositories(db, 'trial', scans);
const rollback = (db, ...ids) => rollbackRepositories(db, 'trial', ids);
const status = async (db, ...ids) => Object.fromEntries((await sourceStatus(db,'trial',ids)).map(x => [x.id,x.sha]));
const allowReuse = db => db.prepare("UPDATE source_slots SET protect_until=0 WHERE phase='retired'").run();
async function state(t) {
  const dir = await mkdtemp(join(tmpdir(), 'source-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a legacy store rebuilds untracked data once and can resume the clean part of a rebuild', async t => {
  const dir = await state(t);
  const files = Object.fromEntries(Array.from({length: 36}, (_, i) => ['src/' + i + '.ts', 'version ' + i]));
  const active = scan('web', 'current');
  const target = scan('web', 'new', files);
  await withLocalStore(dir, async db => {
    await sync(db, scan('web', 'legacy', files));
    await sync(db, active);
    await allowReuse(db);
    // Recreate a populated 0009 store. The old digest and probe still match.
    for (const action of ['insert', 'update', 'delete']) {
      await db.prepare('DROP TRIGGER source_file_' + action + '_dirty').run();
    }
    await db.prepare('ALTER TABLE source_slots DROP COLUMN files_dirty').run();
    await db.prepare("UPDATE source_files SET body='version wrong' WHERE path='src/0.ts'").run();
  });
  await withLocalStore(dir, async db => {
    assert.deepEqual(await status(db, 'web'), { web: active.sha });
    await assert.rejects(syncRepositories(db, 'trial', [target], { onBatch({added, deleted}) {
      if (added) {
        assert.equal(deleted, 36);
        assert.equal(added, 28);
        throw new Error('disconnected');
      }
    } }), /disconnected/);
  });
  await withLocalStore(dir, async db => {
    const [stats] = await sync(db, target);
    assert.equal(stats.deleted, 0);
    assert.equal(stats.added, 8);
    assert.equal((await db.prepare("SELECT body FROM source_files WHERE path='src/0.ts'").first()).body, 'version 0');
    await verifyAllIndexes(db);
    await db.prepare('DROP TRIGGER source_file_update_dirty').run();
    await assert.rejects(migrateSource(db), { code: 'STORE' });
  });
});

test('interrupted joint build resumes after restart, without reimporting committed batches', async t => {
  const dir = await state(t);
  const old = [scan('web','v1'),scan('api','v1')];
  const next = [scan('web','v2'), scan('api','v2',
    Object.fromEntries(Array.from({length:65}, (_,i) => ['src/'+i+'.java','class Foo' + i])))];
  await withLocalStore(dir, async db => {
    await assert.rejects(withLocalStore(dir, () => assert.fail()), {code:'SOURCE_BUSY'});
    await sync(db,...old);
    await assert.rejects(syncRepositories(db,'trial',next,{ onBatch({id}) {
      if (id === 'api') throw new Error('disconnected');
    } }), /disconnected/);
    assert.deepEqual(await status(db,'web','api'), {web:hash('v1'),api:hash('v1')});
  });
  await withLocalStore(dir, async db => {
    const rows = await sync(db,...next);
    assert.deepEqual(rows.map(({added,batches})=>[added,batches]), [[0,0],[33,2]]);
    await assert.rejects(rollback(db,'api'), {code:'SOURCE_ROLLBACK'});
    assert.deepEqual(await status(db,'web','api'), {web:hash('v2'),api:hash('v2')});
    await rollback(db,'api','web');
    assert.deepEqual(await status(db,'web','api'), {web:hash('v1'),api:hash('v1')});
    await verifyAllIndexes(db);
  });
});

test('third release applies additions, moves, edits and deletes relative to its own slot', async t => {
  await withLocalStore(await state(t),async db => {
    const a = scan('service','one',{'src/old.ts':'初回abc','src/edit.ts':'削除old','src/gone.ts':'消失gone'});
    const b = scan('service','two');
    const c = scan('service','three',{'src/new.ts':'初回abc','src/edit.ts':'更新new','src/add.ts':'追加add'});
    await sync(db,a);
    await sync(db,b);
    await assert.rejects(sync(db,c),{code:'SOURCE_PROTECTED'});
    await allowReuse(db);
    const [stats] = await sync(db,c);
    assert.deepEqual(stats,{id:'service',changed:true,added:1,renamed:1,modified:1,deleted:1,batches:1});
    const [noop] = await sync(db,c);
    assert.equal(noop.changed,false);
    assert.equal(noop.batches,0);
    const removed = await db.prepare("SELECT count(*) AS n FROM source_short WHERE source_short MATCH '削除 OR 消失'").first();
    assert.equal(removed.n,0);
    await verifyAllIndexes(db);
  });
});

test('a single target leaves other repositories untouched across manifest pages', async t => {
  await withLocalStore(await state(t), async db => {
    const files = Object.fromEntries(Array.from({ length: 410 }, (_, i) =>
      ['src/' + i + '.js', 'abc 申請 ' + i + ' long'.repeat(1024)]));
    await sync(db, scan('components','c1'), scan('web','w1'), scan('service','s1'));
    await db.prepare("UPDATE source_slots SET checked_at=1 WHERE repo!='web'").run();
    const others = async () => (await db.prepare("SELECT * FROM source_slots WHERE repo!='web' ORDER BY bucket").all()).results;
    const saved = await others();
    const [result] = await sync(db,scan('web','w2',files));
    assert.equal(result.added,410);
    assert.deepEqual(await others(),saved);
    assert.equal((await sourceStatus(db,'trial',['web']))[0].files,410);
    await verifyAllIndexes(db);
  });
});

test('the latest joint release owns unchanged members and can undo an added repository', async t => {
  await withLocalStore(await state(t),async db => {
    const a = scan('a','one'), b = scan('b','one');
    await sync(db,a);
    await sync(db,scan('a','two'),b);
    await rollback(db,'a','b');
    assert.deepEqual(await status(db,'a','b'),{a:a.sha});
    await allowReuse(db);
    await sync(db,scan('a','two'));
    await sync(db,b);
    await sync(db,scan('a','two'),scan('b','two'));
    await assert.rejects(rollback(db,'a'),{code:'SOURCE_ROLLBACK'});
    await allowReuse(db);
    await sync(db,scan('a','two'),scan('b','three'));
    await rollback(db,'a','b');
    assert.deepEqual(await status(db,'a','b'),{a:hash('two'),b:hash('two')});
  });
});

test('changed filters prevent rollback and invalid inputs cannot publish',async t => {
  await withLocalStore(await state(t),async db => {
    const old = scan('repo','old'), updated = {...scan('repo','new'),ruleHash:hash('new-policy')};
    await sync(db,old);
    await sync(db,updated);
    await assert.rejects(rollback(db,'repo'),{code:'SOURCE_ROLLBACK'});
    for(const bad of [
      [],[old,old],[scan('repo','bad',{})],[{...old,excluded:{suspicious:1}}],
      [scan('repo','bad',{'../escape':'text'})],[{...old,files:[{...old.files[0],body:'changed'}]}],
    ]) await assert.rejects(sync(db,...bad),{code:'SOURCE_INVALID'});
    assert.deepEqual(await status(db,'repo'),{repo:updated.sha});
  });
});

test('stale builds and invalid candidates cannot replace a working release',async t => {
  await withLocalStore(await state(t),async db => {
    const old = scan('repo','initial');
    await sync(db,old);
    const publish = action => syncRepositories(db,'trial',[scan('repo','future')],{onBatch:action});
    await assert.rejects(publish(async () => {
      await db.prepare("UPDATE source_files SET body='version wrong' WHERE bucket IN (SELECT bucket FROM source_slots WHERE phase='building')").run();
    }),{code:'SOURCE_VERIFY'});
    assert.deepEqual(await status(db,'repo'),{repo:old.sha});
    await assert.rejects(syncRepositories(db,'trial',[scan('repo','latest')], {onBatch:async () => {
      await db.prepare("UPDATE source_projects SET revision=revision+1 WHERE project='trial'").run();
    }}),{code:'SOURCE_CONFLICT'});
    assert.deepEqual(await status(db,'repo'),{repo:old.sha});
    await assert.rejects(publish(async () => {
      await db.prepare(`INSERT INTO source_body(source_body,rowid,body)
        SELECT 'delete',id,body FROM source_files WHERE bucket IN (SELECT bucket FROM source_slots WHERE phase='building')`).run();
    }),{code:'SOURCE_INDEX'});
    assert.deepEqual(await status(db,'repo'),{repo:old.sha});
    await assert.rejects(verifyAllIndexes(db));
    await assert.rejects(sync(db,scan('repo','future')),{code:'SOURCE_INDEX'});
    await assert.rejects(repairIndexes(db,'trial',['other']),{code:'SOURCE_DENIED'});
    await repairIndexes(db,'trial',['repo']);
    await sync(db,scan('repo','future'));
    await verifyAllIndexes(db);
    assert.deepEqual(await status(db,'repo'),{repo:hash('future')});
  });
});
