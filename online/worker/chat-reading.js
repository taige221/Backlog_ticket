import { open, seal, readingType, sessionLifetime } from './cookies.js';

// Store only a few read coordinates, never bodies, credentials, leases or
// search results. Re-read through the normal metered tools after a fresh pin.
export async function readingMarker(env, scope, data) {
  const { state, selected } = data;
  const reads = [];
  for (const m of state.history.toReversed()) {
    if (m.role !== 'tool') continue;
    const { repository, fileId, start, end, text } = JSON.parse(m.content);
    if (!text || !Number.isInteger(end) || end < start) continue;
    const path = state.paths[fileId - 1]?.[1];
    const build = selected.find(item => item.id === repository)?.build;
    if (!build || !path || path.length > 250 || reads.some(r => r.path === path && r.repository === repository)) continue;
    reads.push({ repository, build, path, start, end });
    if (reads.length === 3) break;
  }
  if (!reads.length) return;
  const claims = { actor: scope.actor, project: scope.project, reads };
  if (new TextEncoder().encode(JSON.stringify(claims)).length > 2700) return;
  return seal(env, readingType, claims, Math.floor(Date.now() / 1000) + sessionLifetime);
}

export async function reuseReading(env, scope, data) {
  const { state, selected, reading } = data;
  if (!reading || !state.chat) return;
  delete data.reading;
  const prior = await open(env, readingType, reading);
  if (!prior || prior.actor !== scope.actor || prior.project !== scope.project) return;
  const count = Math.max(0, Number(env.SOURCE_MAX_TOOLS ?? 32) - 1);
  const reads = prior.reads.filter(r => selected.some(s => s.id === r.repository && s.build === r.build)).slice(0, count);
  state.paths = reads.map(r => [r.repository, r.path]);
  state.calls = reads.map(({ repository, path, start, end }) => ({ name: 'read_file', input: { repository, path, start, end } }));
  state.callIds = reads.map((_, i) => 'previous_' + i);
}
