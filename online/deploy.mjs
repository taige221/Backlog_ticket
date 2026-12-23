import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { root, emit } from './build.mjs';
import { configure, settings } from './config.mjs';

const [stage, mode, ...rest] = process.argv.slice(2);
if (rest.length || !['--apply', '--dry-run'].includes(mode)) throw new Error('Specify <staging|production> <--dry-run|--apply>');
const files = await settings(stage);
const dir = await emit();
await configure(dir, files);
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
function run(target, ...args) {
  execFileSync(process.execPath, [wrangler, ...args], {
    cwd: join(dir, target), stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
}
console.log(stage, files.worker.name, files.worker.vars.PUBLIC_ORIGIN);
run('worker', 'deploy', '--dry-run');
if (mode === '--apply') {
  run('worker', 'd1', 'migrations', 'apply', 'DB', '--remote');
  run('worker', 'deploy');
  run('pages', 'pages', 'deploy', '--branch', 'main', '--no-bundle', '--commit-message', 'Ticket online workbench');
}
