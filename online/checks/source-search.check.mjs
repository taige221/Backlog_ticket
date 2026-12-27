import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureFiles } from '../../scripts/p0/fixtures/files.js';
import { withLocalStore } from '../../scripts/source-sync/local.mjs';
import { searchSource } from '../worker/source-search.js';

const web = { id: 'web', bucket: 1 }, api = { id: 'api', bucket: 2 };
const scope = [web, api];

async function insert(db, bucket, files) {
  const sql = db.prepare('INSERT INTO source_files VALUES(?,?,?,?,?,?,?)');
  const statements = Object.entries(files).map(([path, body], i) => {
    const pairs = body.matchAll(/(?=([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2}))/gu);
    return sql.bind(bucket * 1000000 + i, bucket, path, path.toLowerCase(), 'example', body,
      [...new Set(Array.from(pairs, match => match[1]))].join(' '));
  });
  while (statements.length) await db.batch(statements.splice(0, 30));
}

test('source tools use a private local D1 with the actual index triggers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await withLocalStore(dir, async db => {
    const call = (name, args, selected = scope) => searchSource(db, selected, name, args);
    const search = (query, args = {}) => call('search_code', { query, ...args });
    const list = (args = {}) => call('list_files', args);
    const read = args => call('read_file', args);
    for (const [n, snapshot] of ['v2', 'v1'].entries()) {
      for (const { id, bucket } of scope) {
        const files = fixtureFiles({ snapshot, scope: id });
        await insert(db, bucket + n * 2, Object.fromEntries(Object.entries(files)
          .map(([path, body]) => [path.slice(id.length + 1), body])));
      }
    }
    await t.test('P0 reference queries, excerpts and negative reads across snapshots', async () => {
      const cases = JSON.parse(await readFile(new URL('../../scripts/p0/fixtures/cases.json', import.meta.url)));
      const fullPath = row => row.repository + '/' + row.path;
      for (const item of cases) {
        const selected = scope.filter(r => !item.scope || item.scope === 'both' || r.id === item.scope)
          .map(r => ({ ...r, bucket: r.bucket + (item.snapshot === 'v1' ? 2 : 0) }));
        for (const [query, expected] of Object.entries(item.search ?? {})) {
          const { items } = await call('search_code', { query }, selected);
          assert.deepEqual(items.map(row => fullPath(row) + ':' + row.line).sort(), expected.sort(), item.id);
        }
        for (const [query, expected] of Object.entries(item.list ?? {})) {
          const { items } = await call('list_files', { query }, selected);
          assert.deepEqual(items.map(fullPath).sort(), expected.sort(), item.id);
        }
        for (const { path, next, contains, ...rest } of item.read ?? []) {
          const [repository, ...parts] = path.split('/');
          const row = await call('read_file', { repository, path: parts.join('/'), ...rest }, selected);
          if (next !== undefined) assert.equal(String(row.nextStart), String(next), item.id);
          if (contains) assert.ok(row.text.includes(contains), item.id);
        }
        for (const path of item.absent ?? []) {
          const [repository, ...parts] = path.split('/');
          await assert.rejects(call('read_file', { repository, path: parts.join('/') }, selected));
        }
        if (item.capped) {
          const { query, limit, total } = item.capped;
          const first = await call('search_code', { query }, selected);
          assert.equal(first.items.length, limit);
          assert.deepEqual(first.truncatedRepositories, ['api']);
          const last = await call('search_code', { query, cursor: first.cursor }, selected);
          assert.equal(last.truncated, false);
          assert.equal(new Set([...first.items, ...last.items].map(fullPath)).size, total);
        }
      }
    });

    await t.test('scope, repository, path and parameter checks fail closed', async () => {
      const path = 'src/routes.js';
      assert.match((await read({ repository: 'web', path })).text, /orderId/);
      assert.match((await read({ repository: 'api', path })).text, /commit/);
      await assert.rejects(read({ path }));
      await assert.rejects(read({ path: '../src/routes.js', repository: 'web' }));
      await assert.rejects(call('read_file', { path, repository: 'api' }, [web]));
      await assert.rejects(call('list_files', {}, []));
      await assert.rejects(call('list_files', {}, [web, web]));
      await assert.rejects(call('list_files', { bucket: 2 }));
      await assert.rejects(call('unknown', {}));
      await assert.rejects(search('', {}));
      await assert.rejects(search('x'.repeat(201)));
      await assert.rejects(search('hello', { cursor: 'bogus' }));
      assert.deepEqual((await search('/orders/commit', { repository: 'web' })).items, []);
      assert.deepEqual((await search('/legacy-export')).items, []);
      const first = await search('addStatusTab');
      assert.equal(first.items.length, 5);
      assert.deepEqual((await search('addStatusTab', { cursor: first.cursor })).items.map(x => x.line), [6, 7]);
      await assert.rejects(search('abc', { cursor: first.cursor }));
      await assert.rejects(call('search_code', { query: 'addStatusTab', cursor: first.cursor }, [web]));
      await assert.rejects(call('search_code', { query: 'addStatusTab', cursor: first.cursor },
        [{ id: 'web', bucket: 3 }, api]));
      await assert.rejects(call('search_code', { query: 'addStatusTab', cursor: first.cursor },
        [{ ...web, build: 'reused' }, api]));
    });

    await t.test('multi-repository fairness and bounded fallback scans', async () => {
      const pair = [{ id: 'a', bucket: 5 }, { id: 'b', bucket: 6 }];
      for (const { bucket } of pair) await insert(db, bucket, Object.fromEntries(Array.from(
        { length: bucket === 5 ? 301 : 2 }, (_, i) => ['src/Item' + i + '.ts', 'same same\r\n' + (i === 65 ? 'X' : '')])));
      const page = (query, cursor) => call('search_code', { query, cursor }, pair);
      const first = await page('same');
      assert.deepEqual(first.items.slice(0, 4).map(x => x.repository), ['a', 'b', 'a', 'b']);
      assert.equal(first.items.length, 60);
      assert.deepEqual(first.truncatedRepositories, ['a']);
      const second = await page('same', first.cursor);
      assert.equal(second.items.length, 60);
      assert.equal(new Set([...first.items, ...second.items].map(x => x.repository + x.path)).size, 120);
      await assert.rejects(page('X'), /单个仓库/);
      const single = cursor => call('search_code', { query: 'X', repository: 'a', cursor }, pair);
      const short = await single();
      assert.equal(short.items.length, 0);
      assert.equal(short.truncated, true);
      assert.equal((await single(short.cursor)).items[0].line, 2);
      const all = [];
      let cursor;
      do {
        const result = await call('list_files', { query: 'SRC\\', cursor }, pair);
        assert.ok(result.items.length <= 300);
        all.push(...result.items.map(x => x.repository + x.path));
        cursor = result.cursor;
        assert.ok(all.length <= 303);
      } while (cursor);
      assert.equal(new Set(all).size, 303);
    });

    await t.test('incomplete file and exhausted neighbours resume without duplicates', async () => {
      const selected = [{ id: 'one', bucket: 8 }];
      const rows = n => Array(n).fill('same').join('\n');
      await insert(db, 8, { a: rows(2), b: rows(12), c: rows(3), d: rows(6) });
      const found = [];
      let cursor;
      for (let i = 0; i < 3; i++) {
        const page = await call('search_code', { query: 'same', cursor }, selected);
        assert.equal(page.truncated, i < 2);
        assert.equal(page.items.filter(x => x.path === 'b').length, i < 2 ? 5 : 2);
        found.push(...page.items.map(x => x.path + x.line));
        cursor = page.cursor;
      }
      assert.equal(found.length, 23);
      assert.equal(new Set(found).size, 23);
    });

    await t.test('bounded source lookup keeps later matches and avoids full bucket scans', async () => {
      const selected = [{ id: 'selective', bucket: 10 }];
      const files = Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['src/' + i + '.ts', 'unrelated']));
      files['src/edge.ts'] = '界'.repeat(223) + 'needLe' + 'x'.repeat(2400);
      files['src/late.ts'] = 'needLe\r\n' + 'x'.repeat(3000) + '\r\nlate needLe';
      files['src/last.ts'] = '😀'.repeat(224) + 'needLe' + 'y'.repeat(1300);
      await insert(db, 10, files);
      let reads = 0;
      const measured = { prepare: q => db.prepare(q), async batch(group) {
        const result = await db.batch(group);
        for (const {meta} of result) reads += meta.rows_read;
        return result;
      } };
      const page = await searchSource(measured, selected, 'search_code', { query: 'needLe' });
      assert.equal(page.truncated, false);
      assert.deepEqual(page.items.map(hit => hit.line), [1,1,3,1]);
      assert.equal(page.items[0].text, files['src/edge.ts'].slice(0,800));
      assert.equal(page.items[2].text, 'late needLe');
      assert.equal(page.items[3].text.length, 800);
      assert.ok(reads < 100, 'expected bounded rowid lookups, read ' + reads);
    });

    await t.test('fair first loads shrink with density and recover from misleading same-line repetitions', async () => {
      const scope = [{id: 'ui', bucket: 11}, {id: 'lib', bucket: 12}];
      const files = Object.fromEntries(Array.from({length: 61}, (_, n) => ['file-' + n,
        'ordinary\n' + 'frequent\n'.repeat(8) + 'oneLine '.repeat(n === 0 ? 8 : 1) + '\n' + 'z'.repeat(1500)]));
      for (const {bucket} of scope) await insert(db, bucket, files);
      for (const [query, expected, rounds] of [['ordinary', 60, 2], ['frequent', 12, 2], ['oneLine', 120, 3]]) {
        let loads = 0, batches = 0;
        const measured = {prepare: q => db.prepare(q), async batch(group) {
          batches++;
          const result = await db.batch(group);
          for (const packet of result) loads += packet.results.filter(row => row.body !== undefined).length;
          return result;
        }};
        const pending = searchSource(measured, scope, 'search_code', {query});
        assert.equal(batches, 1, 'first query should be scheduled before yielding');
        const first = await pending;
        assert.equal(first.items.length, 60);
        assert.equal(loads, expected);
        assert.equal(batches, rounds);
        assert.ok(first.items.every((item,i) => item.repository === scope[i % 2].id));
        const second = await call('search_code', {query, cursor:first.cursor}, scope);
        assert.equal(second.items.length, 60);
        assert.equal(new Set([...first.items,...second.items].map(v => [v.repository,v.path,v.line].join(':'))).size,120);
        if (query === 'frequent') assert.equal(second.items[0].line, 7);
      }
    });

    await t.test('bounded read returns exact CRLF, multibyte, empty and unterminated lines', async () => {
      const scope = [{id: 'docs', bucket: 13}];
      const body = '😀日本語'.repeat(2000) + '\r\n' + 'ab\r\n'.repeat(32000) + '\nend\r';
      await insert(db, 13, {file: body, empty: '', trailing: 'a\n'});
      let transferred;
      const measured = {prepare: q => ({bind: (...values) => ({async first() {
        const row = await db.prepare(q).bind(...values).first();
        transferred = row.body;
        return row;
      }})})};
      const page = await searchSource(measured, scope,'read_file',{path:'file'});
      assert.equal(Array.from(transferred).length, 24001);
      assert.equal(page.totalLines, 32003);
      assert.equal(page.nextStart, 401);
      assert.equal(page.text.split('\n')[0], '1: ' + '😀日本語'.repeat(2000));
      const last = await call('read_file',{path:'file',start:32001},scope);
      assert.equal(last.text, '32001: ab\n32002: \n32003: end\r\n');
      assert.equal(last.nextStart, 'EOF');
      assert.equal((await call('read_file',{path:'empty'},scope)).text, '1: \n');
      assert.equal((await call('read_file',{path:'trailing'},scope)).text, '1: a\n2: \n');
    });

    await t.test('large file budget resumes at the first deferred file', async () => {
      const selected = [{ id: 'one', bucket: 9 }];
      const body = 'LARGE'.padEnd(256 * 1024);
      await insert(db, 9, { a: body, b: body, c: body, d: body, e: body });
      const slice = cursor => call('search_code', { query: 'LARGE', cursor }, selected);
      const first = await slice();
      assert.equal(first.truncated, true);
      assert.deepEqual(first.items.map(x => x.path), ['a', 'b', 'c', 'd']);
      const last = await slice(first.cursor);
      assert.equal(last.truncated, false);
      assert.deepEqual(last.items.map(x => x.path), ['e']);
    });

    await t.test('AI projects large search hits without changing line evidence, merge order or cursors', async t => {
      const selected = [{ id: 'ui', bucket: 14 }, { id: 'server', bucket: 15 }];
      const gap = '//12345678\r\n'.repeat(3000);
      const word = 'findThis';
      const files = {
        imported: [word + ' ' + word, ...Array(6).fill(gap + 'call ' + word + '();')].join('\r\n'),
        late: gap.repeat(4) + '😀'.repeat(501) + word + '😀'.repeat(600) + '\r\n' + word,
        small: 'only ' + word,
        five: Array(5).fill(gap.slice(0, 12000) + '日本語' + word).join('\n'),
        one: 'x'.repeat(20_000) + word.repeat(20),
      };
      for (const {bucket} of selected) await insert(db, bucket, files);
      const first = async ai => {
        let bytes = 0, reads = 0, batches = 0;
        const measured = { prepare: q => db.prepare(q), async batch(group) {
          batches++;
          const results = await db.batch(group);
          for (const packet of results) {
            reads += packet.meta.rows_read;
            bytes += Buffer.byteLength(JSON.stringify(packet.results));
          }
          return results;
        }};
        const result = await searchSource(measured, selected, 'search_code', {query: word}, {ai});
        return {result, bytes, reads, batches};
      };
      const plain = await first(false), ai = await first(true);
      t.diagnostic(`D1 result bytes ${plain.bytes} -> ${ai.bytes}, rows read ${plain.reads} -> ${ai.reads}`);
      assert.deepEqual(ai.result, plain.result);
      assert.equal(ai.batches, plain.batches);
      assert.ok(ai.bytes < plain.bytes / 10);
      assert.ok(ai.reads < 500);
      assert.deepEqual(ai.result.truncatedRepositories, ['ui', 'server']);
      assert.equal(ai.result.items.length, 28);
      const args = {query: word, cursor: ai.result.cursor};
      const last = await searchSource(db, selected, 'search_code', args, {ai:true});
      assert.deepEqual(last, await call('search_code', args, selected));
      assert.deepEqual(last.items.map(r => r.line), [15006,15006,18007,18007]);
      assert.equal(last.truncated, false);
      await assert.rejects(call('search_code', {query: word, ai: true}, selected));
    });

    await t.test('AI can resume midway through a projected file after a dense first load and refill', async () => {
      const selected = [{ id: 'a', bucket: 16 }, { id: 'b', bucket: 17 }];
      const query = '発送';
      const files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['file-' + i,
        query.repeat(6) + '\n' + ('😀'.repeat(900) + query + '\r\n').repeat(i ? 5 : 3) + 'x'.repeat(8000)]));
      for (const {bucket} of selected) await insert(db, bucket, files);
      const page = cursor => searchSource(db, selected, 'search_code', {query, cursor}, {ai: true});
      const first = await page();
      assert.deepEqual(first, await call('search_code', {query}, selected));
      assert.equal(first.items.length, 60);
      assert.equal(first.items.at(-1).path, 'file-6');
      assert.equal(first.items.at(-1).line, 1);
      const last = await page(first.cursor);
      assert.equal(last.truncated, false);
      const hits = [...first.items, ...last.items];
      assert.equal(hits.length, 80);
      assert.equal(new Set(hits.map(r => [r.repository, r.path, r.line].join(':'))).size, 80);
    });

    await t.test('literal verification, long lines, unsupported pairs and empty listing', async () => {
      const selected = [{ id: 'one', bucket: 7 }];
      const path = 'src/Ä.vue';
      await insert(db, 7, { [path]: 'abc bcd\n' + 'x'.repeat(25000) + 'LONGKEY\nA%\n' });
      const hit = query => call('search_code', { query }, selected);
      assert.deepEqual((await hit('abcd')).items, []);
      assert.equal((await hit('A%')).items[0].line, 3);
      const long = (await hit('LONGKEY')).items[0];
      assert.equal(long.line, 2);
      assert.ok(long.text.includes('LONGKEY') && long.text.length <= 800);
      assert.equal((await call('read_file', { path }, selected)).nextStart, 2);
      await assert.rejects(call('read_file', { path, start: 2 }, selected), /24000/);
      assert.equal((await call('list_files', { query: 'ä.VUE' }, selected)).items[0].path, path);
      assert.ok((await list()).items.length > 0);
    });
  });
});
