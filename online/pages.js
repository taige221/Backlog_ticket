import { checkRequest, cookie, deny, sessionCookie, stateCookie } from './http.js';

export default {
  async fetch(req, env) {
    const rejection = checkRequest(req, env.PUBLIC_ORIGIN);
    if (rejection) return rejection;
    try {
      // Never forward general cookies, Authorization or client-supplied identity headers.
      const headers = new Headers();
      const values = [stateCookie, sessionCookie].flatMap(name => {
        const value = cookie(req, name);
        return value ? [name + '=' + value] : [];
      });
      if (values.length) headers.set('Cookie', values.join('; '));
      const partition = req.headers.get('X-Ticket-Partition');
      if (partition && /^[\w-]{43}$/.test(partition)) headers.set('X-Ticket-Partition', partition);
      if (req.method === 'POST') {
        headers.set('Origin', req.headers.get('Origin'));
        if (req.headers.get('X-Ticket-Logout') === '1') headers.set('X-Ticket-Logout', '1');
        else {
          headers.set('X-Ticket-Action', 'draft');
          if (new URL(req.url).pathname.endsWith('/upload')) {
            headers.set('Content-Type', 'application/octet-stream');
            for (const name of ['X-Ticket-Preview', 'X-Ticket-Index', 'X-Ticket-Filename']) {
              const value = req.headers.get(name);
              if (!value || value.length > 3072) return deny(400);
              headers.set(name, value);
            }
          } else headers.set('Content-Type', 'application/json');
          // Older deployments ignore the editor capability and perform their usual formatting.
          if (req.headers.get('X-Ticket-Editor') === '1') headers.set('X-Ticket-Editor', '1');
          if (req.headers.get('Accept') === 'application/x-ndjson') headers.set('Accept', 'application/x-ndjson');
          const client = req.headers.get('X-Ticket-Client');
          if (client && /^\d{1,6}$/.test(client)) headers.set('X-Ticket-Client', client);
        }
      }
      return await env.ENGINE.fetch(req.url, { method: req.method, headers, redirect: 'manual', body: req.method === 'POST' ? req.body : undefined });
    } catch {
      return deny(503);
    }
  },
};
