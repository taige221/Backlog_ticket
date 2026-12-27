// Maintenance-only Cloudflare REST adapter. No endpoint, SQL or credentials
// are accepted from the browser. Each D1 batch stays a single HTTP request.
import { setTimeout as delay } from 'node:timers/promises';

export function isD1Target(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 &&
    typeof value.accountId === 'string' && /^[0-9a-f]{32}$/.test(value.accountId) &&
    typeof value.databaseId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.databaseId) &&
    !/^0+$/.test(value.accountId) && !/^[0-]+$/.test(value.databaseId);
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// D1 errors sometimes contain SQL, parameters or source fragments. Retain
// just the two classifications understood by the existing sync state machine.
function rejected(body) {
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const items = Array.isArray(body?.result) ? body.result : [];
  for (const message of [...errors.map(e => e?.message), ...items.map(r => r?.error)]) {
    if (typeof message !== 'string') continue;
    if (/CHECK constraint failed: ok|UNIQUE constraint failed: source_slots/.test(message)) fail('SOURCE_CONFLICT');
    if (/SQLITE_CORRUPT/.test(message)) fail('SOURCE_INDEX');
  }
  fail('D1_QUERY');
}

function retryDelay(response, attempt) {
  const value = response?.headers.get('retry-after');
  if (!value) return 500 * 2 ** attempt;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 1000;
}

export function cloudflareD1(target, token, { request = globalThis.fetch, sleep = delay } = {}) {
  if (!isD1Target(target)) fail('CONFIG');
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) fail('D1_AUTH');
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + target.accountId +
    '/d1/database/' + target.databaseId + '/query';
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  const usage = { requests: 0, statements: 0, rowsRead: 0, rowsWritten: 0, incomplete: false };
  const prepared = new WeakMap();

  async function send(statements, batch) {
    const read = statements.every(s => /^\s*SELECT\b/i.test(s.sql));
    const body = JSON.stringify(batch ? { batch: statements } : statements[0]);
    for (let attempt = 0; ; attempt++) {
      let res, data;
      usage.requests++;
      try {
        res = await request(url, { method: 'POST', redirect: 'error', headers, body, signal: AbortSignal.timeout(45_000) });
        data = await res.json();
      } catch {
        // A timeout can occur after the server has committed a write.
      }
      if (!res?.ok || !data?.success || data.errors?.length) usage.incomplete = true;
      if (res?.status === 401 || res?.status === 403) fail('D1_AUTH');
      if (res?.status === 404) fail('D1_TARGET');
      const limited = res?.status === 429;
      if (limited || !res || res.status >= 500 || res.status === 408 || !data) {
        const wait = retryDelay(res, attempt);
        if (attempt < 2 && (read || limited) && wait <= 30_000) {
          await sleep(wait);
          continue;
        }
        fail(limited ? 'D1_LIMIT' : read ? 'D1_UNAVAILABLE' : 'D1_UNCERTAIN');
      }
      if (!res.ok || data.success === false || data.errors?.length) rejected(data);
      const rows = data.result;
      if (data.success !== true || !Array.isArray(rows) || rows.length !== statements.length ||
          rows.some(r => r?.success !== true || r.error || !Array.isArray(r.results))) {
        usage.incomplete = true;
        if (Array.isArray(rows) && rows.some(r => r?.success === false || r?.error)) rejected(data);
        fail(read ? 'D1_QUERY' : 'D1_UNCERTAIN');
      }
      usage.statements += rows.length;
      for (const { meta } of rows) {
        for (const [key, field] of [['rowsRead', 'rows_read'], ['rowsWritten', 'rows_written']]) {
          if (Number.isSafeInteger(meta?.[field])) usage[key] += meta[field];
          else usage.incomplete = true;
        }
      }
      return rows;
    }
  }

  function prepare(sql, params = []) {
    const statement = { sql, params };
    const all = async () => (await send([statement], false))[0];
    const handle = {
      bind: (...values) => prepare(sql, values), all, run: all,
      first: async () => (await all()).results[0] ?? null,
    };
    prepared.set(handle, statement);
    return handle;
  }
  return {
    prepare, usage,
    batch: handles => send(handles.map(handle => prepared.get(handle) ?? fail('D1_QUERY')), true),
  };
}

// A deployment owns the schema. Never create tables or run migrations on
// a remote database as a side effect of checking status or syncing files.
export async function checkRemoteSchema(db) {
  const required = ['source_projects', 'source_slots', 'source_releases', 'source_assert', 'source_leases',
    'source_files', 'source_body', 'source_path', 'source_short', 'source_one_active',
    'source_insert', 'source_delete', 'source_move', 'source_edit',
    'source_file_insert_dirty', 'source_file_update_dirty', 'source_file_delete_dirty'];
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))
    UNION ALL SELECT name FROM pragma_table_info('source_slots') WHERE name='files_dirty'`)
    .bind(JSON.stringify(required)).all();
  const found = new Set(results.map(r => r.name));
  if (!found.has('files_dirty') || required.some(name => !found.has(name))) fail('D1_SCHEMA');
}
