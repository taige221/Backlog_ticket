// The local store owns its migrations. Remote sync only uses the state lock.
import { createRequire } from 'node:module';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { isAbsolute } from 'node:path';

const requireOnline = createRequire(new URL('../../online/package.json', import.meta.url));

export async function migrateSource(db) {
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE name='source_projects'
    OR (type='trigger' AND tbl_name='source_files' AND name IN
      ('source_file_insert_dirty','source_file_update_dirty','source_file_delete_dirty'))
    UNION ALL SELECT name FROM pragma_table_info('source_slots') WHERE name='files_dirty'`).all();
  const exists = results.some(row => row.name === 'source_projects');
  const markers = results.length - Number(exists);
  if (exists && markers === 4) return;
  // A partially removed migration means file writes may have gone untracked.
  if (markers) throw Object.assign(new Error('Incomplete source change tracking'), { code: 'STORE' });
  const files = exists ? ['0011_source_dirty'] : ['0009_source', '0011_source_dirty'];
  for (const file of files) {
    const migration = await readFile(new URL('../../online/migrations/' + file + '.sql', import.meta.url), 'utf8');
    await db.batch(migration.split('-- statement-breakpoint').map(sql => db.prepare(sql.trim())));
  }
}

export async function withStateLock(stateDir, run) {
  if (!isAbsolute(stateDir)) throw Object.assign(new Error('Invalid state directory'), { code: 'SOURCE_INVALID' });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const root = await realpath(stateDir);
  // A kernel-held lock is released even on SIGKILL. Linux supports abstract
  // sockets. On macOS use an exclusive local port (a collision fails closed).
  const key = createHash('sha256').update(root).digest();
  const lock = createServer(socket => socket.destroy());
  const endpoint = process.platform === 'win32' ? { path: '\\\\.\\pipe\\ticket-source-' + key.toString('hex') }
    : process.platform === 'linux' ? { path: '\0ticket-source-' + key.toString('hex') }
    : { host: '127.0.0.1', port: 10000 + key.readUInt32BE() % 38000 };
  await new Promise((resolve, reject) => {
    lock.once('error', () => reject(Object.assign(new Error('Source store locked'), { code: 'SOURCE_BUSY' })));
    lock.listen({ ...endpoint, exclusive: true }, resolve);
  });
  try {
    return await run(root);
  } finally {
    await new Promise(resolve => lock.close(resolve));
  }
}

export async function withLocalStore(stateDir, run) {
  return withStateLock(stateDir, async root => {
    const { Miniflare, convertV4MiniflareOptions } = requireOnline('miniflare');
    const runtime = new Miniflare({
      ...convertV4MiniflareOptions({
        host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-02-01',
        script: 'export default {fetch(){return new Response(null,{status:404})}}',
        d1Databases: { DB: 'local-ticket-source' }, d1Persist: root,
      }),
      resourcePersistencePath: root, telemetry: { enabled: false },
    });
    try {
      const db = await runtime.getD1Database('DB');
      await migrateSource(db);
      return await run(db);
    } finally {
      await runtime.dispose();
    }
  });
}
