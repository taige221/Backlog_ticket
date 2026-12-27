// Load a user agent for the staging target only. The plist never contains a credential.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDir, fingerprint, checkOrRun } from './daily.mjs';
import { isD1Target } from './d1.mjs';

const mode = process.argv[2];
const profile = mode === 'authorize' ? 'isolated' : mode;
if (process.platform !== 'darwin' || process.argv.length !== 3 || !['isolated', 'default', 'retry'].includes(profile)) {
  throw new Error('macOS 用法：node scripts/source-sync/install-daily.mjs authorize|isolated|default|retry');
}

const root = resolve(import.meta.dirname, '../..');
const source = readFileSync(join(root, '.ticket/source.staging.local.json'));
const config = JSON.parse(source);
const stage = JSON.parse(readFileSync(join(root, 'online/staging.local.json')));
if (stage.environment !== 'staging' || !isD1Target(config.d1) || config.d1.databaseId !== stage.databaseId ||
    !config.repositories.some(r => r.daily === true)) throw new Error('请核对测试站 D1 和每日仓库配置');
const label = 'local.backlog-ticket.staging-sync';
const domain = 'gui/' + process.getuid();
const agents = join(homedir(), 'Library/LaunchAgents');
const file = join(agents, label + '.plist');
const target = domain + '/' + label;
const system = (command, args, input) => spawnSync(command, args, { input, encoding: 'utf8', timeout: 30_000 });
const launch = (...args) => system('/bin/launchctl', args).status === 0;
const runner = join(import.meta.dirname, 'daily.mjs');
const old = existsSync(file) ? readFileSync(file) : null;
const loaded = launch('print', target);
if (loaded && !old) throw new Error('存在同名未知任务，请检查');
let installed;
if (old) {
  const previous = system('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file]);
  installed = previous.status === 0 && JSON.parse(previous.stdout).ProgramArguments;
  if (installed?.[1] !== runner || installed[2] !== '--tick' || !['isolated', 'default'].includes(installed[4])) {
    throw new Error('同名配置属于其他程序，请检查');
  }
}
if (mode === 'retry') {
  if (!installed || installed[3] !== fingerprint(source)) throw new Error('请先核对并安装当前配置');
  if (loaded && /\bstate = running/.test(system('/bin/launchctl', ['print', target]).stdout)) {
    throw new Error('后台任务正在运行，请等待完成后再复查');
  }
  const p = spawnSync(process.execPath, [runner, '--retry', installed[3], installed[4]], { stdio: 'inherit' });
  console.log(p.status === 0 ? '到期检查已完成。' : '同步失败，请查看本机同步记录。');
  process.exit(p.status ?? 1);
}
const spec = {
  Label: label,
  ProgramArguments: [process.execPath, runner, '--tick', fingerprint(source), profile],
  StartCalendarInterval: { Hour: 9, Minute: 0 },
  StartInterval: 1800,
  RunAtLoad: true,
  ProcessType: 'Background',
  Umask: 0o077,
};
const plist = system('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], JSON.stringify(spec));
if (plist.status !== 0) throw new Error('生成启动配置失败');
mkdirSync(dataDir, { mode: 0o700, recursive: true });
chmodSync(dataDir, 0o700);
if (mode === 'authorize') {
  const auth = join(dataDir, 'auth');
  mkdirSync(auth, { recursive: true, mode: 0o700 });
  const env = { HOME: auth, XDG_CONFIG_HOME: auth, WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' };
  const login = spawnSync(process.execPath, [join(root, 'online/node_modules/wrangler/bin/wrangler.js'),
    'login', '--scopes', 'd1:write'], { cwd: dataDir, env, stdio: 'inherit' });
  if (login.status !== 0) throw new Error('独立授权未完成，未切换定时任务');
}
const check = checkOrRun(fingerprint(source), profile, true);
if (!check.ok) throw new Error('身份或已发布仓库核对失败，未切换定时任务。' + check.errors[0].code);
mkdirSync(agents, { mode: 0o700, recursive: true });
if (loaded && old?.equals(Buffer.from(plist.stdout))) {
  console.log('已安装，无变更。');
} else {
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, plist.stdout, { mode: 0o600, flag: 'wx' });
  if (loaded && !launch('bootout', target)) throw new Error('停止旧任务失败');
  renameSync(tmp, file);
  if (!launch('bootstrap', domain, file) || !launch('print', target)) {
    if (old) {
      writeFileSync(file, old, { mode: 0o600 });
      if (loaded) launch('bootstrap', domain, file);
    }
    throw new Error('未能加载并确认测试站定时任务');
  }
  console.log('已加载 ' + label);
}
