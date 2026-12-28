// The HTTPS bridge, OAuth identity, Backlog API, model and D1 are all local fixtures.
import assert from 'node:assert/strict';
import { withBrowser, reopenDraft } from './browser-fixture.mjs';
import { backlog, origin } from './fixture.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const file = (name, buffer = png) => ({ name, mimeType: 'image/png', buffer });

await withBrowser({ create: true }, async ({ f, p, ctx, L, ready, saved, login, layout, go, dropNextResponse }) => {
  const writes = [], uploads = [], creates = [];
  const api = '/api/projects/alpha/';
  const modal = L('submission-dialog'), status = L('submission-status');
  const preview = async () => {
    await L('submit-preview').click();
    await modal.waitFor();
    await L('confirm-create').waitFor();
  };
  const confirm = () => L('confirm-create').click();
  const receipt = async key => {
    await status.locator('a[href="' + backlog + '/view/' + key + '"]').waitFor();
    assert.equal(await L('submit-preview').isVisible(), false);
    assert.equal(await L('notify-user').isVisible(), false);
    assert.match(await status.textContent(), /已关联工单/);
    await modal.waitFor({ state: 'hidden' });
  };
  const draft = async title => {
    await go('new-draft');
    assert.equal(await L('notify-users').locator('button').count(), 0);
    await L('issue-type').selectOption('1');
    await L('draft-title').fill(title);
    await L('draft-body').fill('## 预期\n\n导出全部数据。');
  };
  let outcome = 201;
  p.on('request', req => {
    if (req.url() === origin + api + 'create') creates.push(req.postDataJSON());
  });
  const { overrides, modelCalls } = f.provider;
  const category = '手続き設定変更（表示）', assignee = '开发部 佐藤 真理子';
  overrides.set('categories', () => Response.json([{ id: 5, name: '导出' }, { id: 6, name: category }]));
  overrides.set('users', () => Response.json([
    { id: 1, name: '测试成员' }, { id: 2, name: '测试收件人' }, { id: 3, name: '设计同事' }, { id: 4, name: assignee },
  ]));
  overrides.set('upload', async req => {
    const image = (await req.formData()).get('file');
    uploads.push({ name: image.name, bytes: Buffer.from(await image.arrayBuffer()) });
    // The first attachment has already been acknowledged when the next upload fails.
    if (uploads.length === 2) return new Response(null, { status: 503 });
    return Response.json({ id: 730 + uploads.length, name: image.name, size: image.size });
  });
  overrides.set('create', async req => {
    writes.push(new URLSearchParams(await req.text()));
    return outcome === 201
      ? Response.json({ id: writes.length, projectId: 101, issueKey: 'A-' + (100 + writes.length) }, { status: 201 })
      : new Response(null, { status: outcome });
  });

  // Load the notification recipients from the fixture before opening a draft.
  await p.reload();
  await ready();
  await L('category').selectOption('6');
  await L('assignee').selectOption('4');
  await saved();
  await p.reload();
  await ready();
  for (const width of [1024, 1350]) {
    await p.setViewportSize({ width, height: 768 });
    await layout();
    const typeBox = await L('issue-type').boundingBox();
    const categoryBox = await L('category').boundingBox();
    assert.ok(categoryBox.y > typeBox.y);
    for (const [id, text] of [['category', category], ['assignee', assignee]]) {
      assert.equal(await L(id).getAttribute('title'), text);
      const fits = await L(id).evaluate(select => {
        const style = getComputedStyle(select);
        const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = style.font;
        return ctx.measureText(select.selectedOptions[0].text).width <= available + 2;
      });
      assert.ok(fits, id + ' should show the full selection at ' + width);
    }
  }
  await p.setViewportSize({ width: 1350, height: 800 });
  console.log('PASS long category and assignee names after reload in narrow and wide desktop panes');
  const second = Buffer.from(await p.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 3;
    canvas.height = 2;
    return canvas.toDataURL().split(',')[1];
  }), 'base64');
  await L('issue-type').selectOption('1');
  await L('request').fill('导出为空');
  await go('generate');
  await saved();
  assert.equal(modelCalls.length, 1);
  await L('category').selectOption('5');
  await L('assignee').selectOption('1');
  assert.equal(await L('category').getAttribute('title'), '导出');
  assert.equal(await L('assignee').getAttribute('title'), '测试成员');
  await L('draft-title').fill('修复导出');
  await L('draft-body').fill('## 现状\n\n' + '导出结果为空。\n\n'.repeat(20) + '显示 <img src=x onerror="alert(1)">\n\n#image(截图.png)');
  const picker = L('notify-user');
  assert.equal(await L('submission-options').evaluate(el => el.open), false);
  assert.equal(await picker.isVisible(), true);
  await picker.selectOption('2');
  await picker.selectOption('3');
  assert.equal(await picker.locator('option[value="2"]').count(), 0);
  await saved();
  await p.reload();
  await ready();
  assert.deepEqual(await L('notify-users').locator('button').allTextContents(), ['测试收件人 ×', '设计同事 ×']);
  await p.getByRole('button', { name: '移除通知对象 设计同事' }).click();
  assert.deepEqual(await L('notify-users').locator('button').allTextContents(), ['测试收件人 ×']);
  await picker.selectOption('3');
  await go('preview-view');
  for (const id of ['notify-user', 'copy-body', 'submit-preview']) {
    await L(id).scrollIntoViewIfNeeded();
    const rect = await L(id).boundingBox();
    assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= p.viewportSize().height, id + ' below a long preview');
  }
  await go('copy-body');
  await p.getByText('正文已复制。', { exact: true }).waitFor();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), await L('draft-body').inputValue());
  assert.equal(uploads.length + creates.length + writes.length, 0);
  await go('source-view');
  console.log('PASS separate notification picker, add/remove, saved recipients and body-only copy');
  await L('file-input').setInputFiles([file('截图.png'), file('private.png'), file('截图.png', second)]);
  await L('submission-options').locator('summary').click();
  const selected = L('submission-files').locator('input[type=checkbox]');
  assert.equal(await selected.count(), 3);
  await selected.first().uncheck();
  await go('submit-preview');
  assert.equal(await modal.isVisible(), false);
  assert.match(await L('feedback-text').textContent(), /截图/);
  await selected.first().check();
  await selected.nth(1).uncheck();
  await L('start-date').fill('2030-05-01');
  await L('due-date').fill('2030-05-03');
  await preview();
  assert.equal(await L('submission-summary').textContent(), '【导出】修复导出');
  assert.match(await L('submission-fields').textContent(), /通知对象测试收件人、设计同事/);
  assert.doesNotMatch(await modal.textContent(), /private\.png/);
  assert.equal(await modal.locator('img[onerror]').count(), 0);
  assert.equal(uploads.length + creates.length + writes.length, 0);
  await L('dismiss-submit').click();
  await modal.waitFor({ state: 'hidden' });
  await L('draft-title').fill('修复导出文件为空');
  await preview();
  const summary = await L('submission-summary').textContent();
  const description = await L('submission-description').textContent();
  assert.equal(summary, '【导出】修复导出文件为空');
  assert.match(description, /<img src=x onerror="alert\(1\)">/);
  assert.match(description, /!\[image\]\[截图\.png\][\s\S]*!\[image\]\[截图-2\.png\]/);
  assert.equal(uploads.length + creates.length + writes.length, 0);
  const checkPreviewScroll = async () => {
    const result = await modal.evaluate(dialog => {
      const content = dialog.querySelector('.review-content');
      const footer = dialog.querySelector('.review-footer');
      content.scrollTop = 0;
      const top = footer.getBoundingClientRect().top;
      content.scrollTop = content.scrollHeight;
      const rect = footer.getBoundingClientRect();
      return {
        bodyScrolled: content.scrollTop > 0,
        dialogFits: dialog.scrollHeight === dialog.clientHeight && dialog.scrollWidth === dialog.clientWidth,
        footerFits: footer.scrollHeight === footer.clientHeight && footer.scrollWidth === footer.clientWidth,
        fixed: rect.top === top && rect.bottom <= innerHeight,
        buttonsVisible: [...footer.querySelectorAll('button:not([hidden])')].every(button => {
          const box = button.getBoundingClientRect();
          return box.height > 0 && box.top >= rect.top && box.bottom <= rect.bottom;
        }),
      };
    });
    assert.deepEqual(result, {
      bodyScrolled: true, dialogFits: true, footerFits: true, fixed: true, buttonsVisible: true,
    }, JSON.stringify(p.viewportSize()));
  };
  for (const [width, height] of [[1470, 755], [667, 320], [375, 750], [1350, 800]]) {
    await p.setViewportSize({ width, height });
    await layout();
    await checkPreviewScroll();
  }
  await confirm();
  await L('submission-error').waitFor();
  await checkPreviewScroll();
  console.log('PASS only the submission preview body scrolls, including after an upload error');
  assert.deepEqual(uploads.map(u => u.name), ['截图.png', '截图-2.png']);
  assert.equal(creates.length + writes.length, 0);
  await L('confirm-create').dblclick();
  await receipt('A-101');
  assert.deepEqual(uploads.map(u => u.name), ['截图.png', '截图-2.png', '截图-2.png']);
  assert.deepEqual(uploads.map(u => u.bytes), [png, second, second]);
  assert.equal(creates.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(creates[0].confirm, true);
  assert.deepEqual(creates[0].input.attachments.map(item => item.name), ['截图.png', '截图-2.png']);
  assert.doesNotMatch(JSON.stringify(creates[0]), /private\.png|data:image/);
  const sent = writes[0];
  for (const [key, value] of Object.entries({
    summary, description, projectId: '101', priorityId: '3', issueTypeId: '1', assigneeId: '1',
    startDate: '2030-05-01', dueDate: '2030-05-03',
  })) assert.equal(sent.get(key), value, key);
  assert.deepEqual(sent.getAll('categoryId[]'), ['5']);
  assert.deepEqual(sent.getAll('notifiedUserId[]'), ['2', '3']);
  assert.deepEqual(sent.getAll('attachmentId[]'), ['731', '733']);
  await p.reload();
  await ready();
  await receipt('A-101');
  const versions = await L('version').locator('option').count();
  assert.ok(versions >= 2);
  await L('version').selectOption({ index: versions - 1 });
  await ready();
  await receipt('A-101');
  assert.equal(modelCalls.length, 1);
  console.log('PASS AI draft, preview, cancellation, selected originals, upload recovery, double click, receipt across revisions');

  await draft('本机存储已满');
  await preview();
  const failedRoot = (await f.db.prepare("SELECT root FROM submissions WHERE phase='preview' ORDER BY rowid DESC LIMIT 1").first()).root;
  const permanent = root => f.db.prepare('SELECT count(*) AS n FROM submission_not_created WHERE root=? AND cleanup IS NULL')
    .bind(root).first('n');
  await p.evaluate(() => {
    const original = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (value, key) {
      if (this.name === 'settings' && key?.startsWith('receipt.')) {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      return original.apply(this, arguments);
    };
  });
  for (let i = 0; i < 3; i++) {
    if (i) await preview();
    await confirm();
    await p.getByText(/存储空间不足/).first().waitFor();
    await L('dismiss-submit').click();
    assert.equal(await L('check-receipt').isVisible(), false);
  }
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE root=?').bind(failedRoot).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  assert.equal(await permanent(failedRoot), 0);
  assert.equal(await f.db.prepare('SELECT phase FROM submissions WHERE root=?').bind(failedRoot).first(), null);
  assert.equal(creates.length, 1);
  console.log('PASS repeated local receipt failures never leave permanent non-creation proofs');
  await p.reload();
  await ready();
  await p.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'settings' && key?.startsWith('receipt.') && !value.preparing) {
        IDBObjectStore.prototype.put = original;
        throw new DOMException('Full', 'QuotaExceededError');
      }
      return original.apply(this, arguments);
    };
  });
  await preview();
  await confirm();
  await p.getByText(/存储空间不足/).first().waitFor();
  await L('dismiss-submit').click();
  const preparation = () => f.db.prepare('SELECT confirmed,phase FROM submissions WHERE root=?').bind(failedRoot).first();
  assert.deepEqual(await preparation(), { confirmed: 0, phase: 'cancelled' });
  assert.equal(await L('check-receipt').isVisible(), false);
  assert.equal(creates.length, 1);
  console.log('PASS quota failure at activation cancels the matching reserved preview without sending');

  // Open the other tab before preparing. It must learn about the local
  // claim without a reload, even if the initiating tab subsequently exits.
  const takeover = await ctx.newPage();
  await takeover.goto(origin);
  await reopenDraft(takeover);
  await takeover.locator('#submit-preview').waitFor();
  await p.bringToFront();
  await preview();
  const waiting = Promise.withResolvers();
  await p.route('**/alpha/status', route => waiting.resolve(route), { times: 1 });
  await confirm();
  const delayed = await waiting.promise;
  assert.equal(delayed.request().postDataJSON().reserve, true);
  await takeover.locator('#check-receipt').click({ timeout: 7000 });
  await takeover.locator('#submit-preview').waitFor();
  assert.deepEqual(await preparation(), { confirmed: 0, phase: 'cancelled' });
  await takeover.close();
  await p.bringToFront();
  await delayed.continue();
  await L('submission-error').waitFor();
  await L('dismiss-submit').click();
  assert.equal(creates.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(await permanent(failedRoot), 0);
  assert.deepEqual(await preparation(), { confirmed: 0, phase: 'cancelled' });
  console.log('PASS interrupted preparation can be cancelled in another tab before a delayed reserve arrives');

  // Lose the reservation response, then fail the cleanup request itself.
  // A reload must retain a retryable cancellation, never retry create.
  let releases = 0;
  await p.route('**/alpha/status', route => {
    const body = route.request().postDataJSON();
    if (body.reserve) dropNextResponse(api + 'status');
    if (body.release) {
      assert.equal(body.preparationOnly, true);
      releases++;
      return route.abort('internetdisconnected');
    }
    return route.continue();
  });
  await preview();
  await confirm();
  await L('submission-error').waitFor();
  await L('dismiss-submit').click();
  assert.equal(releases, 1);
  // An older sender only checked preparing, token and pending before
  // activating a delayed send. Cancellation must no longer satisfy that test.
  assert.deepEqual(await p.evaluate(async () => {
    const { name } = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A'));
    const read = version => new Promise((resolve, reject) => {
      const open = indexedDB.open(name, version);
      open.onerror = () => resolve(open.error.name);
      open.onsuccess = () => {
        const db = open.result;
        const row = db.transaction('settings').objectStore('settings').get('receipt.' + document.querySelector('#draft-picker').value);
        row.onsuccess = () => resolve(row.result);
        row.onerror = () => reject(row.error);
        db.close();
      };
    });
    const marker = await read();
    return [await read(3), !!marker.preparing, marker.cancelling, !!marker.token, !!marker.content];
  }), ['VersionError', false, true, true, false]);
  assert.equal((await preparation()).confirmed, 1);
  await p.reload();
  await ready();
  await L('check-receipt').waitFor();
  assert.equal(await L('submit-preview').isVisible(), false);
  await L('check-receipt').click();
  await ready();
  assert.equal(releases, 2);
  assert.equal(await L('submit-preview').isVisible(), false);
  await p.unroute('**/alpha/status');
  // The server may sweep the previously confirmed preview before reconnect.
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE root=?').bind(failedRoot).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  assert.equal(await permanent(failedRoot), 1);
  dropNextResponse(api + 'status');
  await L('check-receipt').click();
  await ready();
  assert.equal(await permanent(failedRoot), 0);
  assert.equal(await L('submit-preview').isVisible(), false);
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.equal(creates.length, 1);
  assert.equal(writes.length, 1);
  console.log('PASS failed cancellation survives offline reload, cleanup and a lost retry acknowledgement');

  await preview();
  const other = await ctx.newPage();
  await other.goto(origin);
  await reopenDraft(other);
  await other.locator('#editor').waitFor();
  await other.locator('#draft-title').fill('另一标签页保存了修改');
  await other.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本机');
  await other.close();
  await p.bringToFront();
  await confirm();
  await p.getByText(/其他标签页/).first().waitFor();
  assert.equal(creates.length, 1);
  await p.reload();
  await ready();
  assert.equal(await L('draft-title').inputValue(), '另一标签页保存了修改');
  console.log('PASS IndexedDB receipt write failure and competing tab changes prevent sending');

  outcome = 400;
  await preview();
  await confirm();
  await modal.waitFor({ state: 'hidden' });
  await L('submit-preview').waitFor();
  assert.equal(writes.length, 2);
  assert.equal(await L('check-receipt').isVisible(), false);
  outcome = 201;
  await L('draft-title').fill('已修改被拒绝的内容');
  await preview();
  dropNextResponse(api + 'create');
  await confirm();
  await modal.waitFor({ state: 'hidden' });
  await L('check-receipt').waitFor();
  assert.equal(await L('submit-preview').isVisible(), false);
  assert.equal(writes.length, 3);
  await L('check-receipt').click();
  await receipt('A-103');
  assert.equal(creates.length, 3);
  assert.equal(creates[1].rootId, creates[2].rootId);
  assert.notEqual(creates[1].token, creates[2].token);
  assert.equal(writes.length, 3);
  console.log('PASS known rejection can be corrected, lost Worker response recovers without resending');

  outcome = 503;
  await draft('待核对的工单');
  await preview();
  await confirm();
  await modal.waitFor({ state: 'hidden' });
  await L('check-receipt').waitFor();
  assert.equal(writes.length, 4);
  await L('logout').click();
  await p.locator('.login-action').waitFor();
  await login();
  await L('check-receipt').waitFor();
  assert.equal(await L('submit-preview').isVisible(), false);
  let reads = 0;
  const created = new Date().toISOString();
  const issue = {
    id: 104, issueKey: 'A-104', projectId: 101, summary: writes[3].get('summary'), description: writes[3].get('description'),
    created, updated: created, createdUser: { id: 1, name: '测试成员' }, attachments: [],
  };
  overrides.set('sources', url => {
    if (url.pathname === '/api/v2/issues/A-104') {
      reads++;
      return Response.json(issue);
    }
  });
  overrides.set('search', url => {
    assert.equal(url.searchParams.get('keyword'), '待核对');
    assert.equal(url.searchParams.get('createdUserId[]'), '1');
    assert.equal(url.searchParams.get('projectId[]'), '101');
    return Response.json([issue]);
  });
  await L('check-receipt').click();
  await L('reconcile-title').fill('待核对');
  await L('search-candidates').click();
  await L('submission-results').getByText(/A-104/).first().waitFor();
  await L('reconcile-key').fill('A-104');
  await L('read-candidate').click();
  await L('link-issue').waitFor();
  assert.equal(reads, 1);
  issue.summary = 'Backlog 中已修改，需重新确认';
  issue.updated = new Date(Date.parse(created) + 1000).toISOString();
  await L('link-issue').click();
  await modal.getByText(issue.summary, { exact: true }).waitFor();
  assert.equal(reads, 2);
  // Session refresh can suspend the dialog after the Worker commits the
  // association but before fetch returns it to the confirmation handler.
  await p.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0].endsWith('/reconcile')) {
        window.fetch = original;
        await new Promise(resolve => { window.resumeLink = resolve; });
      }
      return response;
    };
  });
  await L('link-issue').click();
  await p.waitForFunction(() => !!window.resumeLink);
  await p.route('**/api/session', route => route.fulfill({ status: 503, body: '{}' }), { times: 1 });
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await modal.waitFor({ state: 'hidden' });
  await p.evaluate(() => window.resumeLink());
  await status.locator('a[href="' + backlog + '/view/A-104"]').waitFor({ state: 'attached' });
  await L('refresh').click();
  await ready();
  await receipt('A-104');
  assert.equal(reads, 3);
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(creates[3].token).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  await p.reload();
  await ready();
  await receipt('A-104');
  console.log('PASS confirmed association survives session suspension and expiry of the server receipt');
  assert.equal(creates.length, 4);
  assert.equal(writes.length, 4);
  assert.equal(modelCalls.length, 1);
  console.log('PASS pending across login, title search, stale candidate recheck and association without creating');

  outcome = 201;
  await draft('纯文本工单');
  await preview();
  await confirm();
  await receipt('A-105');
  assert.equal(creates.length, 5);
  assert.equal(writes.length, 5);
  for (const key of ['assigneeId', 'categoryId[]', 'notifiedUserId[]', 'attachmentId[]']) {
    assert.equal(writes[4].has(key), false, key);
  }
  assert.equal(uploads.length, 3);
  assert.equal(modelCalls.length, 1);
  console.log('PASS new text-only draft creates once without carrying over recipients or files');

  // A successful upstream write, a lost Worker response, and no browser
  // recovery until a later preview has swept the final server receipt.
  await draft('回执过期后核对');
  await L('file-input').setInputFiles(file('过期核对.png'));
  await saved();
  const rootId = await L('draft-picker').inputValue();
  await preview();
  dropNextResponse(api + 'create');
  await confirm();
  await modal.waitFor({ state: 'hidden' });
  await L('check-receipt').waitFor();
  assert.equal(writes.length, 6);
  const token = creates[5].token;
  const before = await f.db.prepare('SELECT * FROM submissions WHERE token=?').bind(token).first();
  assert.equal(before.phase, 'created');
  assert.equal(before.issue_key, 'A-106');
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE token=?').bind(token).run();
  await draft('触发过期记录清理');
  await preview();
  await L('dismiss-submit').click();
  assert.equal(await f.db.prepare('SELECT phase FROM submissions WHERE token=?').bind(token).first(), null);
  await L('browse-drafts').click();
  await L('draft-list').locator('button[value="' + rootId + '"]').click();
  await L('check-receipt').waitFor();
  await L('draft-body').fill('本机后续改动不得改变核对依据');
  await saved();
  await p.reload();
  await ready();
  const candidateIssue = {
    id: 106, issueKey: 'A-106', projectId: 101, createdUser: { id: 1, name: '测试成员' },
    summary: writes[5].get('summary'), description: writes[5].get('description'),
    created: new Date(before.started * 1000).toISOString(), updated: new Date().toISOString(),
    attachments: [{ name: '过期核对.png', size: png.length }],
  };
  overrides.set('sources', () => Response.json(candidateIssue));
  const lookup = p.waitForRequest(r => r.url() === origin + api + 'status');
  // Skew only the page clock. Lose the final response after the Worker
  // has validated its own short-lived grant and restored the pending row.
  await p.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() - 75 * 60 * 1000;
  });
  const lookups = [];
  await p.route('**/alpha/status', route => {
    const body = route.request().postDataJSON();
    lookups.push(body);
    if (typeof body.restore === 'string') dropNextResponse(api + 'status');
    return route.continue();
  });
  await L('check-receipt').click();
  await ready();
  await p.unroute('**/alpha/status');
  assert.equal(lookups.length, 2);
  assert.equal(lookups[0].restore, true);
  assert.equal(typeof lookups[1].restore, 'string');
  assert.ok(lookups.every(body => !Object.hasOwn(body, 'checkedAt')));
  assert.doesNotMatch((await lookup).postData(), /回执过期|后续改动|过期核对|data:image/);
  assert.equal(await L('reconcile').isVisible(), false);
  assert.equal((await f.db.prepare('SELECT phase FROM submissions WHERE token=?').bind(token).first()).phase, 'pending');
  console.log('PASS recovery with a 75-minute clock skew uses a server grant and tolerates a lost reply');
  await p.reload();
  await ready();
  await L('check-receipt').click();
  await L('reconcile').waitFor();
  assert.match(await L('submission-progress').textContent(), /已过期/);
  assert.equal(await L('reconcile-title').inputValue(), candidateIssue.summary);
  const restored = await f.db.prepare('SELECT * FROM submissions WHERE token=?').bind(token).first();
  assert.equal(restored.phase, 'pending');
  assert.equal(restored.checks, before.checks);
  overrides.set('search', () => Response.json([]));
  await L('search-candidates').click();
  await L('submission-results').getByText(/人工核对/).waitFor();
  await L('dismiss-submit').click();
  await L('draft-menu-button').click();
  const decision = p.waitForEvent('dialog');
  const copy = L('duplicate').click();
  const prompt = await decision;
  assert.match(prompt.message(), /人工确认未创建/);
  await prompt.dismiss();
  await copy;
  await ready();
  assert.equal(await L('draft-picker').inputValue(), rootId);
  assert.equal(await L('submit-preview').isVisible(), false);
  assert.equal(writes.length, 6);
  await p.reload();
  await ready();
  assert.equal(await L('submit-preview').isVisible(), false);
  await L('check-receipt').click();
  await L('reconcile-key').fill('A-106');
  await L('read-candidate').click();
  await L('link-issue').waitFor();
  assert.match(await L('submission-candidate').innerText(), /均匹配/);
  await L('link-issue').click();
  await receipt('A-106');
  await p.reload();
  await ready();
  await receipt('A-106');
  assert.equal(writes.length, 6);
  assert.equal(creates.length, 6);
  assert.equal(uploads.length, 4);
  console.log('PASS expired lost receipt allows verified manual association without resubmission or re-upload');

  await draft('跨页替换提交预览');
  await preview();
  const shared = await L('draft-picker').inputValue();
  const replacement = await ctx.newPage();
  await replacement.goto(origin);
  await reopenDraft(replacement);
  await replacement.locator('#editor[aria-busy="false"]').waitFor();
  assert.equal(await replacement.locator('#draft-picker').inputValue(), shared);
  await replacement.locator('#submit-preview').click();
  await replacement.locator('#confirm-create').waitFor();
  await replacement.locator('#dismiss-submit').click();
  await p.bringToFront();
  await confirm();
  await L('submission-error').waitFor();
  assert.match(await L('submission-error').textContent(), /重新预览/);
  await L('dismiss-submit').click();
  assert.equal(await L('check-receipt').isVisible(), false);
  assert.equal(creates.length, 6);
  console.log('PASS replacement before confirmation prevents a create request and a local pending receipt');

  // Both tabs can still pass the local check concurrently. Deliver the
  // competing preview after confirmation but before create reaches D1.
  await preview();
  const competing = Promise.withResolvers(), creating = Promise.withResolvers();
  await replacement.route('**/alpha/preview', route => competing.resolve(route), { times: 1 });
  await p.route('**/alpha/create', route => creating.resolve(route), { times: 1 });
  await replacement.locator('#submit-preview').click();
  const previewRoute = await competing.promise;
  dropNextResponse(api + 'create');
  await confirm();
  const createRoute = await creating.promise;
  await previewRoute.continue();
  await replacement.locator('#confirm-create').waitFor();
  await replacement.close();
  await createRoute.continue();
  await modal.waitFor({ state: 'hidden' });
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.match(await L('feedback-text').textContent(), /已确认本次未创建/);
  assert.equal(writes.length, 6);
  assert.equal(await L('draft-picker').inputValue(), shared);
  console.log('PASS a lost response for a superseded preview releases only the stale local claim');

  outcome = 400;
  await preview();
  dropNextResponse(api + 'create');
  await confirm();
  await modal.waitFor({ state: 'hidden' });
  await L('check-receipt').waitFor();
  const rejected = creates.at(-1);
  assert.equal(rejected.rootId, shared);
  assert.equal(writes.length, 7);
  await f.db.prepare("UPDATE submissions SET cleanup=unixepoch()-1 WHERE phase='rejected' AND token=?")
    .bind(rejected.token).run();
  await draft('清理拒绝回执');
  await preview();
  await L('dismiss-submit').click();
  assert.equal(await f.db.prepare('SELECT phase FROM submissions WHERE token=?').bind(rejected.token).first(), null);
  await L('browse-drafts').click();
  await L('draft-list').locator('button[value="' + shared + '"]').click();
  await ready();
  await p.reload();
  await ready();
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.match(await L('feedback-text').textContent(), /拒绝/);
  assert.equal(writes.length, 7);
  outcome = 201;
  await L('draft-title').fill('修改后重新确认');
  await preview();
  await confirm();
  await receipt('A-108');
  assert.equal(creates.at(-1).rootId, shared);
  assert.notEqual(creates.at(-1).token, rejected.token);
  assert.equal(writes.length, 8);
  console.log('PASS an expired rejection with a lost response permits a fresh confirmed preview on the same draft');

  await draft('放弃这张工单');
  for (let i = 0; i < 4; i++) {
    await preview();
    await L('dismiss-submit').click();
  }
  const { root } = await f.db.prepare("SELECT root FROM submissions WHERE phase='preview' ORDER BY rowid DESC LIMIT 1").first();
  const count = () => f.db.prepare('SELECT COUNT(*) AS n FROM submission_not_created WHERE root=?').bind(root).first('n');
  assert.equal(await count(), 0);
  await L('draft-menu-button').click();
  p.once('dialog', d => d.accept());
  await go('remove-draft');
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE root=?').bind(root).run();
  await draft('触发过期清理');
  await preview();
  await L('dismiss-submit').click();
  assert.equal(await f.db.prepare('SELECT 1 FROM submissions WHERE root=?').bind(root).first(), null);
  assert.equal(await count(), 0);
  assert.equal(writes.length, 8);
  console.log('PASS repeated previews, deletion and expiry leave no permanent outcome for an unconfirmed draft');

  // Simulate the sender exiting after its local write but before peers get
  // the broadcast. The already open editor must recover on the first click.
  for (const edited of [false, true]) {
    const sender = await ctx.newPage();
    await sender.addInitScript(() => {
      const post = BroadcastChannel.prototype.postMessage;
      BroadcastChannel.prototype.postMessage = function (value) {
        if (!this.name.endsWith('.receipts')) post.call(this, value);
      };
    });
    await sender.goto(origin);
    await reopenDraft(sender);
    if (edited) await sender.locator('#draft-title').fill('提交前刚修改的标题');
    await sender.locator('#submit-preview').click();
    await sender.route('**/alpha/status', () => {});
    const preparing = sender.waitForRequest('**/alpha/status');
    await sender.locator('#confirm-create').click();
    assert.equal((await preparing).postDataJSON().reserve, true);
    await sender.close();
    await p.bringToFront();
    await L('submit-preview').click();
    await L('check-receipt').waitFor();
    assert.doesNotMatch(await L('feedback-text').textContent(), /另存为副本/);
    assert.equal(await modal.isVisible(), false);
    await L('check-receipt').click();
    await L('submit-preview').waitFor();
    assert.equal(writes.length, 8);
    if (edited) {
      await p.reload();
      await ready();
      assert.equal(await L('draft-title').inputValue(), '提交前刚修改的标题');
    }
  }
  console.log('PASS missing preparation broadcast exposes recovery even when the sending tab edited the draft before exiting');
});

// The old tab starts a real reservation before the new tab has ever opened
// this project. Pin only its database client to the previous schema.
await withBrowser({ create: true }, async ({ f, ctx, p, L, ready }) => {
  const partition = await p.evaluate(async () =>
    (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A')).name.split('.')[1]);
  const sender = await ctx.newPage();
  sender.setDefaultTimeout(7000);
  await sender.addInitScript(partition => {
    sessionStorage.setItem('ticket.' + partition + '.project', 'beta');
    const original = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => original(name, name.endsWith('.beta.B') ? 3 : version);
  }, partition);
  await sender.goto(origin);
  await sender.locator('#chat-direct').click();
  await sender.locator('#issue-type').selectOption('1');
  await sender.locator('#draft-title').fill('升级前确认提交');
  await sender.locator('#draft-body').fill('取消后不再发送。');
  await sender.locator('#submit-preview').click();
  const waiting = Promise.withResolvers();
  await sender.route('**/beta/status', route => waiting.resolve(route), { times: 1 });
  await sender.locator('#confirm-create').click();
  const route = await waiting.promise;
  const { token, reserve } = route.request().postDataJSON();
  assert.equal(reserve, true);
  await p.evaluate(partition => sessionStorage.setItem('ticket.' + partition + '.project', 'beta'), partition);
  await p.reload();
  await ready();
  await p.route('**/beta/status', r => r.abort('internetdisconnected'), { times: 1 });
  await L('check-receipt').click();
  await ready();
  assert.equal(await L('check-receipt').textContent(), '重试取消');
  await route.continue();
  await sender.locator('#submission-error').waitFor();
  assert.match(await sender.locator('#submission-error').textContent(), /草稿库已升级/);
  await sender.close();
  await p.reload();
  await ready();
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.equal(await f.db.prepare('SELECT phase FROM submissions WHERE token=?').bind(token).first('phase'), 'cancelled');
  assert.equal(f.provider.calls.includes('create'), false);
  console.log('PASS a v3 reservation returning after offline cancellation cannot activate a send after upgrade');
});

// Mixed v3 clients could activate a cancelled send, or save a late preview
// without its token. Recreate the persisted shapes after real fixture sends.
await withBrowser({ create: true }, async ({ f, p, L, ready, saved, go, dropNextResponse }) => {
  const name = await p.evaluate(async () => {
    const name = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A')).name.replace(/alpha.A$/, 'beta.B');
    sessionStorage.setItem('ticket.' + name.split('.')[1] + '.project', 'beta');
    sessionStorage.setItem('legacy-receipts', '1');
    return name;
  });
  await p.addInitScript(name => {
    if (!sessionStorage.getItem('legacy-receipts')) return;
    const original = indexedDB.open.bind(indexedDB);
    indexedDB.open = (db, version) => original(db, db === name ? 3 : version);
  }, name);
  await p.reload();
  await ready();
  const rows = [];
  for (const title of ['已关联', '创建回执丢失', '拒绝记录已清理', '拒绝后已重新预览', '拒绝记录仍在']) {
    const i = rows.length;
    if (i) await go('new-draft');
    await L('issue-type').selectOption('1');
    await L('draft-title').fill(title);
    await L('draft-body').fill('旧版本提交');
    await saved();
    f.provider.overrides.set('create', () => i < 2
      ? Response.json({ id: i + 1, projectId: 102, issueKey: 'B-' + (101 + i) }, { status: 201 })
      : new Response(null, { status: 400 }));
    await L('submit-preview').click();
    const sent = p.waitForRequest('**/beta/create');
    if (i && i !== 3) dropNextResponse('/api/projects/beta/create');
    await L('confirm-create').click();
    const { rootId, token } = (await sent).postDataJSON();
    await L('submission-dialog').waitFor({ state: 'hidden' });
    if (i === 3) await L('submit-preview').waitFor();
    else if (i) await L('check-receipt').waitFor();
    else await L('submission-status').locator('a').waitFor();
    const at = (await f.db.prepare('SELECT started FROM submissions WHERE token=?').bind(token).first('started')) * 1000;
    rows.push({ rootId, token, at });
    if (i === 3) {
      const replaced = p.waitForResponse('**/beta/preview');
      await L('submit-preview').click();
      rows[i].replacement = (await (await replaced).json()).token;
      await L('dismiss-submit').click();
    }
    if (i < 3) await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(token).run();
  }
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  await p.evaluate(({ name, rows }) => new Promise((resolve, reject) => {
    sessionStorage.removeItem('legacy-receipts');
    const open = indexedDB.open(name, 3);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('settings', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      for (const [i, { rootId, token, at }] of rows.entries()) {
        const row = i === 0 ? { state: 'created', key: 'B-101', token, cancelling: true }
          : i === 1 ? { state: 'pending', token, cancelling: true } : { state: 'pending', at };
        tx.objectStore('settings').put(row, 'receipt.' + rootId);
      }
      db.close();
    };
  }), { name, rows });
  await p.reload();
  await ready();
  const ack = p.waitForRequest(req => req.url().endsWith('/beta/status') && req.postDataJSON().acknowledge);
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.equal((await ack).postDataJSON().token, rows[4].token);
  await L('draft-menu-button').click();
  p.once('dialog', dialog => dialog.accept());
  await go('remove-draft');
  const select = async i => {
    await L('browse-drafts').click();
    await L('draft-list').locator('button[value="' + rows[i].rootId + '"]').click();
    await ready();
  };
  await select(2);
  await L('check-receipt').click();
  await L('reconcile').waitFor();
  assert.match(await L('submission-progress').textContent(), /人工核对/);
  await L('dismiss-submit').click();
  assert.equal(await L('submit-preview').isVisible(), false);
  console.log('PASS tokenless observer releases a matching live rejection and offers manual review after evidence expires');

  await select(3);
  await L('check-receipt').click();
  await L('reconcile').waitFor();
  assert.match(await L('submission-progress').textContent(), /人工核对/);
  f.provider.overrides.set('search', () => Response.json([]));
  await L('search-candidates').click();
  await L('submission-results').getByText(/人工核对/).waitFor();
  await L('dismiss-submit').click();
  assert.equal(await L('submit-preview').isVisible(), false);
  assert.equal(await f.db.prepare('SELECT phase FROM submissions WHERE token=?').bind(rows[3].replacement).first('phase'), 'preview');
  console.log('PASS tokenless manual search is available immediately and leaves a replacement preview intact');

  await select(0);
  await L('submission-status').locator('a[href="' + backlog + '/view/B-101"]').waitFor();
  assert.equal(await L('check-receipt').isVisible(), false);
  await select(1);
  assert.equal(await L('check-receipt').textContent(), '核对结果');
  await L('check-receipt').click();
  await L('reconcile').waitFor();
  assert.equal(await L('submit-preview').isVisible(), false);
  const now = new Date().toISOString();
  f.provider.overrides.set('sources', () => Response.json({
    id: 2, issueKey: 'B-102', projectId: 102, createdUser: { id: 1, name: '测试成员' },
    summary: '创建回执丢失', description: '旧版本提交', created: now, updated: now, attachments: [],
  }));
  await L('reconcile-key').fill('B-102');
  await L('read-candidate').click();
  await L('link-issue').click();
  await L('submission-status').locator('a[href="' + backlog + '/view/B-102"]').waitFor();
  assert.equal(f.provider.calls.filter(op => op === 'create').length, 5);
  console.log('PASS mixed cancellation markers preserve known successes and never unlock a lost successful send');
});

// Hold a real pending response until another tab has cleared a definitive
// rejection. Neither an outstanding preview nor a lookup owns that claim.
await withBrowser({ create: true }, async ({ f, p, ctx, L, ready, saved }) => {
  await L('issue-type').selectOption('1');
  await L('draft-title').fill('跨页预览');
  await L('draft-body').fill('导出全部数据。');
  await saved();
  const other = await ctx.newPage();
  other.setDefaultTimeout(7000);
  await other.goto(origin);
  await reopenDraft(other);
  await other.locator('#submit-preview').waitFor();
  await other.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0].endsWith('/preview') || args[0].endsWith('/status')) {
        const { state } = await response.clone().json();
        if (state === 'pending') await new Promise(resolve => { window.resumePending = resolve; });
      }
      return response;
    };
  });
  for (const preview of [true, false]) {
    await L('submit-preview').click();
    await L('confirm-create').waitFor();
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    f.provider.overrides.set('create', async () => {
      started.resolve();
      await reply.promise;
      return new Response(null, { status: 400 });
    });
    const held = Promise.withResolvers();
    if (preview) {
      await other.route('**/alpha/preview', route => held.resolve(route), { times: 1 });
      await other.locator('#submit-preview').click();
      await held.promise;
    }
    try {
      await L('confirm-create').click();
      await started.promise;
      if (preview) await (await held.promise).continue();
      else await other.getByRole('button', { name: '核对结果', exact: true }).click();
      await other.waitForFunction(() => !!window.resumePending);
    } finally { reply.resolve(); }
    await L('submit-preview').waitFor();
    if (preview) {
      // Inspect starts with an empty local slot. The next attempt is seen
      // on the server, then rejected and acknowledged before inspect returns.
      const inspect = Promise.withResolvers();
      await other.route('**/alpha/status', route => inspect.resolve(route), { times: 1 });
      await other.evaluate(() => { window.resumePending(); delete window.resumePending; });
      const request = await inspect.promise;
      assert.equal(request.request().postDataJSON().inspect, true);
      await L('submit-preview').click();
      const second = Promise.withResolvers(), done = Promise.withResolvers();
      f.provider.overrides.set('create', async () => {
        second.resolve();
        await done.promise;
        return new Response(null, { status: 400 });
      });
      const ack = p.waitForResponse(r => r.url().endsWith('/alpha/status') && r.request().postDataJSON().acknowledge);
      try {
        await L('confirm-create').click();
        await second.promise;
        await request.continue();
        await other.waitForFunction(() => !!window.resumePending);
      } finally { done.resolve(); }
      await ack;
      await L('submit-preview').waitFor();
      await p.waitForFunction(async () => {
        const { name } = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A'));
        return new Promise(resolve => {
          const open = indexedDB.open(name);
          open.onsuccess = () => {
            const db = open.result;
            const keys = db.transaction('settings').objectStore('settings').getAllKeys();
            keys.onsuccess = () => resolve(!keys.result.some(k => k.startsWith('submission-ack.') || k.startsWith('receipt.')));
            db.close();
          };
        });
      });
      await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE cleanup IS NOT NULL').run();
      await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
    }
    await other.evaluate(() => { window.resumePending(); delete window.resumePending; });
    await other.locator('#editor[aria-busy="false"]').waitFor();
    assert.equal(await other.locator('#submission-dialog').isVisible(), false);
    assert.equal(await other.locator('#check-receipt').isVisible(), false);
    await p.reload();
    await ready();
    assert.equal(await L('submit-preview').isVisible(), true);
  }
  await other.close();
  assert.equal(f.provider.calls.filter(op => op === 'create').length, 3);
  console.log('PASS a delayed inspection cannot recreate the second attempt after its rejection and acknowledgement');
  console.log('PASS late pending preview and status responses cannot restore a rejected claim or open stale reconciliation');
});

await withBrowser({ create: true }, async ({ f, p, ctx, L, ready, saved, dropNextResponse }) => {
  await L('issue-type').selectOption('1');
  await L('draft-title').fill('第一次尝试');
  await L('draft-body').fill('导出全部数据。');
  await saved();
  const send = async () => {
    await L('submit-preview').click();
    const sent = p.waitForRequest('**/alpha/create');
    await L('confirm-create').click();
    return (await sent).postDataJSON();
  };
  const other = await ctx.newPage();
  other.setDefaultTimeout(7000);
  const peer = id => other.locator('#' + id);
  await other.goto(origin);
  await reopenDraft(other);
  await peer('submit-preview').waitFor();
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  f.provider.overrides.set('create', async () => {
    started.resolve();
    await reply.promise;
    return new Response(null, { status: 400 });
  });
  try {
    await send();
    await started.promise;
    await other.getByRole('button', { name: '核对结果', exact: true }).click();
    await peer('reconcile').waitFor();
    assert.match(await peer('reconcile-title').inputValue(), /第一次尝试/);
  } finally { reply.resolve(); }
  await L('submit-preview').waitFor();
  await peer('submission-dialog').waitFor({ state: 'hidden' });
  assert.equal(await peer('reconcile-title').inputValue(), '');
  await L('draft-title').fill('第二次尝试');
  await saved();
  dropNextResponse('/api/projects/alpha/create');
  const second = await send();
  await L('submission-dialog').waitFor({ state: 'hidden' });
  await other.getByRole('button', { name: '核对结果', exact: true }).waitFor();
  assert.equal(await peer('submission-dialog').isVisible(), false);
  console.log('PASS rejection dismisses the other tab’s open reconciliation before a new attempt');

  // The peer is frozen while the sender acknowledges the rejection. Deliver
  // neither the broadcast nor the next day's sweep to the cached editor.
  await p.evaluate(() => {
    const original = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (message) {
      if (!this.name.endsWith('.receipts')) return original.call(this, message);
      BroadcastChannel.prototype.postMessage = original;
    };
  });
  const ack = p.waitForResponse(r => r.url().endsWith('/alpha/status') && r.request().postDataJSON().acknowledge);
  await L('check-receipt').click();
  await L('submit-preview').waitFor();
  assert.equal((await ack).request().postDataJSON().token, second.token);
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE cleanup IS NOT NULL').run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  const queries = [];
  other.on('request', req => { if (req.url().endsWith('/alpha/status')) queries.push(req.postDataJSON()); });
  await peer('check-receipt').click();
  await peer('submit-preview').waitFor();
  assert.deepEqual(queries, []);
  assert.equal(await f.db.prepare('SELECT 1 FROM submissions WHERE token=?').bind(second.token).first(), null);
  await other.close();
  console.log('PASS a missed release broadcast cannot restore a swept rejection from cached UI state');

  // A pre-upgrade client could already have left a pending D1 row with no
  // browser receipt. A fresh inspection must restore its exact token.
  f.provider.overrides.set('create', () => new Response(null, { status: 503 }));
  const third = await send();
  await L('submission-dialog').waitFor({ state: 'hidden' });
  await ready();
  await p.evaluate(async rootId => {
    const { name } = (await indexedDB.databases()).find(db => db.name.endsWith('.alpha.A'));
    await new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction('settings', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore('settings').delete('receipt.' + rootId);
        db.close();
      };
    });
  }, third.rootId);
  await p.reload();
  await ready();
  await L('submit-preview').click();
  await L('check-receipt').click();
  await L('reconcile').waitFor();
  f.provider.overrides.set('search', () => Response.json([]));
  const search = p.waitForRequest('**/alpha/reconcile');
  await L('search-candidates').click();
  assert.equal((await search).postDataJSON().token, third.token);
  await L('submission-results').getByText(/未找到匹配/).waitFor();
  assert.equal(f.provider.calls.filter(op => op === 'create').length, 3);
  console.log('PASS a server-only pending receipt can be checked and searched without another creation');
});

await withBrowser({ create: true }, async ({ f, p, L, ready, go }) => {
  const worker = await f.mf.getWorker('engine');
  const sweep = async () => {
    await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE cleanup IS NOT NULL').run();
    await worker.scheduled({ cron: '*/15 * * * *' });
  };
  const proofs = () => f.db.prepare('SELECT count(*) AS n FROM submission_not_created').first('n');
  await L('issue-type').selectOption('1');
  await L('draft-title').fill('预览后优先级变化');
  await L('draft-body').fill('测试已确认未发送的回收');
  let priority = 3, offline = false;
  f.provider.overrides.set('priorities', () => Response.json([{ id: priority, name: 'Normal' }]));
  await p.route('**/alpha/status', route => offline && route.request().postDataJSON().acknowledge
    ? route.abort('internetdisconnected') : route.continue());
  const ack = () => p.waitForResponse(r => r.url().endsWith('/alpha/status') && r.request().postDataJSON().acknowledge);
  for (const disconnected of [false, true]) {
    offline = disconnected;
    await L('submit-preview').click();
    await L('confirm-create').waitFor();
    priority++;
    const received = offline ? p.waitForEvent('requestfailed', req => req.url().endsWith('/alpha/status')) : ack();
    await L('confirm-create').click();
    await L('submit-preview').waitFor();
    await received;
    assert.match(await L('feedback-text').textContent(), /已变化/);
    await sweep();
    assert.equal(await proofs(), Number(offline));
  }
  await L('draft-menu-button').click();
  p.once('dialog', dialog => dialog.accept());
  await go('remove-draft');
  assert.equal(await L('draft-count').textContent(), '0');
  offline = false;
  const retried = ack();
  await p.reload();
  await ready();
  assert.equal((await retried).status(), 200);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM submission_not_created WHERE cleanup IS NULL').first('n'), 0);
  await f.db.prepare('UPDATE submission_not_created SET cleanup=0 WHERE cleanup IS NOT NULL').run();
  await sweep();
  assert.equal(await proofs(), 0);
  assert.equal(f.provider.calls.includes('create'), false);
  console.log('PASS validation failures acknowledge only after local release and offline cleanup survives draft deletion');
});
