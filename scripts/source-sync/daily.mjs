// Local launchd entry point. Only sanitized counters and error codes reach the receipt.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dueWindow, errorOf } from './cli.mjs';

export { dueWindow };
const failure = code => ({ ok: false, errors: [{ id: null, code }] });
const counter = n => Number.isSafeInteger(n) && n >= 0;
const changes = ['added', 'modified', 'deleted', 'renamed', 'batches'];
const usage = ['requests', 'statements', 'rowsRead', 'rowsWritten'];
const pick = (row, keys) => Object.fromEntries(keys.map(key => [key, row[key]]));

export function summarizeRun(proc, ids) {
  if (proc.error || proc.signal) return failure(proc.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'PROCESS');
  try {
    if (proc.status !== 0 && !proc.stdout?.trim()) return failure(errorOf(JSON.parse(proc.stderr)).code);
    const report = JSON.parse(proc.stdout);
    const { action, remote, results, d1 } = report;
    if (action !== 'sync' || remote !== true || !ids.length || !Array.isArray(results) ||
        typeof d1?.incomplete !== 'boolean' || !usage.every(k => counter(d1[k]))) return failure('RECEIPT');
    const remaining = new Set(ids);
    const errors = [], synced = [];
    for (const entry of results) {
      const { id, result, error } = entry;
      if (!remaining.delete(id)) return failure('RECEIPT');
      if (error && !result) {
        errors.push({ id, code: errorOf(error).code });
      } else {
        const row = result?.[0];
        if (error || !Array.isArray(result) || result.length !== 1 || row?.id !== id ||
            typeof row.changed !== 'boolean' || !changes.every(k => counter(row[k]))) return failure('RECEIPT');
        synced.push({ id, changed: row.changed, ...pick(row, changes) });
      }
    }
    if (proc.status !== 0 && !errors.length) return failure('PROCESS');
    return { ok: !errors.length, errors, synced, d1: { ...pick(d1, usage), incomplete: d1.incomplete } };
  } catch { return failure('RECEIPT'); }
}

// No inherited API keys, custom Wrangler endpoints, Node hooks or Git environment.
function environment() {
  return { HOME: homedir(), PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
    // Wrangler 4 logs even the JSON output of "auth token" to disk by default.
    LANG: 'en_US.UTF-8', WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false', CI: '1' };
}

const root = join(import.meta.dirname, '../..');
const configFile = join(root, '.ticket/source.staging.local.json');
export const dataDir = join(homedir(), '.local/share/Backlog_ticket/staging-sync');
const receiptFile = join(dataDir, 'last-run.json');
const timeout = 20 * 60_000;
export const fingerprint = content => createHash('sha256').update(content).digest('hex');

function child(file, args, env, limit) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: dataDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: limit, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
  });
}

export function checkOrRun(pin, profile, checkOnly = false) {
  let ids;
  try {
    const input = readFileSync(configFile);
    if (pin !== fingerprint(input)) return failure('CONFIG_CHANGED');
    const { repositories } = JSON.parse(input);
    const selected = repositories.filter(r => r.daily === true);
    if (!selected.length || selected.some(r => !r.origin || !r.ref.startsWith('refs/remotes/origin/') ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(r.id))) return failure('CONFIG');
    ids = selected.map(r => r.id);
  } catch { return failure('CONFIG'); }

  let token;
  try {
    const env = environment();
    if (profile === 'isolated') env.HOME = env.XDG_CONFIG_HOME = join(dataDir, 'auth');
    else if (profile !== 'default') return failure('AUTH_PROFILE');
    const result = child(join(root, 'online/node_modules/wrangler/bin/wrangler.js'),
      ['auth', 'token', '--profile', 'default', '--json'], env, 60_000);
    if (result.status !== 0) return failure('AUTH_REFRESH');
    const auth = JSON.parse(result.stdout);
    if (auth.type !== 'oauth' || typeof auth.token !== 'string' || !auth.token) return failure('AUTH_PROFILE');
    token = auth.token;
  } catch { return failure('AUTH_REFRESH'); }

  const args = checkOnly
    ? ['status', '--config', configFile, '--remote', ...ids.flatMap(id => ['--repo', id])]
    : ['sync', '--config', configFile, '--due', '--fetch', '--remote'];
  const proc = child(join(import.meta.dirname, 'cli.mjs'), args,
    { ...environment(), TICKET_SOURCE_CONFIG_SHA256: pin, CLOUDFLARE_API_TOKEN: token }, timeout);
  if (checkOnly) {
    try {
      const status = JSON.parse(proc.stdout);
      if (proc.status === 0 && status.action === 'status' && status.remote === true &&
          status.d1.rowsWritten === 0 && ids.every(id => status.repositories.some(r => r.id === id && r.files > 0))) {
        return { ok: true };
      }
    } catch { /* Surface only the fixed failure code. */ }
    return failure('D1_PREFLIGHT');
  }
  return summarizeRun(proc, ids);
}

function notify(message) {
  // Pass only a sanitized message as argv. AppleScript never evaluates its content.
  const p = spawnSync('/usr/bin/osascript', ['-e', 'on run argv', '-e',
    'display notification (item 1 of argv) with title "Backlog 测试站 · 源码同步"', '-e', 'end run', message],
    { timeout: 10_000, stdio: 'ignore', env: environment() });
  return p.status === 0;
}

const hardFailures = new Set(['CONFIG', 'CONFIG_CHANGED', 'AUTH_PROFILE', 'D1_AUTH', 'D1_TARGET',
  'D1_SCHEMA', 'D1_QUERY', 'SOURCE_INDEX', 'SOURCE_VERIFY', 'SUSPICIOUS', 'EMPTY', 'SOURCE_INVALID']);
export function shouldRun(previous, now, pin) {
  if (!previous || previous.window !== dueWindow(now) || previous.pin !== pin) return true;
  if (previous.ok || previous.errors?.every(e => hardFailures.has(e.code))) return false;
  return now - previous.at >= 15 * 60_000;
}

export function attempt(previous, pin, invoke, send, now = Date.now()) {
  let result;
  try { result = invoke(); } catch { result = failure('PROCESS'); }
  const current = { window: dueWindow(now), at: now, pin, ...result };
  if (!current.ok) {
    const repeated = previous?.window === current.window && previous.alerted === true &&
      JSON.stringify(previous.errors) === JSON.stringify(current.errors);
    const message = result.errors.map(e => [e.id, e.code].filter(Boolean).join(' ')).join('、');
    current.alerted = repeated || send('同步失败，请检查本机记录。' + message.slice(0, 160));
  }
  return current;
}

function previousRun() {
  try { return JSON.parse(readFileSync(receiptFile, 'utf8')); } catch { return null; }
}

function save(receipt) {
  const temp = receiptFile + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, receiptFile);
}

function main([action, pin, profile]) {
  if (action === '--test-alert') return notify('测试告警。模拟同步失败，未执行上传。') ? 0 : 1;
  const previous = previousRun();
  if (action === '--health') {
    const state = previous?.window !== dueWindow(Date.now()) ? 'MISSING' : previous.ok ? 'OK' : 'FAILED';
    console.log(state);
    return state === 'OK' ? 0 : 1;
  }
  if (!['--tick', '--retry'].includes(action) || !/^[0-9a-f]{64}$/.test(pin)) return 2;
  const identity = fingerprint(pin + '/' + profile);
  try {
    if (action === '--tick' && !shouldRun(previous, Date.now(), identity)) {
      if (!previous.ok && !previous.alerted && notify('同步失败，请检查本机同步记录。')) {
        save({ ...previous, alerted: true });
      }
      return previous.ok ? 0 : 1;
    }
    const receipt = attempt(previous, identity, () => checkOrRun(pin, profile), notify);
    save(receipt);
    return receipt.ok ? 0 : 1;
  } catch {
    notify('无法保存同步记录，请检查本机目录和磁盘空间。');
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
