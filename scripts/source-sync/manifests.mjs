import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const stride = 1_000_000;
const checksum = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
// Both the scan and the persisted rows are in path order.
export const manifestHash = files => checksum(files.map(({ path, digest }) => [path, digest]));

function location(dir, { project, repo, slot }) {
  return join(dir, checksum([project, repo]) + '-' + slot + '.json');
}

function identity({ project, repo, slot, bucket, build, sha, rules, manifest, file_count, part }) {
  return { version: 1, project, repo, slot, bucket, build, sha, rules, manifest, file_count, part };
}

// The database decides which physical slot and build may be reused. A stale
// or incomplete local copy is a cache miss, including after an interrupted sync.
export async function loadManifest(dir, slot) {
  if (!dir || slot.phase === 'building' || slot.files_dirty || slot.needs_reset) return null;
  let data;
  try {
    data = JSON.parse(await readFile(location(dir, slot), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  const header = identity(slot);
  if (!data || Object.keys(header).some(key => data[key] !== header[key])) return null;
  const { files } = data;
  if (!Array.isArray(files) || files.length !== slot.file_count || checksum(files) !== data.checksum) return null;
  const start = slot.bucket * stride;
  const ids = new Set();
  let last = '';
  for (const row of files) {
    if (!Number.isSafeInteger(row?.id) || row.id < start || row.id >= start + stride || ids.has(row.id) ||
        typeof row.path !== 'string' || row.path <= last || typeof row.digest !== 'string') return null;
    ids.add(row.id);
    last = row.path;
  }
  if (manifestHash(files) !== slot.manifest) return null;
  // Preserve inventory order when multiple files have identical contents.
  return new Map(files.sort((a, b) => a.id - b.id).map(row => [row.path, row]));
}

export async function saveManifest(dir, slot, files) {
  if (!dir) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = location(dir, slot);
  const temp = path + '.' + randomUUID() + '.tmp';
  const data = { ...identity(slot), checksum: checksum(files), files };
  try {
    await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
