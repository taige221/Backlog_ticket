import { cMapRoute, readerAssets } from '../src/core/reader-assets.js';

export const projectPath = /^\/api\/projects\/([a-zA-Z0-9_-]{1,64})$/;
export const draftPath = /^\/api\/projects\/([\w-]{1,64})\/(fields|reference|queue|cancel|generate|analyze|investigate|preview|upload|create|status|reconcile)$/;
export const callback = '/auth/backlog/callback';
export const completePath = '/auth/backlog/complete';
export const stateCookie = '__Host-ticket-state';
export const sessionCookie = '__Host-ticket-session';
export const backlogSite = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.backlog\.(?:com|jp)$/;
const pages = new Set(['/', '/login/denied', '/login/error']);
const paths = new Set([...pages, ...Object.keys(readerAssets), '/app.js', '/style.css', '/login.css', '/api/session', '/api/projects',
  '/auth/backlog/start', callback, completePath, '/auth/logout']);

export function reply(body, status = 200, type = 'application/json') {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': type + '; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    },
  });
}

export const deny = (status = 403) => reply({ error: 'access_denied' }, status);

export function cookie(req, name) {
  const prefix = name + '=';
  const found = (req.headers.get('Cookie') || '').split(';').map(s => s.trim()).filter(s => s.startsWith(prefix));
  const value = found.length === 1 && found[0].slice(prefix.length);
  return value && /^[a-zA-Z0-9._-]{1,3960}$/.test(value) ? value : '';
}

// Only top-level entry pages and the fixed authorization redirects accept cross-site navigation.
export function checkRequest(req, origin) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password ||
      (req.headers.has('Origin') && req.headers.get('Origin') !== origin) ||
      (req.headers.get('Sec-Fetch-Site') === 'cross-site' && path !== callback && path !== completePath && !pages.has(path))) return deny();
  const operation = draftPath.exec(path)?.[2];
  if (operation && operation !== 'fields') {
    if (req.method !== 'POST') return deny(405);
    const content = operation === 'upload' ? /^application\/octet-stream$/i : /^application\/json(?:;\s*charset=utf-8)?$/i;
    if (req.headers.get('Origin') !== origin || req.headers.get('X-Ticket-Action') !== 'draft' ||
        !content.test(req.headers.get('Content-Type') || '') ||
        req.headers.has('Content-Encoding')) return deny();
  } else if (path === '/auth/logout') {
    if (req.method !== 'POST') return deny(405);
    if (req.headers.get('Origin') !== origin || req.headers.get('X-Ticket-Logout') !== '1') return deny();
  } else if (req.method !== 'GET') return deny(405);
  if ((url.search && path !== callback) || (!operation && !paths.has(path) && !cMapRoute.test(path) && !projectPath.test(path))) return deny(404);
}
