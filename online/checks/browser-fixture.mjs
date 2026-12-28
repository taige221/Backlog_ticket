// Local, synthetic HTTPS only. No saved login, remote Backlog, model credentials or persistent browser profile.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import assert from 'node:assert/strict';
import { fixture, origin as TARGET_URL, backlog } from './fixture.mjs';

// Cross-tab tests need to edit the same root. A fresh visit starts in
// conversation, and the direct-entry button deliberately creates a blank form.
export async function reopenDraft(page, rootId) {
  await page.locator('#chat-drafts').click();
  const id = rootId ?? await page.locator('#draft-picker').inputValue();
  assert.ok(id, 'a saved draft is required');
  await page.locator('#chat-dialog-body [data-draft="' + id + '"]').click();
  await page.locator('#editor[aria-busy="false"]').waitFor();
  assert.equal(await page.locator('#draft-picker').inputValue(), id);
}

const pem = execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    '-',
    '-out',
    '-',
    '-days',
    '1',
    '-subj',
    '/CN=fixture.invalid',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

export async function withBrowser(options, run) {
  const f = await fixture({ model: true, ...options });
  for (const u of f.provider.users.values())
    for (const project of u.projects) project.textFormattingRule = 'markdown';
  let identity = 1;
  const errors = [];
  let lostResponse;
  const dropNextResponse = (path) => { lostResponse = path; };
  const server = https.createServer({ key: pem, cert: pem }, async (req, res) => {
    try {
      const u = new URL(req.url, 'https://' + req.headers.host);
      if (u.origin === backlog && u.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (u.origin === backlog && u.pathname === '/OAuth2AccessRequest.action') {
        assert.equal(req.headers.cookie, undefined);
        assert.equal(req.headers.referer, undefined);
        const back = new URL(u.searchParams.get('redirect_uri'));
        assert.equal(back.href, TARGET_URL + '/auth/backlog/callback');
        back.search = new URLSearchParams({ state: u.searchParams.get('state'), code: 'fixture-code-' + identity });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<a href="' + back.href.replaceAll('&', '&amp;') + '">Allow test account</a>');
      }
      assert.equal(u.origin, TARGET_URL);
      const headers = {};
      for (const name of [
        'origin',
        'sec-fetch-site',
        'accept',
        'x-ticket-logout',
        'x-ticket-action',
        'x-ticket-partition',
        'x-ticket-client',
        'x-ticket-editor',
        'x-ticket-preview',
        'x-ticket-index',
        'x-ticket-filename',
        'content-type',
      ])
        if (req.headers[name]) headers[name] = req.headers[name];
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await f.request(req.url, req.headers.cookie, { method: req.method, headers, body });
      // Commit the response headers first. A reset before headers lets Chromium
      // transparently replay an HTTP/1 keep-alive request, even a POST.
      if (lostResponse === u.pathname) {
        lostResponse = undefined;
        const bytes = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });
        return res.write(bytes.subarray(0, 1), () => res.destroy());
      }
      const out = Object.fromEntries(r.headers);
      if (r.headers.has('set-cookie')) out['set-cookie'] = r.headers.getSetCookie();
      res.writeHead(r.status, out);
      if (r.headers.get('content-type')?.includes('application/x-ndjson')) {
        for await (const chunk of r.body) res.write(chunk);
        res.end();
      } else res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      errors.push(e.message);
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = '127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-proxy-server',
        '--host-resolver-rules=MAP ' +
          new URL(TARGET_URL).host +
          ' ' +
          address +
          ', MAP ' +
          new URL(backlog).host +
          ' ' +
          address +
          ', MAP * ~NOTFOUND',
      ],
    });
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1350, height: 800 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: TARGET_URL });
    const p = await ctx.newPage();
    p.setDefaultTimeout(7000);
    p.on('pageerror', (e) => errors.push(e.message));
    const L = (id) => p.locator('#' + id),
      val = (id) => L(id).inputValue();
    const ready = async () => {
      await p.waitForSelector('body.editing:not(.checking-session)');
      if (options.chat && await L('chat-panel').isVisible()) return;
      if (await L('chat-direct').isVisible()) {
        const selected = await val('draft-picker');
        if (selected) await reopenDraft(p, selected);
        else await L('chat-direct').click();
      }
      await L('editor').waitFor({ state: 'visible' });
      await p.waitForFunction(() => !document.querySelector('#editor').getAttribute('aria-busy')?.includes('true'));
    };
    const saved = async () => {
      await p.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本机');
      await ready();
    };
    const login = async (id = 1) => {
      identity = id;
      await p.locator('.login-action').click();
      await p.getByText('Allow test account').click();
      await ready();
    };
    const layout = async () =>
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    const go = async (id) => {
      await L(id).click();
      await ready();
    };
    await p.goto(TARGET_URL);
    await login();
    await run({ f, ctx, p, L, val, ready, saved, login, layout, go, dropNextResponse });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.close();
    await f.mf.dispose();
  }
}
