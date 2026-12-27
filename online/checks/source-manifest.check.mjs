import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withLocalStore } from '../../scripts/source-sync/local.mjs';
import { rollbackRepositories, syncRepositories, verifyAllIndexes } from '../../scripts/source-sync/sync.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
function file(name, value) {
  const body = 'const internalFixtureOnly = "导出记录 ' + value + '";';
  return { path: 'src/' + name + '.ts', body, digest: hash(body) };
}
const stable = file('stable', 'never changes');
const version = (revision, ...files) => ({
  id: 'web', sha: hash(revision), ruleHash: hash('policy'),
  files: [stable, file('amount', revision), ...files],
});
const allowReuse = db => db.prepare("UPDATE source_slots SET protect_until=0 WHERE phase='retired'").run();

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'source-manifests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestDir = join(root, 'manifests');
  const open = run => withLocalStore(join(root, 'db'), run);
  const sync = async (db, scan, options) =>
    (await syncRepositories(db, 'trial', [scan], { manifestDir, ...options }))[0];
  async function manifests() {
    const files = (await readdir(manifestDir)).filter(name => name.endsWith('.json')).sort();
    assert.equal(files.length, 2);
    return Promise.all(files.map(async name => {
      const path = join(manifestDir, name);
      const text = await readFile(path, 'utf8');
      assert.doesNotMatch(text, /internalFixtureOnly|导出记录|"body"\s*:/);
      const { files: rows } = JSON.parse(text);
      assert.ok(rows.some(row => row.path === stable.path && row.digest === stable.digest));
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), ['digest', 'id', 'path']);
        assert.ok(Number.isSafeInteger(row.id));
      }
      return { path, text };
    }));
  }
  return { open, sync, manifests, manifestDir };
}

// Record executed SQL, including batched reads. An unchanged sentinel row
// distinguishes a whole-slot download from a targeted check of a changed row.
function observe(db) {
  const inventory = [], bodies = [];
  function record(sql, result) {
    if (/\bFROM\s+source_files\b/i.test(sql)) {
      if (result.results.some(r => r.digest === stable.digest && !('body' in r))) inventory.push(sql);
      if (result.results.some(r => r.body === stable.body)) bodies.push(sql);
    }
    return result;
  }
  function wrap(sql, raw) {
    const all = async () => record(sql, await raw.all());
    return {
      sql, raw, all, bind: (...args) => wrap(sql, raw.bind(...args)),
      run: async () => record(sql, await raw.run()),
      first: async column => {
        const row = (await all()).results[0];
        return row && column ? row[column] : row ?? null;
      },
    };
  }
  const proxy = {
    prepare: sql => wrap(sql, db.prepare(sql)),
    batch: async group => (await db.batch(group.map(q => q.raw))).map((r, i) => record(group[i].sql, r)),
  };
  return { proxy, inventory, bodies };
}

async function checkActive(db, scan) {
  const { results } = await db.prepare(`SELECT path,digest,body FROM source_files
    JOIN source_slots USING(bucket) WHERE project='trial' AND repo='web' AND phase='active' ORDER BY path`).all();
  assert.deepEqual(results, [...scan.files].sort((a, b) => a.path.localeCompare(b.path)));
}

test('a reopened A/B store diffs the retired slot without downloading its inventory or unchanged bodies', async t => {
  const { open, sync, manifests } = await fixture(t);
  const a = version('one', file('old', 'moved'), file('drop', 'removed'));
  const b = version('two', file('only-in-b', 'second'));
  const c = version('three', file('new', 'moved'), file('extra', 'added'));
  await open(async db => {
    await sync(db, a);
    await sync(db, b);
    await manifests();
  });
  await open(async db => {
    await allowReuse(db);
    const { proxy, inventory, bodies } = observe(db);
    const { added, modified, renamed, deleted } = await sync(proxy, c);
    assert.deepEqual({ added, modified, renamed, deleted }, { added: 1, modified: 1, renamed: 1, deleted: 1 });
    assert.deepEqual(inventory, []);
    assert.deepEqual(bodies, []);
    await checkActive(db, c);
    await manifests();
    await rollbackRepositories(db, 'trial', ['web']);
    await checkActive(db, b);
    await allowReuse(db);
    assert.equal((await sync(proxy, c)).batches, 0);
    await checkActive(db, c);
    await verifyAllIndexes(db);
  });
});

test('missing, malformed and stale manifests recover the candidate inventory before computing the delta', async t => {
  const { open, sync, manifests } = await fixture(t);
  await open(async db => {
    await sync(db, version('1'));
    await sync(db, version('2'));
    for (const [revision, damage] of [[3, 'missing'], [4, 'malformed'], [5, 'wrong digest'], [6, 'stale build']]) {
      await allowReuse(db);
      const digest = file('amount', String(revision - 2)).digest;
      const candidate = (await manifests()).find(entry => entry.text.includes(digest));
      assert.ok(candidate);
      if (damage === 'missing') await rm(candidate.path);
      if (damage === 'malformed') await writeFile(candidate.path, '{"files":[');
      if (damage === 'wrong digest') await writeFile(candidate.path, candidate.text.replace(stable.digest, hash('bad')));
      if (damage === 'stale build') {
        await db.prepare("UPDATE source_slots SET build=? WHERE phase='retired'").bind(randomUUID()).run();
      }
      const { proxy, inventory } = observe(db);
      const target = version(String(revision));
      const { added, modified, renamed, deleted } = await sync(proxy, target);
      assert.ok(inventory.length, damage + ' must fall back to D1');
      assert.deepEqual([added, modified, renamed, deleted], [0, 1, 0, 0]);
      await checkActive(db, target);
      await manifests();
    }
  });
});

test('a partial candidate survives disconnect without replaying its committed batch from the old manifest', async t => {
  const { open, sync, manifests } = await fixture(t);
  const b = version('second');
  const target = version('third', ...Array.from({ length: 34 }, (_, i) => file('item' + i, i)));
  await open(async db => {
    await sync(db, version('first'));
    await sync(db, b);
    await allowReuse(db);
    await assert.rejects(sync(db, target, { onBatch({ added, modified }) {
      assert.equal(added + modified, 32);
      throw new Error('disconnected');
    } }), /disconnected/);
    await checkActive(db, b);
  });
  await open(async db => {
    const { added, modified, batches } = await sync(db, target);
    assert.equal(added + modified, 3);
    assert.equal(batches, 1);
    await checkActive(db, target);
    await manifests();
    await verifyAllIndexes(db);
  });
});

test('an out-of-band body edit invalidates a seemingly current manifest even when the stored digest matches', async t => {
  const { open, sync, manifests } = await fixture(t);
  await open(async db => {
    const target = version('third');
    await sync(db, version('first'));
    await sync(db, version('second'));
    await allowReuse(db);
    const before = await manifests();
    const row = await db.prepare(`UPDATE source_files SET body=?
      WHERE bucket=(SELECT bucket FROM source_slots WHERE phase='retired') AND path=? RETURNING digest`)
      .bind(file('stable', 'tampered').body, stable.path).first();
    assert.equal(row.digest, stable.digest);
    assert.deepEqual(await manifests(), before);
    await sync(db, target);
    await checkActive(db, target);
    await verifyAllIndexes(db);
  });
});

test('a failure writing the local manifest leaves the active version intact and the candidate reusable', async t => {
  const { open, sync, manifests, manifestDir } = await fixture(t);
  const first = version('first'), next = version('second');
  await open(async db => {
    await sync(db, first);
    // A file in the way fails reliably even when the test user can bypass chmod.
    const blocked = join(manifestDir, 'not-a-directory');
    await writeFile(blocked, 'fixture');
    await assert.rejects(sync(db, next, { manifestDir: blocked }), error => ['EEXIST', 'ENOTDIR'].includes(error.code));
    await checkActive(db, first);
  });
  await open(async db => {
    assert.equal((await sync(db, next)).batches, 0);
    await checkActive(db, next);
    await manifests();
  });
});
