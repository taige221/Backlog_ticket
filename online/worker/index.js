import { Forbidden, Unauthorized } from './access.js';
import { complete, configured, finish, logout, session, start } from './oauth.js';
import { callback, checkRequest, completePath, deny, draftPath, projectPath, reply } from '../http.js';
import loginHtml from '../ui/login.html';
import loginCss from '../ui/login.css';
import html from '../ui/index.html';
import editorCss from '../ui/style.css';
import shotCss from '../../src/core/screenshot-tools.css';
import reviewCss from '../../src/core/draft-review.css';
const css = [editorCss, shotCss, reviewCss].join('\n');
import js from '../ui/app.js?text';
import readers from 'document-readers';

import { partition, capabilities, handleDraft } from './workbench.js';
import { sweepInvestigations } from './investigation.js';
import { sweepSubmissions } from './submission.js';
import { withCatalog, refreshCatalog } from './model-catalog.js';
const messages = {
  '/': '请使用公司 Backlog 账号登录。',
  '/login/denied': '未完成授权或没有可访问的项目。请确认账号及项目权限。',
  '/login/error': '登录未完成，授权可能已过期。请重新登录。',
};

function login(ready, page = '/') {
  const message = ready ? messages[page] : '正在配置 Backlog 登录，请稍后再试。';
  const action = ready
    ? '<a class="login-action" href="/auth/backlog/start">使用 Backlog 登录</a>'
    : '<button class="login-action" disabled>等待管理员配置</button>';
  return reply(loginHtml.replace('{{message}}', message).replace('{{action}}', action), 200, 'text/html');
}

export default {
  async scheduled(_event, env) {
    await Promise.all([sweepInvestigations(env.DB), sweepSubmissions(env.DB), refreshCatalog(env)]);
  },
  async fetch(req, env) {
    const rejected = checkRequest(req, env.PUBLIC_ORIGIN);
    if (rejected) return rejected;
    if (!['staging', 'production'].includes(env.TICKET_ENV)) return deny();
    const { pathname } = new URL(req.url);
    const ready = configured(env);
    try {
      if (pathname === '/login.css') return reply(loginCss, 200, 'text/css');
      if (pathname === '/login/denied' || pathname === '/login/error') return login(ready, pathname);
      if (pathname === '/auth/logout') return await logout(req, env);
      if (pathname === '/auth/backlog/start') return ready ? await start(env) : deny(503);
      if (pathname === callback) return await finish(req, env);
      if (pathname === completePath) return await complete(req, env);
      const route = draftPath.exec(pathname);
      const id = route?.[1] ?? projectPath.exec(pathname)?.[1];
      const auth = ready && await session(req, env, { projectId: id, live: pathname.startsWith('/api/') });
      if (!auth) return pathname === '/' ? login(ready) : deny(401);
      const { user, member } = auth;
      if (!member) return pathname === '/' ? login(ready, '/login/denied') : deny();
      if (route) return await handleDraft(req, env, auth, member.projects[0], route[2]);
      if (Object.hasOwn(readers, pathname)) {
        if (!pathname.endsWith('.bcmap')) return reply(readers[pathname], 200, 'text/javascript');
        const { headers } = reply('');
        headers.set('Content-Type', 'application/octet-stream');
        return new Response(Uint8Array.from(atob(readers[pathname]), c => c.charCodeAt(0)), { headers });
      }
      switch (pathname) {
        case '/': return reply(html, 200, 'text/html');
        case '/app.js': return reply(js, 200, 'text/javascript');
        case '/style.css': return reply(css, 200, 'text/css');
        case '/api/session': return reply({ ...member, environment: env.TICKET_ENV, partition: await partition(env, user),
          capabilities: capabilities(await withCatalog(env, true)) });
        case '/api/projects': return reply({ projects: member.projects });
        default: return id ? reply({ project: member.projects[0], capabilities: capabilities(await withCatalog(env)) }) : deny(404);
      }
    } catch (error) {
      if (error instanceof Unauthorized) {
        try {
          return await logout(req, env, deny(401));
        } catch {
          return deny(503);
        }
      }
      if (error instanceof Forbidden) return deny();
      return deny([400, 403, 413, 429, 502, 504].includes(error.status) ? error.status : 503);
    }
  },
};
