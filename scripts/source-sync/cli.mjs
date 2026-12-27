#!/usr/bin/env node
// Maintenance CLI. Git fetch and remote D1 are separate opt-ins.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gitEnvironment, repositoryRuleHash, scanRepository, supplementalErrors, validateRepository } from './scan.mjs';
import { checkRemoteSchema, cloudflareD1, isD1Target } from './d1.mjs';

const usage = `node scripts/source-sync/cli.mjs <scan|sync|status|rollback|repair> --config <配置文件> --repo <仓库 ID> [--repo <另一仓库 ID> ...]
node scripts/source-sync/cli.mjs sync --config <配置文件> --due [--fetch] [--remote]
scan 可附加 --review <新文件>，在本机记录命中疑似凭据的仓库、提交和相对路径。
scan 仅盘点本地提交。sync 默认读本地 Git，仅显式加 --fetch 时拉取 origin。
sync、status、rollback 默认操作本地库。加 --remote 才直连配置中 d1 指向的数据库，需 CLOUDFLARE_API_TOKEN。
多次指定 --repo 联动发布或回退。--due 独立同步已到北京时间 09:00 更新时点的每日仓库。`;

const messages = new Map(Object.entries({
  USAGE: usage,
  CONFIG: '无法读取配置或配置不符合要求，请对照 example.json 检查。',
  UNKNOWN_REPO: '请只选择配置中的仓库。',
  MIRROR: '镜像准备失败，请检查远端地址、目标目录和分支。',
  SCAN: '读取仓库失败，请检查本地目录、提交及拉取权限。',
  ...supplementalErrors,
  REVIEW: '无法新建本地排查记录，请检查目录权限和文件是否已存在。',
  EMPTY: '未找到符合范围的文件，未发布空快照。',
  SUSPICIOUS: '命中可疑凭据，已阻止发布。请在本机排查。',
  SOURCE_BUSY: '本地同步正在运行，请稍后再试。',
  SOURCE_INVALID: '同步数据不符合要求。',
  SOURCE_CONFLICT: '当前版本有变化，请重新核对后再试。',
  SOURCE_VERIFY: '候选快照校验失败，未发布。',
  SOURCE_INDEX: '索引覆盖异常，未发布。远程库请暂停该仓并由维护者修复对应 D1，repair 仅用于本地库。',
  SOURCE_PROTECTED: '候选区仍受保护或被调查任务占用，请稍后再试。',
  SOURCE_ROLLBACK: '所选范围没有可用的完整回退版本，请检查联动发布范围。',
  SOURCE_ROLLBACK_APPLIED: '回退已提交，但读取新状态失败。请用相同目标执行 status 核对，远程库加 --remote，勿重复回退。',
  SOURCE_DENIED: '无权操作此范围。',
  SOURCE_EXPIRED: '快照已过期。',
  D1_AUTH: '请检查 CLOUDFLARE_API_TOKEN 和目标账户的 D1 权限。',
  D1_TARGET: '未找到目标 D1，请核对账户和数据库标识。',
  D1_SCHEMA: '目标 D1 缺少源码表、索引或变更跟踪，请核对部署迁移 0009 和 0011。',
  D1_LIMIT: 'D1 API 当前限流，请稍后再试。',
  D1_UNAVAILABLE: '暂时无法读取 D1，稍后可重试。',
  D1_UNCERTAIN: '未收到完整写入回执，请先用 status --remote 核对版本。同步可重跑，回退需先确认结果。',
  D1_QUERY: 'D1 拒绝请求或返回异常，请检查迁移、权限和额度。',
  STORE: '本地数据库操作失败，请检查 online 依赖和独立状态目录。',
}));
const fail = code => { throw Object.assign(new Error(messages.get(code)), { code }); };
// Never serialize a Git, filesystem, or D1 error. It may contain credentials or SQL values.
export const errorOf = error => {
  const code = messages.has(error?.code) ? error.code : 'STORE';
  return { code, message: messages.get(code) };
};

function options(args) {
  const [action, ...flags] = args;
  if (!['scan', 'sync', 'status', 'rollback', 'repair'].includes(action)) fail('USAGE');
  const ids = [];
  let config, review, due = false, fetch = false, remote = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--config' || flag === '--repo' || (flag === '--review' && action === 'scan')) {
      const value = flags[++i];
      if (!value || value.startsWith('-')) fail('USAGE');
      if (flag === '--config' && !config) config = value;
      else if (flag === '--review' && !review) review = value;
      else if (flag === '--repo' && !ids.includes(value)) ids.push(value);
      else fail('USAGE');
    } else if (flag === '--due' && !due && action === 'sync') due = true;
    else if (flag === '--fetch' && !fetch && action === 'sync') fetch = true;
    else if (flag === '--remote' && !remote && ['sync', 'status', 'rollback'].includes(action)) remote = true;
    else fail('USAGE');
  }
  if (!config || due === Boolean(ids.length)) fail('USAGE');
  return { action, ids, config, due, fetch, review, remote };
}

const exactKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));
const validText = (s, n) => typeof s === 'string' && s.trim() && s.length <= n && !/[\x00-\x1f\x7f]/.test(s);
const absolute = s => validText(s, 4096) && isAbsolute(s) && dirname(resolve(s)) !== resolve(s);
const repoKeys = ['id', 'directory', 'ref', 'directories', 'extensions', 'excludeTests',
  'label', 'purpose', 'daily', 'maxAgeHours', 'origin', 'excludePaths', 'reviewedMatches', 'supplementalFiles'];

function allowedOrigin(origin) {
  if (absolute(origin)) return true;
  if (!validText(origin, 2048) || !/^(?:https|ssh):\/\//.test(origin)) return false;
  const url = new URL(origin);
  return !!url.hostname && url.pathname.length > 1 && !url.password && !url.search && !url.hash
    && (!url.username || (url.protocol === 'ssh:' && url.username === 'git'));
}

async function configuration(file) {
  try {
    const raw = await readFile(file);
    const pin = process.env.TICKET_SOURCE_CONFIG_SHA256;
    if (pin !== undefined && createHash('sha256').update(raw).digest('hex') !== pin) fail('CONFIG');
    const config = JSON.parse(raw.toString('utf8'));
    if (!exactKeys(config, ['project', 'repositories', 'stateDir', 'd1']) || typeof config.project !== 'string'
        || (config.d1 !== undefined && !isD1Target(config.d1))
        || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(config.project)
        || !Array.isArray(config.repositories) || (config.stateDir !== undefined && !absolute(config.stateDir))) fail('CONFIG');
    const seen = new Set();
    for (const repo of config.repositories) {
      if (!exactKeys(repo, repoKeys) || seen.has(repo.id)
          || (repo.daily !== undefined && typeof repo.daily !== 'boolean')
          || (repo.maxAgeHours !== undefined && (!Number.isInteger(repo.maxAgeHours) || repo.maxAgeHours < 1 || repo.maxAgeHours > 8760))
          || (repo.label !== undefined && !validText(repo.label, 80))
          || (repo.purpose !== undefined && !validText(repo.purpose, 300))
          || (repo.origin !== undefined && (!allowedOrigin(repo.origin) || !repo.ref.startsWith('refs/remotes/origin/')))) fail('CONFIG');
      validateRepository(repo);
      seen.add(repo.id);
    }
    config.stateDir ??= resolve(import.meta.dirname, '../../.ticket/source-sync', config.project);
    return config;
  } catch { fail('CONFIG'); }
}

const exec = promisify(execFile);
const exists = path => lstat(path).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

// An origin in the trusted configuration is an identity check even for offline scans.
// Only create a new, checkout-free mirror on explicit sync --fetch.
async function prepareMirror(repo, fetch) {
  if (!repo.origin) return false;
  try {
    const env = gitEnvironment();
    Object.assign(env, { GIT_ALLOW_PROTOCOL: 'https:ssh:file', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' });
    const git = (...args) => exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { env, timeout: 180_000, encoding: 'utf8' });
    const verify = async path => {
      const { stdout } = await git('-C', path, 'remote', 'get-url', '--all', 'origin');
      if (stdout.trimEnd() !== repo.origin) fail('MIRROR');
    };
    if (await exists(repo.directory)) {
      await verify(repo.directory);
      return false;
    }
    if (!fetch) fail('MIRROR');
    const parent = await realpath(dirname(repo.directory));
    for (let p = parent; ; p = dirname(p)) {
      if (await exists(join(p, '.git'))) fail('MIRROR');
      if (dirname(p) === p) break;
    }
    const tmp = await mkdtemp(join(parent, '.ticket-mirror-'));
    try {
      const branch = repo.ref.slice('refs/remotes/origin/'.length);
      await git('clone', '--no-checkout', '--no-local', '--no-tags', '--single-branch', '--branch', branch, '--', repo.origin, tmp);
      await verify(tmp);
      if (await exists(repo.directory)) fail('MIRROR');
      await rename(tmp, repo.directory);
    } catch (error) {
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
    return true;
  } catch { fail('MIRROR'); }
}

async function scan(repo, fetch, previous, onSuspicious) {
  const cloned = await prepareMirror(repo, fetch);
  const result = await scanRepository(repo, { fetch: fetch && !cloned, previous, onSuspicious })
    .catch(error => fail(Object.hasOwn(supplementalErrors, error?.code) ? error.code : 'SCAN'));
  const { label, purpose, daily, maxAgeHours } = repo;
  return { ...result, label, purpose, daily, maxAgeHours, fetched: fetch, tracksRemote: repo.ref.startsWith('refs/remotes/') };
}

async function inventory(repositories, review) {
  const reports = [], flags = [];
  for (const repo of repositories) {
    const { id, sha, files, excluded, reviewed } = await scan(repo, false, undefined, item => flags.push(item));
    const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.body), 0);
    reports.push({ id, sha, files: files.length, bytes, excluded, ...(reviewed && { reviewed }),
      publishable: !!files.length && !excluded.suspicious });
  }
  if (review) await writeFile(review, JSON.stringify(flags, null, 2) + '\n', {flag: 'wx', mode: 0o600})
    .catch(() => fail('REVIEW'));
  return reports;
}

// 09:00 China Standard Time is 01:00 UTC. A delayed run catches up only once.
export function dueWindow(ms) {
  return Math.floor((ms - 3_600_000) / 86_400_000) * 86_400_000 + 3_600_000;
}

export function dueRepositories(repositories, statuses, now = Date.now() / 1000, fetch = false) {
  const latest = dueWindow(now * 1000) / 1000;
  const checks = new Map(statuses.map(row => [row.id, fetch ? row.fetchedAt : row.checkedAt]));
  return repositories.filter(repo => repo.daily && (checks.get(repo.id) ?? 0) < latest);
}

// Display only identifiers, revision and operational counters. Labels and
// free-text repository descriptions belong to configuration, never CLI logs.
const publicStatus = rows => rows.map(({ id, sha, checkedAt, fetchedAt, files, daily, maxAgeSeconds }) =>
  ({ id, sha, checkedAt, fetchedAt, files, daily: Boolean(daily), maxAgeSeconds }));

async function withStore(stateDir, target, run) {
  const { withLocalStore, withStateLock } = await import('./local.mjs');
  if (!target) return withLocalStore(stateDir, db => run(db, join(stateDir, 'manifests')));
  const db = cloudflareD1(target, process.env.CLOUDFLARE_API_TOKEN);
  const key = createHash('sha256').update(target.accountId + '/' + target.databaseId).digest('hex');
  return withStateLock(stateDir, async root => {
    await checkRemoteSchema(db);
    const report = await run(db, join(root, 'remote', key, 'manifests'));
    return { ...report, remote: true, d1: db.usage };
  });
}

async function run({ action, ids, config, due, fetch, review, remote }) {
  const { project, stateDir, repositories, d1 } = await configuration(config);
  if (remote && !d1) fail('CONFIG');
  const selected = due ? repositories.filter(repo => repo.daily) : ids.map(id =>
    repositories.find(repo => repo.id === id) ?? fail('UNKNOWN_REPO'));
  if (action === 'scan') return { project, action, repositories: await inventory(selected, review) };
  if (!selected.length) return { project, action, results: [] };
  const { syncRepositories, sourceStatus, rollbackRepositories, repairIndexes } = await import('./sync.mjs');
  return withStore(stateDir, remote && d1, async (db, manifestDir) => {
    if (action === 'status') return { project, action, repositories: publicStatus(await sourceStatus(db, project, ids)) };
    if (action === 'repair') return { project, action, result: await repairIndexes(db, project, ids) };
    if (action === 'rollback') {
      const rules = new Map(selected.map(repo => [repo.id, repositoryRuleHash(repo)]));
      return { project, action, result: publicStatus(await rollbackRepositories(db, project, ids, rules)) };
    }
    const statuses = await sourceStatus(db, project, selected.map(repo => repo.id));
    const publish = async group => {
      const scans = [];
      for (const repo of group) {
        const snapshot = await scan(repo, fetch, statuses.find(row => row.id === repo.id));
        if (snapshot.excluded?.suspicious) fail('SUSPICIOUS');
        if (!snapshot.unchanged && !snapshot.files.length) fail('EMPTY');
        scans.push(snapshot);
      }
      return syncRepositories(db, project, scans, { manifestDir });
    };
    if (!due) return { project, action, result: await publish(selected) };
    const results = [];
    for (const repo of dueRepositories(selected, statuses, Date.now() / 1000, fetch)) {
      try { results.push({ id: repo.id, result: await publish([repo]) }); }
      catch (error) { results.push({ id: repo.id, error: errorOf(error) }); }
    }
    return { project, action, results };
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else {
    try {
      const report = await run(options(process.argv.slice(2)));
      console.log(JSON.stringify(report));
      if (report.results?.some(item => item.error)) process.exitCode = 1;
    } catch (error) {
      console.error(JSON.stringify(errorOf(error)));
      process.exitCode = 1;
    }
  }
}
