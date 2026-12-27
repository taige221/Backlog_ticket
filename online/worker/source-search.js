// Internal tools only. The caller reauthorizes and pins the buckets before each call.
const stride = 1_000_000;
const cjkPair = /^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2}$/u;
const invalid = () => { throw new Error('无效的检索范围或参数'); };

function repositories(scope, repository) {
  if (!Array.isArray(scope) || !scope.length ||
      scope.some(r => !r || typeof r.id !== 'string' || !r.id || !Number.isSafeInteger(r.bucket) ||
        r.bucket < 1 || !Number.isSafeInteger((r.bucket + 1) * stride)) ||
      new Set(scope.map(r => r.id)).size !== scope.length ||
      new Set(scope.map(r => r.bucket)).size !== scope.length) invalid();
  const selected = scope.filter(r => repository === undefined || r.id === repository);
  if (!selected.length || selected.length > 12) invalid();
  return selected;
}

async function read(db, scope, { path, start = 1, end = start + 399 }) {
  if (scope.length !== 1 || typeof path !== 'string' || !path.isWellFormed() || /[\\\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(x => !x || x === '.' || x === '..') ||
      !Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) invalid();
  const [{ id: repository, bucket }] = scope;
  // A first page cannot consume more than 24,000 code points, including
  // separators. Count LF in SQLite instead of allocating a full JS line array.
  const row = await db.prepare(`SELECT CASE WHEN ?=1 THEN substr(body,1,24001) ELSE body END AS body,
      length(CAST(body AS BLOB))-length(CAST(replace(body,char(10),'') AS BLOB))+1 AS totalLines
      FROM source_files WHERE bucket=? AND path=? AND id>=? AND id<?`)
    .bind(start, bucket, path, bucket * stride, (bucket + 1) * stride).first();
  if (!row) throw new Error('文件不在允许的代码索引中');
  const { body, totalLines } = row;
  if (start > totalLines) throw new Error('起始行超过文件长度');
  let text = '', last = start - 1, pos = 0;
  for (let n = 1; n < start; n++) pos = body.indexOf('\n', pos) + 1;
  while (last < Math.min(end, start + 399, totalLines)) {
    const lf = body.indexOf('\n', pos);
    const stop = lf < 0 ? body.length : lf - Number(body[lf - 1] === '\r');
    const line = `${last + 1}: ${body.slice(pos, stop)}\n`;
    if (text.length + line.length > 24000) break;
    text += line;
    last++;
    pos = lf + 1;
  }
  if (!text) throw new Error('该行超过 24000 字符，请用 search_code 定位标识符');
  return { repository, path, start, end: last, totalLines,
    nextStart: last < totalLines ? last + 1 : 'EOF', text };
}

// detail=none has no phrase positions. Cap the number of terms in long literals,
// then verify the full text. Escape quotes even though MATCH is parameterized.
function indexQuery(list, query) {
  const chars = Array.from(query);
  if (chars.length < 3) return !list && cjkPair.test(query) ? ['source_short', query] : [];
  const pieces = new Set();
  for (let i = 0; i + 2 < chars.length && pieces.size < 32; i++) pieces.add(chars.slice(i, i + 3).join(''));
  return [list ? 'source_path' : 'source_body',
    [...pieces].map(piece => '"' + piece.replaceAll('"', '""') + '"').join(' AND ')];
}

function candidates(db, page, list, query, [table, expression]) {
  const { bucket, from, limit } = page;
  const low = bucket * stride + from, high = (bucket + 1) * stride;
  // Bound even unindexed one-character scans. A lookahead row distinguishes an
  // exhausted range from a window with no literal matches and more work to do.
  const source = table
    ? `SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ? AND rowid>=? AND rowid<? ORDER BY rowid LIMIT ?`
    : 'SELECT id FROM source_files WHERE bucket=? AND id>=? AND id<? ORDER BY id LIMIT ?';
  const size = list ? '1' : 'length(CAST(f.body AS BLOB))';
  const column = list ? 'f.path_fold' : 'f.body';
  // One cheap density sample guides the first load only. Repeated hits on a
  // single line or an atypical first file are corrected by the refill below.
  const sample = list ? '' : `, CASE WHEN f.id=(SELECT id FROM hits LIMIT 1)
    THEN length(substr(f.body,1,1024))-length(replace(substr(f.body,1,1024),?,''))
      >=5*length(?) END AS dense`;
  // Keep the bounded candidate set on the outside. Otherwise SQLite may scan
  // the entire (bucket, path) index even when FTS returns just one rowid.
  return db.prepare(`WITH hits AS MATERIALIZED (${source})
    SELECT f.id, f.path, CASE WHEN instr(${column},?)>0 THEN ${size} END AS bytes ${sample}
    FROM hits CROSS JOIN source_files f NOT INDEXED ON f.id=hits.id WHERE f.bucket=? ORDER BY f.id`)
    .bind(table ? expression : bucket, low, high, limit + 1, query, ...(list ? [] : [query,query]), bucket);
}

// Cursor positions are offsets within an already authorized range. They never
// supply a bucket, file name, or SQL. Bind them to the tool, text and snapshot set.
async function cursorKey(name, query, scope) {
  const bytes = new TextEncoder().encode(JSON.stringify([name, query, scope.map(r => [r.id, r.bucket, r.build])]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function positions(value, key, count, limit) {
  if (value === undefined) return Array.from({ length: count }, () => [0, []]);
  if (typeof value !== 'string' || value.length > 16384) invalid();
  let parsed;
  try { parsed = JSON.parse(atob(value)); } catch { invalid(); }
  if (!Array.isArray(parsed) || parsed[0] !== key || !Array.isArray(parsed[1]) ||
      parsed[1].length !== count || parsed[1].some(entry => entry !== null &&
        (!Array.isArray(entry) || entry.length !== 2 || !Number.isInteger(entry[0]) ||
         entry[0] < 0 || entry[0] >= stride || !Array.isArray(entry[1]) || entry[1].length > limit ||
         entry[1].some(n => !Number.isInteger(n) || n < -1 || n > 262145)))) invalid();
  return parsed[1];
}

function excerpt(body, pos, start, newline) {
  const first = Math.max(start, pos - 300);
  return body.slice(first, Math.min(first + 800, newline < 0 ? body.length : newline)).replace(/\r$/, '');
}

// A window has a fixed order while leased. -1 marks a completed file, otherwise
// remember the last returned line. Stop after five per file, not five per repo.
function* matches(page, list, query) {
  const { id: repository, rows, progress } = page;
  for (let i = 0; i < rows.length; i++) {
    const { path, bytes, body, hits } = rows[i];
    if (!bytes || progress[i] === -1) continue;
    if (list) {
      yield { repository, path };
      progress[i] = -1;
      continue;
    }
    if (hits) {
      for (const { line, body } of hits) {
        if (body === null) break; // Sixth line is a lookahead only.
        const pos = body.indexOf(query);
        const text = excerpt(body, pos, body.lastIndexOf('\n', pos) + 1, body.indexOf('\n', pos));
        yield { repository, path, line, text };
        progress[i] = line;
      }
      if (hits.length <= 5) progress[i] = -1;
      continue;
    }
    if (body === undefined) {
      if (rows[i].id <= page.lastId) yield null;
      break;
    }
    let start = 0, line = 1, count = 0;
    for (;;) {
      const pos = body.indexOf(query, start);
      if (pos === -1) { progress[i] = -1; break; }
      let newline;
      while ((newline = body.indexOf('\n', start)) !== -1 && newline < pos) {
        start = newline + 1;
        line++;
      }
      if (line > progress[i]) {
        if (count === 5) break;
        yield { repository, path, line, text: excerpt(body, pos, start, newline) };
        progress[i] = line;
        count++;
      }
      if (newline < 0) { progress[i] = -1; break; }
      start = newline + 1;
      line++;
    }
  }
}

function merge(pages, list, query, limit) {
  const items = [];
  const active = pages.map(page => matches(page, list, query));
  // A pending item advances progress only after consumption. A missing body
  // means the estimate was low; retry before yielding out of order.
  const pending = active.map(it => it.next());
  while (items.length < limit && pending.some(x => !x.done)) {
    for (let i = 0; i < pending.length && items.length < limit; i++) {
      if (pending[i].done) continue;
      if (pending[i].value === null) return null;
      items.push(pending[i].value);
      pending[i] = active[i].next();
    }
  }
  return items;
}

// AI first page only. Alternate literal and LF searches, skipping repetitions
// on the same line. base and hit are 1-based SQLite character offsets. Keep
// 300 code points before and 800 after the match so JS can apply its usual
// UTF-16 bounds even on astral text. The sixth hit is only a cursor sentinel.
const largeFile = 16 * 1024;
function projectedBodies(ids) {
  return `WITH RECURSIVE scan(id,n,base,hit) AS (
    SELECT id, CASE WHEN length(CAST(body AS BLOB))>${largeFile} THEN 0 ELSE -2 END, 1, instr(body,?1)
    FROM source_files NOT INDEXED WHERE bucket=? AND id IN (${ids})
    UNION ALL
    SELECT s.id, n+1, base+hit,
      instr(substr(f.body,base+hit), CASE WHEN n%2=0 THEN char(10) ELSE ?1 END)
    FROM scan s CROSS JOIN source_files f NOT INDEXED ON f.id=s.id
    WHERE n BETWEEN 0 AND 9 AND hit>0
  ), pieces AS (
    SELECT s.id, n,
      CASE WHEN n<0 THEN f.body WHEN n<10 THEN substr(f.body,max(base,base+hit-301),1100) END AS body,
      CASE WHEN n BETWEEN 0 AND 8 THEN substr(f.body,1,base+hit-2) END AS prefix
    FROM scan s CROSS JOIN source_files f NOT INDEXED ON f.id=s.id
    WHERE n%2=0 AND hit>0
  )
  SELECT id,n,body,1+length(CAST(prefix AS BLOB))-length(CAST(replace(prefix,char(10),'') AS BLOB)) AS line
  FROM pieces ORDER BY id,n`;
}

async function loadBodies(db, pages, query, refill) {
  const loads = [];
  for (const page of pages) {
    const ids = refill ? page.ids.slice(page.loaded) : page.ids.slice(0, page.loaded);
    // Retain the original byte budget even when the entire answer fits in
    // the prefix. Matches after character 224 may still affect later pages.
    if (!ids.length) continue;
    const placeholders = ids.map(() => '?').join(',');
    loads.push({ page, statement: db.prepare(page.project ? projectedBodies(placeholders) :
      `SELECT id, CASE WHEN instr(substr(body,225),?)=0 THEN substr(body,1,1024)
        ELSE body END AS body FROM source_files NOT INDEXED
        WHERE bucket=? AND id IN (${placeholders})`
    ).bind(query, page.bucket, ...ids) });
  }
  if (!loads.length) return;
  const results = await db.batch(loads.map(l => l.statement));
  for (const [i, { page }] of loads.entries()) {
    const rows = new Map(page.rows.map(row => [row.id, row]));
    for (const hit of results[i].results) {
      const row = rows.get(hit.id);
      if (hit.n >= 0) (row.hits ??= []).push(hit);
      else row.body = hit.body;
    }
  }
}

export async function searchSource(db, scope, name, args, { ai = false } = {}) {
  const list = name === 'list_files', reading = name === 'read_file';
  const keys = reading ? ['repository', 'path', 'start', 'end'] : ['repository', 'query', 'cursor'];
  if ((!list && !reading && name !== 'search_code') || !args || typeof args !== 'object' ||
      Array.isArray(args) || Object.keys(args).some(k => !keys.includes(k))) invalid();
  const selected = repositories(scope, args.repository);
  if (reading) return read(db, selected, args);
  const raw = list && args.query === undefined ? '' : args.query;
  if (typeof raw !== 'string' || (!list && !raw) || raw.length > (list ? 1024 : 200) || !raw.isWellFormed() ||
      /[\0\r\n]/.test(raw)) invalid();
  const query = list ? raw.replaceAll('\\', '/').toLowerCase() : raw;
  const index = indexQuery(list, query);
  if (!list && !index.length && selected.length !== 1) throw new Error('短词检索请指定单个仓库');
  const limit = list ? 300 : 60;
  const key = args.cursor === undefined ? undefined : await cursorKey(name, query, selected);
  const states = positions(args.cursor, key, selected.length, limit);
  const pages = selected.flatMap((repo, i) => states[i] === null ? [] :
    [{ ...repo, i, limit, from: states[i][0], previous: states[i][1] }]);
  if (!pages.length) invalid();
  const windows = await db.batch(pages.map(page => candidates(db, page, list, query, index)));
  for (const [i, page] of pages.entries()) {
    const rows = windows[i].results;
    page.next = rows[limit]?.id;
    page.rows = rows.slice(0, limit);
    page.progress = page.rows.map((row, j) => row.bytes ? page.previous[j] ?? 0 : -1);
    if (list) continue;
    // Fetch only verified files. Bound the D1 response even for 256 KiB files.
    let remaining = Math.max(262144, Math.floor(1048576 / pages.length));
    const ids = [];
    for (const [j, row] of page.rows.entries()) {
      if (page.progress[j] === -1) continue;
      if (row.bytes > 262144) throw new Error('索引中的文件超过 256 KiB，请检查同步配置');
      if (row.bytes > remaining) break;
      remaining -= row.bytes;
      if (ai && args.cursor === undefined && row.bytes > largeFile) page.project = true;
      ids.push(row.id);
    }
    page.ids = ids;
    page.lastId = ids.at(-1);
  }
  if (!list) {
    // Split the first load fairly, passing unused shares to larger repositories.
    let left = limit;
    const sorted = pages.slice().sort((a, b) => a.ids.length - b.ids.length);
    for (const [i, page] of sorted.entries()) {
      const share = Math.min(page.ids.length, Math.ceil(left / (pages.length - i)));
      left -= share;
      page.loaded = page.rows[0]?.dense ? Math.ceil(share / 5) : share;
    }
    await loadBodies(db, pages, query, false);
  }
  let items = merge(pages, list, query, limit);
  if (!items) {
    for (const page of pages) page.progress = page.rows.map((row, j) => row.bytes ? page.previous[j] ?? 0 : -1);
    await loadBodies(db, pages, query, true);
    items = merge(pages, list, query, limit);
    if (!items) throw new Error('检索快照不完整');
  }
  const truncatedRepositories = [];
  for (const { i, id, bucket, rows, progress, next } of pages) {
    const first = progress.findIndex(n => n !== -1);
    // Advance past completed files. Unvisited trailing files default to line 0.
    states[i] = first < 0 ? (next === undefined ? null : [next - bucket * stride, []])
      : [rows[first].id - bucket * stride, progress.slice(first, progress.findLastIndex(n => n !== 0) + 1)];
    if (states[i]) truncatedRepositories.push(id);
  }
  const truncated = !!truncatedRepositories.length;
  return { items, truncated, truncatedRepositories, ...(truncated && {
    cursor: btoa(JSON.stringify([key ?? await cursorKey(name, query, selected), states])), message: '结果已截断，请缩小范围或继续翻页',
  }) };
}
