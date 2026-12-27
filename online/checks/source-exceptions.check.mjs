import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repositoryRuleHash, scanRepository } from '../../scripts/source-sync/scan.mjs';

const cli = fileURLToPath(new URL('../../scripts/source-sync/cli.mjs', import.meta.url));
const digest = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const path = 'src/rule.ts';
const prefix = '/*申請📝*/ ';
const match = 'password = "test-fixture-only-12345";';
const body = '\ufeff// Test\r\n' + prefix + match + '\r\n';
const approved = { path, sha256: digest(body), line: 2, column: prefix.length + 1 };
const declaration = 'private static final String ACCESS_TOKEN = "access_token";';
const lineReview = { path: 'src/ApplicationApi.java', lineSha256: digest(declaration) };
const base = { id: 'web', ref: 'refs/heads/dev', directories: ['src'], extensions: ['.ts'], excludeTests: true };

async function fixture(t, review = approved) {
  const directory = await mkdtemp(join(tmpdir(), 'source-reviewed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' };
  const options = { cwd: directory, env, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], options);
  git('init', '-q', '-b', 'dev');
  await mkdir(join(directory, 'src'));
  const repo = { ...base, directory, extensions: [extname(review.path)], reviewedMatches: [review] };
  const file = join(directory, 'config.json');
  await writeFile(file, JSON.stringify({ project: 'demo', repositories: [repo] }));
  return {
    repo,
    async commit(content) {
      await writeFile(join(directory, review.path), content);
      git('add', review.path);
      git('commit', '-qm', 'snapshot');
    },
    scanCLI() {
      const output = execFileSync(process.execPath, [cli, 'scan', '--config', file, '--repo', repo.id], options);
      assert.ok(!output.includes(directory) && !output.includes(review.path) && !output.includes('test-fixture-only'));
      return JSON.parse(output).repositories[0];
    },
  };
}

test('only the reviewed path, raw Git bytes and one-based JS coordinates permit a match', async t => {
  const { repo, commit } = await fixture(t);
  await commit(body);
  const previous = await scanRepository(repo);
  assert.deepEqual(previous.files, [{ path, body, digest: approved.sha256 }]);
  assert.equal(previous.reviewed, 1);
  assert.equal((await scanRepository(repo, { previous })).unchanged, true);
  assert.notEqual(repositoryRuleHash({ ...repo, id: 'other' }), previous.ruleHash);
  for (const change of [{ path: 'src/other.ts' }, { sha256: digest(body.trim()) },
    { line: 1 }, { column: approved.column - 1 }]) {
    const modified = { ...repo, reviewedMatches: [{ ...approved, ...change }] };
    assert.notEqual(repositoryRuleHash(modified), previous.ruleHash);
    const blocked = await scanRepository(modified, { previous });
    assert.equal(blocked.excluded.suspicious, 1);
    assert.deepEqual(blocked.files, []);
  }
  for (const id of [repo.id, 'service']) {
    const withoutReview = { ...base, directory: repo.directory, id };
    assert.notEqual(repositoryRuleHash(withoutReview), previous.ruleHash);
    assert.equal((await scanRepository(withoutReview, { previous })).excluded.suspicious, 1);
  }
});

test('a reviewed declaration can move within its file, but the path and entire trimmed line are pinned', async t => {
  const { repo, commit, scanCLI } = await fixture(t, lineReview);
  await commit(declaration);
  const previous = await scanRepository(repo);
  assert.equal(previous.reviewed, 1);
  assert.equal((await scanRepository(repo, { previous })).unchanged, true);
  for (const change of [{ path: 'src/Other.java' }, { lineSha256: digest('other') }]) {
    const changed = { ...repo, reviewedMatches: [{ ...lineReview, ...change }] };
    const result = await scanRepository(changed, { previous });
    assert.notEqual(result.ruleHash, previous.ruleHash);
    assert.equal(result.excluded.suspicious, 1);
  }
  await commit('// unrelated changes\r\nclass ApplicationApi {\r\n\t' + declaration + '  \r\n}\r\n');
  const moved = scanCLI();
  assert.equal(moved.publishable, true);
  assert.equal(moved.reviewed, 1);
  assert.equal(moved.files, 1);
});

test('changing the declaration, duplicating it or adding another hit blocks publication', async t => {
  const { commit, scanCLI } = await fixture(t, lineReview);
  for (const content of [declaration.replace('access_token', 'test-fixture-only-12345'),
    declaration.replace('access_token', 'short'), '// ' + declaration, declaration + ' // changed',
    declaration.replace(' = ', ' =\n  '), declaration + ' ' + declaration,
    declaration + '\n' + declaration, declaration + '\n' + match, match + '\n' + declaration]) {
    await commit(content);
    const result = scanCLI();
    assert.equal(result.publishable, false);
    assert.equal(result.excluded.suspicious, 1);
    assert.equal(result.files, 0);
  }
});

test('line reviews require one digest and cannot be combined with other exceptions for that file', () => {
  const check = reviewedMatches => repositoryRuleHash({ ...base, directory: tmpdir(), reviewedMatches });
  const samePath = { ...approved, path: lineReview.path };
  for (const bad of [[lineReview, lineReview], [lineReview, samePath], [samePath, lineReview],
    [{ ...lineReview, line: 2 }], [{ ...lineReview, lineSha256: 'abc' }], [{ ...lineReview, lineSha256: null }]]) {
    assert.throws(() => check(bad));
  }
  assert.equal(check([approved, lineReview]), check([lineReview, approved]));
});

test('each occurrence needs its own review even when file, digest and line are identical', async t => {
  const { repo, commit } = await fixture(t);
  const pair = body.trimEnd() + ' ' + match + '\r\n';
  await commit(pair);
  const first = { ...approved, sha256: digest(pair) };
  const second = { ...first, column: first.column + match.length + 1 };
  for (const entry of [first, second]) {
    const blocked = await scanRepository({ ...repo, reviewedMatches: [entry] });
    assert.equal(blocked.excluded.suspicious, 1);
    assert.deepEqual(blocked.files, []);
  }
  const both = await scanRepository({ ...repo, reviewedMatches: [first, second] });
  assert.equal(repositoryRuleHash({ ...repo, reviewedMatches: [second, first] }), both.ruleHash);
  assert.equal(both.reviewed, 2);
  assert.equal(both.files[0].body, pair);
});

test('malformed reviews and duplicate coordinates fail repository validation', () => {
  const check = reviewedMatches => repositoryRuleHash({ ...base, directory: tmpdir(), reviewedMatches });
  for (const bad of [null, {}, [null], [{}], [approved, { ...approved }],
    [approved, { ...approved, sha256: digest('other') }]]) assert.throws(() => check(bad), JSON.stringify(bad));
  for (const bad of [{ path: '../rule.ts' }, { path: 'src/../rule.ts' }, { sha256: 'g'.repeat(64) }, { sha256: '' },
    { line: 0 }, { line: '2' }, { column: 0 }, { column: 1.5 }, { extra: true }]) {
    assert.throws(() => check([{ ...approved, ...bad }]), JSON.stringify(bad));
  }
});

test('CLI scan accepts the reviewed Git version and blocks unrelated edits to the same file', async t => {
  const { commit, scanCLI } = await fixture(t);
  await commit(body);
  const accepted = scanCLI();
  assert.equal(accepted.publishable, true);
  assert.equal(accepted.reviewed, 1);
  assert.equal(accepted.files, 1);
  await commit(body + '// unrelated change\n');
  const changed = scanCLI();
  assert.equal(changed.publishable, false);
  assert.equal(changed.excluded.suspicious, 1);
  assert.equal(changed.files, 0);
});
