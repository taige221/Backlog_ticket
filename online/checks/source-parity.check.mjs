import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixtureFiles } from '../../scripts/p0/fixtures/files.js';
import { scanRepository } from '../../scripts/source-sync/scan.mjs';
import { withLocalStore } from '../../scripts/source-sync/local.mjs';
import { syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { searchSource } from '../worker/source-search.js';

// The P0 date and permission examples now cross a TS client and Java/SQL service.
// Fixtures are synthetic text, never compiled or evaluated.
function sources(id, snapshot) {
  const web = id === 'web';
  const files = web ? Object.fromEntries(Object.entries(fixtureFiles({ snapshot, scope: 'web' }))
    .map(([path, body]) => [path.slice(4).replace(/\.js$/, '.ts'), body])) : {
    'src/Export.java': [
      '@GetMapping("/receipts.csv")',
      'return receipt.issuedAt.atZone(ZoneOffset.UTC).toLocalDate();',
    ].join('\r\n'),
    'src/Reprint.java': [
      '@PostMapping("/tickets/reprint")',
      'if (!user.has("ticket.reprint") || user.team != ticket.team) return 403;',
      'if (ticket.state != FINAL) return 409;',
    ].join('\n'),
    'src/Discount.java': 'boolean mayEdit = role == CASHIER || role == MANAGER;',
    'src/発送記録.sql': "SELECT issued_at FROM history WHERE label = '発送予定';",
    'src/fragment.sql': '-- abc bcd cde',
    ...(snapshot === 'v1' && { 'src/Legacy.java': '@GetMapping("/legacy-export")' }),
  };
  files['src/common.sql'] = web ? '-- client orderId' : '-- server orderID';
  files['src/test/skip.sql'] = 'SELECT filteredFixture';
  for (let n = 0; n < 35; n++) {
    files['src/reports/Report' + n + (web ? '.ts' : '.java')] = 'registerReport(' + n + ');';
  }
  return files;
}

async function commit(root, id, snapshot) {
  const directory = join(root, id);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=unit@example.invalid', ...args], { cwd: directory,
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  await mkdir(directory, { recursive: true });
  if (snapshot === 'v1') git('init', '-q', '-b', 'dev');
  else await rm(join(directory, 'src'), { recursive: true });
  for (const [path, body] of Object.entries(sources(id, snapshot))) {
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  git('add', '-Af');
  git('commit', '-qm', snapshot);
  return scanRepository({ id, directory, ref: 'refs/heads/dev', directories: ['src'],
    extensions: [id === 'web' ? '.ts' : '.java', '.sql'], excludeTests: true });
}

// Reference the actual filtered Git text without consulting any D1 rows or FTS functions.
function literal(scans, query, repository, list) {
  const hits = [];
  for (const { id, files } of scans) {
    if (repository && repository !== id) continue;
    for (const { path, body } of files) {
      if (list) {
        if (path.toLowerCase().includes(query.replaceAll('\\', '/').toLowerCase())) hits.push({ repository: id, path });
      } else {
        body.split(/\r?\n/).forEach((text, i) => {
          if (text.includes(query)) hits.push({ repository: id, path, line: i + 1, text });
        });
      }
    }
  }
  return hits;
}

async function compare(db, scope, scans, [query, count, repository, list = false]) {
  const expected = literal(scans, query, repository, list);
  assert.equal(expected.length, count, 'Git reference: ' + query);
  const actual = [], seen = new Set();
  let cursor;
  do {
    const page = await searchSource(db, scope, list ? 'list_files' : 'search_code', { query, repository, cursor });
    assert.ok(page.items.length <= (list ? 300 : 60), query);
    if (!cursor && query === 'registerReport' && !repository) {
      assert.equal(page.truncated, true);
      assert.equal(new Set(page.items.map(hit => hit.repository)).size, 2);
    }
    if (!cursor && query === 'addStatusTab') assert.equal(page.items.length, 5);
    actual.push(...page.items);
    assert.equal(page.truncated, !!page.cursor, query);
    cursor = page.cursor;
    assert.ok(!seen.has(cursor) && seen.size < 10, 'non-progressing cursor: ' + query);
    seen.add(cursor);
  } while (cursor);
  const sorted = rows => rows.map(({ repository, path, line, text }) =>
    JSON.stringify([repository, path, line, text])).sort();
  assert.deepEqual(sorted(actual), sorted(expected), 'D1 vs Git: ' + query);
}

test('双仓 Git → D1 对照，逐条核对路径、原文、行号、截断续读和跨版本删除改名', async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withLocalStore(join(root, 'store'), async db => {
    for (const snapshot of ['v1', 'v2']) {
      const scans = await Promise.all(['web', 'service'].map(id => commit(root, id, snapshot)));
      await syncRepositories(db, 'trial', scans);
      const { results: scope } = await db.prepare(
        "SELECT repo AS id,bucket,build FROM source_slots WHERE project='trial' AND phase='active' ORDER BY repo"
      ).all();
      assert.deepEqual(scope.map(s => s.id), ['service', 'web']);
      const old = snapshot === 'v1';
      const cases = [
        ['/legacy-export', old ? 1 : 0], ['TRIAL_NOTICE', 1],
        ['oldBanner.ts', old ? 1 : 0, 'web', true], ['banners/trial.ts', old ? 0 : 1, 'web', true],
      ];
      if (old) cases.push(
        ['issuedAt', 2], ['/receipts.csv', 2], ['Asia/Tokyo', 1], ['ZoneOffset.UTC', 1],
        ['/tickets/reprint', 2], ['ticket.reprint', 2], ['403', 1], ['409', 1], ['403', 0, 'web'],
        ['mayEdit', 1], ['発送', 2], ['発送済み', 1], ['补打', 2], ['発', 1, 'web'], ['ID', 1, 'service'],
        ['orderId', 2], ['orderID', 2], ['ORDERID', 0], ['status[0]+?', 1], ['"OR"', 1],
        ['abcde', 0], ['refundFeatureEnabled', 0], ['filteredFixture', 0],
        ['registerReport', 70], ['registerReport', 35, 'service'], ['addStatusTab', 7],
        ['SRC\\COMMON.SQL', 2, undefined, true], ['発送記録', 1, 'service', true],
      );
      for (const entry of cases) {
        await t.test([snapshot, ...entry].join(' '), () => compare(db, scope, scans, entry));
      }
      const read = (repository, path, start, end) => searchSource(db, scope, 'read_file', { repository, path, start, end });
      assert.equal((await read('web', 'src/common.sql')).text, '1: -- client orderId\n');
      assert.equal((await read('service', 'src/common.sql')).text, '1: -- server orderID\n');
      const first = await read('web', 'src/history.ts', 1, 402);
      assert.equal(first.nextStart, 401);
      const last = await read('web', 'src/history.ts', first.nextStart);
      assert.equal(last.nextStart, 'EOF');
      assert.equal(last.text, '401: export const historyDays = 90\n402: export const exportDays = 30\n');
      if (!old) await assert.rejects(read('service', 'src/Legacy.java'));
    }
  });
});
