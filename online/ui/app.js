import { draftStore, preferences } from './store.js';
import { client, request } from './api.js';
import { preview } from './preview.js';
import { mountEditor } from './editor.js';

const el = id => document.getElementById(id);
const list = el('project-list');
const picker = el('project-picker');
const workspace = el('workspace');
const refresh = el('refresh');
const logout = el('logout');
const navToggle = el('nav-toggle');
const draftMenu = el('draft-menu-button').parentElement;
const sessionEvents = new BroadcastChannel('ticket-session');
let active, panel, account;
let signingOut = false, suspended = false;

function setNavigation(open) {
  document.body.classList.toggle('nav-collapsed', !open);
  navToggle.setAttribute('aria-expanded', String(open));
  navToggle.title = open ? '收起侧栏' : '展开侧栏';
  navToggle.setAttribute('aria-label', navToggle.title);
}
navToggle.addEventListener('click', () => setNavigation(navToggle.getAttribute('aria-expanded') !== 'true'));
document.addEventListener('click', event => {
  if (!draftMenu.contains(event.target) || event.target.closest('button')) draftMenu.open = false;
});
draftMenu.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !draftMenu.open) return;
  draftMenu.open = false;
  el('draft-menu-button').focus();
});
draftMenu.addEventListener('focusout', event => {
  if (event.relatedTarget && !draftMenu.contains(event.relatedTarget)) draftMenu.open = false;
});

function show(title, message = '', key = '') {
  el('project-name').textContent = title;
  el('message').textContent = message;
  el('key').textContent = key;
  el('login').hidden = true;
}
function destroy() {
  draftMenu.open = false;
  panel?.controller.abort();
  panel = undefined;
}
function clearSession() {
  setNavigation(true);
  suspended = false;
  active?.abort();
  destroy();
  account = undefined;
  el('user').textContent = '';
  el('environment').hidden = true;
  el('environment').textContent = '';
  el('projects').hidden = true;
  el('count').textContent = '';
  list.replaceChildren();
  picker.replaceChildren();
  show('正在确认访问权限');
}
function validProject(project) {
  return typeof project?.id === 'string' && /^[\w-]+$/.test(project.id) &&
    typeof project.key === 'string' && typeof project.name === 'string';
}
function unavailable(status) {
  clearSession();
  workspace.setAttribute('aria-busy', 'false');
  document.body.classList.remove('checking-session');
  refresh.disabled = signingOut;
  if (status === 401 || status === 409) {
    show('登录已失效', '请重新登录 Backlog。');
    el('login').hidden = false;
  } else if (status === 403 || status === 404) {
    show('暂无访问权限', '请确认项目权限后刷新，或切换账号。');
    el('login').hidden = false;
  } else show('暂时无法加载工作台', '请检查网络后刷新权限，或重新加载页面以确认登录状态。');
}
async function flush() {
  try { return await panel?.editor?.flush() !== false; }
  catch { return false; }
}

async function selectProject(id, force = false) {
  const current = account;
  const selected = current?.projects.find(item => item.id === id);
  if (!selected || signingOut) return;
  if (panel && !force && panel.id === id) return;
  if (!await flush()) {
    picker.value = panel?.id || '';
    return;
  }
  if (account !== current || signingOut) return;
  destroy();
  const controller = new AbortController();
  const { signal } = controller;
  const state = { controller, id };
  panel = state;
  picker.value = id;
  for (const item of list.children) item.setAttribute('aria-current', String(item.value === id));
  workspace.setAttribute('aria-busy', 'true');
  show('正在加载项目');
  try {
    const api = client(selected, current.partition, signal, unavailable);
    const fields = await api.fields();
    if (signal.aborted) return;
    show(selected.name, '', selected.key);
    const store = draftStore(current.partition, selected);
    store.setPref('project', id);
    state.editor = await mountEditor({ project: selected, fields, capabilities: current.capabilities,
      store, api, preview, signal });
  } catch (error) {
    if (!signal.aborted) unavailable(error.status);
  } finally {
    if (!signal.aborted) workspace.setAttribute('aria-busy', 'false');
  }
}

function display(account) {
  const { name, environment, projects } = account;
  el('user').textContent = name;
  el('environment').textContent = environment === 'staging' ? '测试环境' : '正式环境';
  el('environment').hidden = false;
  list.replaceChildren();
  picker.replaceChildren();
  for (const { id, key, name } of projects) {
    const item = document.createElement('button');
    item.type = 'button';
    item.value = id;
    const title = document.createElement('span');
    title.textContent = name;
    item.title = name + ' · ' + key;
    const label = document.createElement('small');
    label.textContent = key;
    item.append(title, label);
    item.addEventListener('click', () => selectProject(id));
    list.append(item);
    picker.add(new Option(name + ' · ' + key, id));
  }
  el('count').textContent = projects.length;
  el('projects').hidden = false;
}
async function loadSession(resuming = false) {
  resuming ||= suspended;
  if (signingOut || (!resuming && !await flush())) return;
  active?.abort();
  active = new AbortController();
  const { signal } = active;
  refresh.disabled = true;
  document.body.classList.add('checking-session');
  workspace.setAttribute('aria-busy', 'true');
  try {
    const data = await request('/api/session', { signal });
    if (signal.aborted || signingOut) return;
    const { name, environment, projects, partition } = data;
    if (typeof name !== 'string' || !['staging', 'production'].includes(environment) ||
        !Array.isArray(projects) || !projects.every(validProject) || !/^[\w-]{43}$/.test(partition)) throw new Error();
    suspended = false;
    const same = account?.partition === partition;
    const id = (same && panel?.id) || preferences(partition).pref('project', '');
    const found = projects.find(p => p.id === id);
    const preserve = same && found && panel?.editor && account.capabilities.create === data.capabilities.create &&
      account.capabilities.source === data.capabilities.source && account.capabilities.ai === data.capabilities.ai &&
      account.projects.some(p => p.id === id && p.key === found.key);
    if (!preserve) destroy();
    account = data;
    if (!projects.length) return unavailable(403);
    display(data);
    if (resuming && preserve) {
      picker.value = id;
      for (const item of list.children) item.setAttribute('aria-current', String(item.value === id));
      show(found.name, '', found.key);
    } else await selectProject(found?.id || projects[0].id, true);
  } catch (error) {
    if (signal.aborted) return;
    if (panel?.editor && ![401, 403, 404, 409].includes(error.status)) {
      // Keep the sole unsaved copy hidden until the same identity is verified again.
      suspended = true;
      setNavigation(true);
      panel.editor.suspend?.();
      el('projects').hidden = true;
      el('user').textContent = '';
      show('暂时无法确认登录状态', '草稿已暂时隐藏。请在网络恢复后刷新权限。');
    } else unavailable(error.status);
  } finally {
    if (!signal.aborted && !signingOut) {
      refresh.disabled = false;
      if (!document.hidden && !suspended) document.body.classList.remove('checking-session');
      workspace.setAttribute('aria-busy', 'false');
    }
  }
}
async function signOut() {
  if (!signingOut && !await flush() && !window.confirm('草稿未能写入浏览器。退出会丢失尚未保存的修改，仍要退出吗？')) return;
  signingOut = true;
  refresh.disabled = true;
  logout.disabled = true;
  clearSession();
  show('正在退出');
  workspace.setAttribute('aria-busy', 'true');
  try {
    const response = await fetch('/auth/logout', {
      method: 'POST', headers: { 'X-Ticket-Logout': '1' }, referrerPolicy: 'same-origin',
      cache: 'no-store', redirect: 'error', mode: 'same-origin', signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 200 && response.status !== 401) throw response;
    sessionEvents.postMessage('logout');
    window.location.replace('/');
  } catch {
    show('退出未完成', '请检查网络，然后重试退出。');
    workspace.setAttribute('aria-busy', 'false');
    logout.textContent = '重试退出';
    logout.title = '重试退出';
    logout.setAttribute('aria-label', logout.title);
    logout.disabled = false;
  }
}
picker.addEventListener('change', () => selectProject(picker.value));
refresh.addEventListener('click', () => loadSession());
logout.addEventListener('click', signOut);
sessionEvents.onmessage = ({ data }) => {
  if (data === 'logout') unavailable(401);
};
window.addEventListener('pagehide', clearSession);
document.addEventListener('visibilitychange', () => {
  if (signingOut) return;
  if (document.hidden) {
    draftMenu.open = false;
    document.body.classList.add('checking-session');
    void flush();
  } else loadSession(true);
});
window.addEventListener('pageshow', event => {
  if (event.persisted && !document.hidden) loadSession();
});
loadSession();
