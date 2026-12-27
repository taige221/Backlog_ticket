import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, posix } from 'node:path';
import { safePath } from '../../src/source.js';

const MAX_BYTES = 256 * 1024;
const REMOTE = 'refs/remotes/origin/';
const OID = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const BUILD = /^(?:dist|target|vendor|out|build|generated|coverage|__snapshots__|.*\.min\.(?:js|css))$/i;
const TEST = /\/(?:__tests__|tests?|__mocks__|__fixtures__)\/|\.(?:test|spec)\./i;
const DEFINITION = /(?:^|\/)definition\/(?:item\/item_|document\/document_)[A-Z0-9_]+\.json$/;
const VALIDATION_TEST = /(?:^|\/)src\/test\/java\/(?:[^/]+\/)*validation\/(?:[^/]+\/)*[A-Za-z0-9_]+ValidationTest\.java$/;
const SECRET = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:glpat-|ghp_|sk-)[a-zA-Z0-9_-]{20,}|AKIA[A-Z0-9]{16}|(?:api_?key|access_?token|password|client_?secret)["']?\s*[:=]\s*["'][a-zA-Z0-9_+/=.-]{12,}["']/i;
const hash = value => createHash('sha256').update(value).digest('hex');

export const supplementalErrors = Object.freeze({
  SUPPLEMENT_UNAVAILABLE: '指定的补充文件在提交中缺失、不是普通文件或被保护规则排除，未发布。请核对路径和安全规则。',
  SUPPLEMENT_CHANGED: '补充文件的 SHA-256 与已复核版本不符，未发布。请重新检查文件内容和摘要。',
});
function rejectSupplement(code) {
  throw Object.assign(new Error(supplementalErrors[code]), { code });
}

function allowedPath(path) {
  return typeof path === 'string' && path.isWellFormed() && !/[\\\x00-\x1f\x7f]/.test(path) &&
    safePath(path) && path.split('/').every(part => part && part !== '.' && part !== '..' && !BUILD.test(part));
}

function validRef(ref) {
  if (typeof ref !== 'string') return false;
  if (OID.test(ref)) return true;
  return /^refs\/(?:heads|remotes\/origin)\/[a-zA-Z0-9._/-]+$/.test(ref) &&
    !ref.includes('..') && !ref.endsWith('.') && ref !== REMOTE + 'HEAD' &&
    ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function validList(list, check) {
  return Array.isArray(list) && list.length > 0 && [...list].every(check) && new Set(list).size === list.length;
}

function validSupplements({ supplementalFiles, directories }) {
  if (!Array.isArray(supplementalFiles)) return false;
  const seen = new Set();
  for (const item of supplementalFiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2 ||
        !Object.hasOwn(item, 'path') || !Object.hasOwn(item, 'sha256')) return false;
    const { path, sha256 } = item;
    if (!allowedPath(path) || /[*?\[\]{}]/.test(path) || seen.has(path) ||
        !directories.some(dir => path.startsWith(dir + '/')) ||
        !(DEFINITION.test(path) || VALIDATION_TEST.test(path)) ||
        typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return false;
    seen.add(path);
  }
  return true;
}

function validReviews(items) {
  if (!Array.isArray(items)) return false;
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !allowedPath(item.path)) return false;
    const { path, sha256, line, column, lineSha256 } = item;
    if (Object.hasOwn(item, 'lineSha256')) {
      // A line review is exclusive to a single occurrence in this file.
      if (Object.keys(item).length !== 2 || typeof lineSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(lineSha256) ||
          items.filter(other => other?.path === path).length !== 1) return false;
      continue;
    }
    if (Object.keys(item).length !== 4 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
        !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return false;
    const key = JSON.stringify([path, line, column]);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

// A reviewed occurrence never exempts the rest of the file. Coordinates use
// the original UTF-8 text decoded by Git, counting JS code units from 1.
function reviewedCount(items, digest, body) {
  if (!items) return 0;
  const { lineSha256 } = items[0];
  let count = 0;
  for (const match of body.matchAll(new RegExp(SECRET, 'gi'))) {
    const start = body.lastIndexOf('\n', match.index - 1) + 1;
    if (lineSha256) {
      if (count || match[0].includes('\n')) return 0;
      const end = body.indexOf('\n', match.index);
      const text = body.slice(start, end < 0 ? body.length : end).trim();
      if (hash(text) !== lineSha256) return 0;
    } else {
      const line = body.slice(0, match.index).split('\n').length;
      const column = match.index - start + 1;
      if (!items.some(item => item.sha256 === digest && item.line === line && item.column === column)) return 0;
    }
    count++;
  }
  return count;
}

export function validateRepository(repo) {
  if (!repo || typeof repo.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(repo.id) ||
      typeof repo.directory !== 'string' || !isAbsolute(repo.directory) || !repo.directory.isWellFormed() ||
      /[\x00-\x1f\x7f]/.test(repo.directory) || !validRef(repo.ref) ||
      !validList(repo.directories, allowedPath) ||
      !validList(repo.extensions, ext => typeof ext === 'string' && /^\.[a-z0-9]+$/.test(ext)) ||
      (repo.supplementalFiles !== undefined && !validSupplements(repo)) ||
      (repo.reviewedMatches !== undefined && !validReviews(repo.reviewedMatches)) ||
      (repo.excludePaths !== undefined && (!Array.isArray(repo.excludePaths) ||
        (repo.excludePaths.length && !validList(repo.excludePaths, allowedPath)))) ||
      typeof repo.excludeTests !== 'boolean') {
    throw new Error('源码仓库配置无效，请检查标识、绝对目录、完整引用、目录和扩展名白名单及测试文件开关');
  }
  return repo;
}

// Keep D1 credentials out of git, SSH and credential helpers.
export function gitEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|CLOUDFLARE_|CF_API_)/i.test(key)));
}

// No implicit network access, replacement objects, inherited Git directory or index.
function git(cwd, args, { input, fetch = false } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: fetch ? 'https:ssh:file' : '' };
    // Never propagate Git errors, which can include URLs, local paths or object data.
    const fail = () => reject(new Error(fetch ? '无法拉取指定的 origin 分支' : '本地 Git 读取失败，请检查仓库、引用和对象完整性'));
    const child = execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env, encoding: 'buffer', timeout: fetch ? 120_000 : 30_000, maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout) => error ? fail() : resolve(stdout));
    child.stdin.on('error', fail);
    child.stdin.end(input);
  });
}

async function pin({ directory, ref }, fetch) {
  const info = (await git(directory, ['rev-parse', '--is-bare-repository', '--is-inside-work-tree', '--show-prefix'])).toString();
  if (info !== 'false\ntrue\n\n' && info !== 'true\nfalse\n\n') throw new Error('必须指定 Git 工作树根目录或裸仓库');
  if (fetch) {
    if (!ref.startsWith(REMOTE)) throw new Error('拉取仅限 origin 远端跟踪分支');
    await git(directory, ['remote', 'get-url', 'origin']);
    const symrefs = await git(directory, ['for-each-ref', '--format=%(symref)', ref]);
    if (symrefs.toString().trim()) throw new Error('不能拉取到符号引用');
    await git(directory, ['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
      '--no-auto-maintenance', '--refmap=', 'origin', '+refs/heads/' + ref.slice(REMOTE.length) + ':' + ref], { fetch: true });
  }
  const oid = OID.test(ref) ? ref.toLowerCase() :
    (await git(directory, ['show-ref', '--verify', '--hash', ref])).toString().trim();
  const sha = (await git(directory, ['rev-parse', '--verify', '--end-of-options', oid + '^{commit}'])).toString().trim();
  if (!OID.test(sha) || oid !== sha) throw new Error('源码引用必须指向完整提交');
  return sha;
}

function select(tree, repo, skip, supplements) {
  const entries = [];
  for (let offset = 0; offset < tree.length;) {
    const end = tree.indexOf(0, offset);
    const tab = tree.indexOf(9, offset);
    if (tab < offset || end <= tab) throw new Error('Git 文件清单不完整');
    const [mode, kind, oid, size] = tree.toString('ascii', offset, tab).split(/\s+/);
    const raw = tree.subarray(tab + 1, end);
    offset = end + 1;
    if (kind !== 'blob' || !['100644', '100755'].includes(mode)) { skip('not_regular'); continue; }
    if (!isUtf8(raw)) { skip('path_encoding'); continue; }
    const path = raw.toString();
    if (!allowedPath(path)) skip('protected_or_build');
    else if (!repo.directories.some(dir => path.startsWith(dir + '/')) ||
      (!supplements.has(path) && !repo.extensions.includes(posix.extname(path).toLowerCase()))) skip('outside_scope');
    else if (repo.excludePaths?.includes(path)) skip('excluded_path');
    else if (repo.excludeTests && !supplements.has(path) && TEST.test('/' + path)) skip('test');
    else if (Number(size) > MAX_BYTES) skip('oversize');
    else if (!OID.test(oid) || !/^\d+$/.test(size)) throw new Error('Git 文件元数据无效');
    else entries.push({ path, oid, size: Number(size) });
  }
  return entries;
}

export function repositoryRuleHash(repo) {
  validateRepository(repo);
  const { origin, directory, directories, extensions, excludeTests } = repo;
  // Keep the existing rule hash for repositories without exceptions.
  const reviews = repo.reviewedMatches?.length ? {
    id: repo.id,
    matches: repo.reviewedMatches.map(({ path, sha256, line, column, lineSha256 }) =>
      JSON.stringify(lineSha256 ? [path, 'line', lineSha256] : [path, sha256, line, column])).sort(),
  } : undefined;
  const supplements = repo.supplementalFiles?.length ? {
    id: repo.id,
    files: repo.supplementalFiles.map(({ path, sha256 }) => JSON.stringify([path, sha256])).sort(),
  } : undefined;
  // Bump version whenever the built-in path or content filters change.
  return hash(JSON.stringify({ version: 2, source: origin ?? directory, directories: [...directories].sort(),
    extensions: [...extensions].sort(), excludeTests, excludePaths: [...(repo.excludePaths ?? [])].sort(), reviews, supplements }));
}

export async function scanRepository(repo, { fetch = false, previous, onSuspicious } = {}) {
  const ruleHash = repositoryRuleHash(repo);
  if (typeof fetch !== 'boolean') throw new Error('拉取开关必须是布尔值');
  const { id, directory } = repo;
  const sha = await pin(repo, fetch);
  // Only sync supplies the previously published snapshot for this repository.
  if (previous?.sha === sha && previous.ruleHash === ruleHash) return { id, sha, ruleHash, unchanged: true };
  const excluded = {};
  const skip = reason => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  const tree = await git(directory, ['ls-tree', '-r', '-z', '-l', sha]);
  // A supplement only bypasses the extension and test filters. Remove a
  // required path only after all content checks on the pinned Git blob pass.
  const supplements = new Map(repo.supplementalFiles?.map(({ path, sha256 }) => [path, sha256]));
  const reviewsByPath = Map.groupBy(repo.reviewedMatches ?? [], item => item.path);
  const entries = select(tree, repo, skip, supplements);
  const files = [];
  let reviewed = 0;
  // Read at most 16 MiB of raw blobs per subprocess, without checkout filters or LFS smudging.
  for (let i = 0; i < entries.length; i += 64) {
    const batch = entries.slice(i, i + 64);
    const input = batch.map(({ oid }) => oid + '\n').join('');
    const bytes = await git(directory, ['cat-file', '--batch'], { input });
    let offset = 0;
    for (const { path, oid, size } of batch) {
      const header = bytes.indexOf(10, offset);
      if (header < offset || bytes.toString('ascii', offset, header) !== oid + ' blob ' + size ||
          bytes[header + 1 + size] !== 10) throw new Error('Git 文件内容不完整');
      const raw = bytes.subarray(header + 1, header + 1 + size);
      offset = header + size + 2;
      if (raw.includes(0)) { skip('binary'); continue; }
      if (!isUtf8(raw)) { skip('encoding'); continue; }
      const body = raw.toString();
      if (body.startsWith('version https://git-lfs.github.com/spec/v1')) { skip('lfs'); continue; }
      const digest = hash(raw);
      const reviews = reviewsByPath.get(path);
      // A changed declaration may no longer match SECRET (e.g. a short value).
      if (reviews?.[0].lineSha256 || SECRET.test(body)) {
        const count = supplements.has(path) ? 0 : reviewedCount(reviews, digest, body);
        if (!count) {
          skip('suspicious');
          onSuspicious?.({ id, sha, path });
          continue;
        }
        reviewed += count;
      }
      if (supplements.has(path)) {
        if (supplements.get(path) !== digest) rejectSupplement('SUPPLEMENT_CHANGED');
        supplements.delete(path);
      }
      files.push({ path, body, digest });
    }
    if (offset !== bytes.length) throw new Error('Git 文件批次不完整');
  }
  if (supplements.size) rejectSupplement('SUPPLEMENT_UNAVAILABLE');
  // ls-tree -r emits leaves in Git's byte order, which is code point order for UTF-8 paths.
  return { id, sha, ruleHash, files, excluded, ...(reviewed && { reviewed }) };
}
