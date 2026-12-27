import { join } from 'node:path';
import { readFile, writeFile, cp } from 'node:fs/promises';
import { root } from './build.mjs';
import { backlogSite } from './http.js';

const date = '2026-02-01';
const environments = ['staging', 'production'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function configs(stage, config, other) {
  if (!environments.includes(stage) || stage !== config.environment) throw new Error('Choose staging or production explicitly');
  const { project, origin, databaseId, backlogOrigin } = config;
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(project) || !project.endsWith('-' + stage)) throw new Error('Expected a dedicated project ending in -' + stage);
  if (!uuid.test(databaseId) || /^0+(-0+)+$/.test(databaseId)) throw new Error('Invalid database ID');
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) ||
      (origin.endsWith('.pages.dev') && origin !== 'https://' + project + '.pages.dev')) throw new Error('Invalid canonical origin');
  if (!backlogSite.test(backlogOrigin)) throw new Error('Invalid Backlog space');
  if (config.modelCatalog !== undefined && config.modelCatalog !== 'openrouter') throw new Error('Invalid model catalog');
  if (Object.keys(config).some(k => !['project', 'origin', 'databaseId', 'environment', 'backlogOrigin', 'modelCatalog'].includes(k))) {
    throw new Error('Unexpected setting. Configure credentials with Worker secrets only');
  }
  if (other && (other.environment === stage || other.project === project || other.origin === origin ||
      other.databaseId === databaseId)) throw new Error('Environments must be isolated');
  return {
    worker: {
      name: project, main: 'bundle/index.js', compatibility_date: date, compatibility_flags: ['fetch_redirect_error'],
      workers_dev: false, preview_urls: false, no_bundle: true,
      triggers: { crons: ['*/15 * * * *'] },
      vars: { PUBLIC_ORIGIN: origin, TICKET_ENV: stage, BACKLOG_ORIGIN: backlogOrigin,
        ...(config.modelCatalog && { MODEL_CATALOG: config.modelCatalog }) },
      d1_databases: [{ binding: 'DB', database_name: project, database_id: databaseId, migrations_dir: 'migrations' }],
    },
    pages: {
      name: project, compatibility_date: date, pages_build_output_dir: 'public',
      env: {
        production: { vars: { PUBLIC_ORIGIN: origin }, services: [{ binding: 'ENGINE', service: project }] },
        preview: { vars: { PUBLIC_ORIGIN: '' }, services: [] },
      },
    },
  };
}

export async function settings(stage) {
  if (!environments.includes(stage)) throw new Error('Expected staging or production');
  const read = async target => JSON.parse(await readFile(join(root, target + '.local.json'), 'utf8'));
  const other = await read(environments.find(value => value !== stage)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return configs(stage, await read(stage), other);
}

export async function configure(dir, files) {
  await cp(join(root, 'migrations'), join(dir, 'worker', 'migrations'), { recursive: true, filter: path => path.endsWith('migrations') || path.endsWith('.sql') });
  for (const target of ['pages', 'worker']) {
    await writeFile(join(dir, target, 'wrangler.json'), JSON.stringify(files[target], null, 2));
  }
}
