import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { repositoryRuleHash, scanRepository, validateRepository } from '../../scripts/source-sync/scan.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=unit@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'source-scan-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, 'checkout');
  git(root, 'init', '-q', '-b', 'main', directory);
  const repo = { directory, id: 'frontend', ref: 'refs/heads/main',
    directories: ['src'], extensions: ['.ts'], excludeTests: true };
  async function commit(entries) {
    for (const [path, data] of Object.entries(entries)) {
      const file = join(directory, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    }
    git(directory, 'add', '-Af');
    git(directory, 'commit', '-qm', 'fixture');
    return git(directory, 'rev-parse', 'HEAD');
  }
  return { repo, root, directory, commit };
}

const definition = 'src/main/resources/demo/definition';
const item = definition + '/item/item_ORDER_1.json';
const document = definition + '/document/document_ORDER_1.json';
const validation = 'src/test/java/demo/validation/rules/OrderValidationTest.java';
const digest = data => createHash('sha256').update(data).digest('hex');
const supplement = (path, data) => ({ path, sha256: digest(data) });

test('补充文件仅按 Git 精确路径和字节摘要纳入，未配置时保持旧范围与规则摘要', async t => {
  const { repo, commit, directory } = await fixture(t);
  const backend = { ...repo, id: 'backend', extensions: ['.java'] };
  const files = { [item]: '\ufeff{"label":"申請"}\r\n', [document]: '{"enabled":true}', [validation]: 'class OrderValidationTest {}' };
  const supplementalFiles = Object.entries(files).map(([path, body]) => supplement(path, body));
  const sha = await commit({
    ...files,
    'src/main/java/Order.java': 'class Order {}',
    [item.replace('/demo/', '/shadow/')]: files[item],
    [validation.replace('/demo/', '/shadow/')]: files[validation],
    [item.replace('_1', '_10')]: files[item],
  });
  const previous = await scanRepository(backend);
  assert.deepEqual(previous.files.map(f => f.path), ['src/main/java/Order.java']);
  assert.deepEqual(previous.excluded, { outside_scope: 4, test: 2 });
  assert.equal(previous.ruleHash, digest(JSON.stringify({ version: 2, source: directory, directories: ['src'],
    extensions: ['.java'], excludeTests: true, excludePaths: [] })));
  assert.deepEqual(await scanRepository({ ...backend, supplementalFiles: [] }), previous);
  const config = { ...backend, supplementalFiles };
  await writeFile(join(directory, item), 'uncommitted');
  const approved = await scanRepository(config, { previous });
  assert.equal(approved.sha, sha);
  assert.notEqual(approved.ruleHash, previous.ruleHash);
  assert.deepEqual(approved.files.map(f => f.path), ['src/main/java/Order.java', document, item, validation]);
  for (const { path, sha256 } of supplementalFiles) {
    assert.deepEqual(approved.files.find(f => f.path === path), { path, body: files[path], digest: sha256 });
  }
  assert.deepEqual(approved.excluded, { outside_scope: 2, test: 1 });
  assert.equal((await scanRepository({ ...config, supplementalFiles: [...supplementalFiles].reverse() },
    { previous: approved })).unchanged, true);
  assert.notEqual(repositoryRuleHash({ ...config, id: 'other' }), approved.ruleHash);
  assert.deepEqual((await scanRepository(backend, { previous: approved })).files, previous.files);
  const changed = { ...backend, supplementalFiles: [supplement(item, files[item].trim())] };
  await assert.rejects(scanRepository(changed, { previous: approved }), { code: 'SUPPLEMENT_CHANGED' });
  await commit({ [item]: files[item].replace('\r\n', '\n') });
  await assert.rejects(scanRepository(config, { previous: approved }), { code: 'SUPPLEMENT_CHANGED' });
  // The identical blob in a different package must never satisfy a missing path.
  await rm(join(directory, item));
  await commit({});
  await assert.rejects(scanRepository(config, { previous: approved }), { code: 'SUPPLEMENT_UNAVAILABLE' });
});

test('补充配置拒绝通配、越界、重复路径、任意 JSON 和非校验测试 Java', () => {
  const check = supplementalFiles => validateRepository({ id: 'backend', directory: tmpdir(), ref: 'refs/heads/main',
    directories: ['src'], extensions: ['.java'], excludeTests: true, supplementalFiles });
  const valid = supplement(item, 'body');
  for (const bad of [null, {}, [null], [{}], [valid, valid], [valid, supplement(item, 'other')],
    [{ ...valid, extra: true }], [{ ...valid, sha256: valid.sha256.toUpperCase() }], [{ ...valid, sha256: 'x' }]]) {
    assert.throws(() => check(bad), /配置无效/);
  }
  for (const path of ['/src/' + item, 'src2/' + item, 'src/../' + item, 'src//'+item, 'src/*.json',
    'src/main/resources/config.json', item.replace('item_', 'document_'), item.replace('ORDER_1', '*'),
    item.replace('demo', 'de?o'), item.replace('demo', '[a-z]'), item.replace('demo', '{a,b}'),
    item.replace('demo', '.env'), item.replace('demo', 'build'), item.replace('demo', 'secrets'),
    validation.replace('test/java', 'main/java'), validation.replace('/validation/', '/test/'),
    validation.replace('ValidationTest.java', 'Test.java'), validation.replace('.java', '.kt')]) {
    assert.throws(() => check([supplement(path, 'body')]), /配置无效/, path);
  }
});

test('补充清单不能绕过排除路径、符号链接、体积、二进制、编码、LFS 和凭据保护', async t => {
  const { repo, directory, commit } = await fixture(t);
  const body = 'password = "never-upload-example";';
  const files = {
    OMIT: '{}', SIZE: 'a'.repeat(262145), BINARY: 'a\0b', UTF: Buffer.from([0xfe]),
    LFS: 'version https://git-lfs.github.com/spec/v1\n', KEY: body,
  };
  const name = key => item.replace('ORDER_1', key);
  await mkdir(dirname(join(directory, item)), { recursive: true });
  await symlink('item_OMIT.json', join(directory, name('LINK')));
  await commit(Object.fromEntries(Object.entries(files).map(([key, data]) => [name(key), data])));
  for (const [key, data] of Object.entries({ ...files, LINK: files.OMIT })) {
    const entry = supplement(name(key), data);
    const config = { ...repo, supplementalFiles: [entry], excludePaths: [name('OMIT')],
      ...(key === 'KEY' && { reviewedMatches: [{ ...entry, line: 1, column: 1 }] }) };
    await assert.rejects(scanRepository(config), { code: 'SUPPLEMENT_UNAVAILABLE' }, key);
  }
});

test('按已提交 Git 对象读取，原样保留 UTF-8 BOM、换行、中文路径、空文本和多批文件', async t => {
  const { repo, directory, commit } = await fixture(t);
  const body = '\ufeff日本語\r\n';
  const first = await commit({ 'src/文 件.ts': body, 'src/a.ts': '', 'server/src/Info.java': 'back',
    ...Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['src/f' + i + '.ts', 'same'])) });
  const second = await commit({ 'src/a.ts': 'new' });
  await writeFile(join(directory, 'src/a.ts'), 'staged');
  git(directory, 'add', 'src/a.ts');
  await writeFile(join(directory, 'src/untracked.ts'), 'untracked');
  const result = await scanRepository({ ...repo, ref: first });
  assert.equal(result.sha, first);
  assert.equal(result.files.length, 67);
  assert.equal(result.files[0].body, '');
  assert.deepEqual(result.files.at(-1), { path: 'src/文 件.ts', body,
    digest: createHash('sha256').update(body).digest('hex') });
  const head = await scanRepository(repo);
  assert.equal(head.sha, second);
  assert.equal(head.files[0].body, 'new');
  assert.equal(head.ruleHash, result.ruleHash);
  assert.match(head.ruleHash, /^[a-f0-9]{64}$/);
  const custom = await scanRepository({ ...repo, id: 'backend', directories: ['server/src'], extensions: ['.java'] });
  assert.deepEqual(custom.files.map(f => f.path), ['server/src/Info.java']);
  assert.notEqual(custom.ruleHash, head.ruleHash);
});

test('同步仅在提交和筛选规则均不变时跳过 Git 清单与正文，普通盘点仍完整读取', async t => {
  const { repo, commit } = await fixture(t);
  const sha = await commit({ 'src/a.ts': 'v1', 'src/a.test.ts': 'test' });
  const { id, ruleHash } = await scanRepository(repo);
  assert.equal(repositoryRuleHash({ ...repo, ref: sha }), ruleHash);
  const other = { ...repo, directory: join(repo.directory, 'other') };
  assert.notEqual(repositoryRuleHash(other), ruleHash);
  const origin = 'https://example.invalid/repo.git';
  assert.equal(repositoryRuleHash({ ...repo, origin }), repositoryRuleHash({ ...other, origin }));
  assert.notEqual(repositoryRuleHash({ ...repo, origin }), repositoryRuleHash({ ...repo, origin: origin + '2' }));
  const previous = { sha, ruleHash };
  const children = [];
  const track = event => children.push(event.process);
  const spawned = channel('child_process');
  spawned.subscribe(track);
  try {
    assert.deepEqual(await scanRepository(repo, { previous }), { id, sha, ruleHash, unchanged: true });
  } finally {
    spawned.unsubscribe(track);
  }
  const commands = children.flatMap(child => child.spawnargs);
  assert.ok(commands.includes('rev-parse'));
  assert.ok(!commands.includes('ls-tree') && !commands.includes('cat-file'));
  assert.equal((await scanRepository(repo)).files.length, 1);
  const changed = await scanRepository({ ...repo, excludeTests: false }, { previous });
  assert.notEqual(changed.ruleHash, ruleHash);
  assert.equal(changed.files.length, 2);
  const next = await commit({ 'src/a.ts': 'v2' });
  const updated = await scanRepository(repo, { previous });
  assert.equal(updated.sha, next);
  assert.equal(updated.files[0].body, 'v2');
});

test('目录边界、受保护路径、非普通文件及可疑内容均不可出现在扫描结果', async t => {
  const { repo, directory, commit } = await fixture(t);
  await mkdir(join(directory, 'src'));
  await symlink('../outside.ts', join(directory, 'src/link.ts'));
  const secret = 'glpat-' + 'x'.repeat(21);
  await commit({ 'src2/path.ts': '', 'outside.ts': '', 'src/item.test.ts': '', 'src/__fixtures__/a.ts': '',
    'src/build/script.ts': '', 'src/.env/config.ts': '', 'src/secret.ts': '', 'src/data.ts': secret,
    'src/bad.ts': Buffer.from([0xfe]), 'src/binary.ts': 'a\0b',
    'src/lfs.ts': 'version https://git-lfs.github.com/spec/v1\n', 'src/big.ts': 'a'.repeat(262145),
    'src/ok.ts': 'a'.repeat(262144) });
  const result = await scanRepository(repo);
  assert.deepEqual(result.files.map(f => f.path), ['src/ok.ts']);
  assert.deepEqual(result.excluded, { outside_scope: 2, test: 2, protected_or_build: 3, suspicious: 1,
    not_regular: 1, encoding: 1, binary: 1, lfs: 1, oversize: 1 });
  assert.ok(!JSON.stringify(result).includes(secret));
  const all = await scanRepository({ ...repo, excludeTests: false });
  assert.equal(all.files.length, 3);
  assert.notEqual(all.ruleHash, result.ruleHash);
});

test('默认离线，显式拉取只刷新 origin 跟踪分支，兼容裸仓库，不改变本地工作树', async t => {
  const { repo, directory, commit, root } = await fixture(t);
  const old = await commit({ 'src/file.ts': 'old' });
  const mirror = join(root, 'mirror.git');
  git(root, 'clone', '-q', '--mirror', directory, mirror);
  const local = join(root, 'local');
  git(root, 'clone', '-q', directory, local);
  const track = { ...repo, directory: local, ref: 'refs/remotes/origin/main' };
  await writeFile(join(local, 'src/file.ts'), 'dirty');
  const latest = await commit({ 'src/file.ts': 'new' });
  const previous = await scanRepository(track);
  assert.equal(previous.sha, old);
  for (const dir of [local, mirror]) {
    const result = await scanRepository({ ...track, directory: dir }, { fetch: true, previous });
    assert.equal(result.sha, latest);
    assert.equal(result.files[0].body, 'new');
    assert.equal(git(dir, 'rev-parse', 'refs/heads/main'), old);
  }
  assert.equal(await readFile(join(local, 'src/file.ts'), 'utf8'), 'dirty');
  await assert.rejects(scanRepository(repo, { fetch: true }), /仅限 origin/);
  await assert.rejects(scanRepository({ ...track, directory }, { fetch: true }), /Git/);
});

test('拒绝无效引用、错误仓库及宽泛或畸形白名单，不泄露 Git 错误上下文', async t => {
  const { repo, directory, commit } = await fixture(t);
  await commit({ 'src/x.ts': 'data' });
  for (const bad of [{ id: 'bad.id' }, { directory: 'relative' }, { excludeTests: 1 },
    { directories: [] }, { directories: ['.'] }, { directories: ['src/../other'] }, { directories: ['src/.git'] },
    { extensions: ['*'] }, { extensions: ['.ts', '.ts'] }, { ref: 'HEAD' }, { ref: 'refs/tags/tag' },
    { ref: 'refs/remotes/origin/HEAD' }, { ref: 'refs/heads/main~1' }, { ref: 'refs/heads/one:two' }]) {
    assert.throws(() => validateRepository({ ...repo, ...bad }), /配置无效/);
  }
  await assert.rejects(scanRepository({ ...repo, directory: join(directory, 'src') }), /根目录/);
  await assert.rejects(scanRepository({ ...repo, ref: 'refs/heads/private-branch' }),
    e => !e.message.includes('private-branch') && !e.message.includes(directory) && !e.stderr);
});
