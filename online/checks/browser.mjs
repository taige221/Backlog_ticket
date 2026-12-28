import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { origin as TARGET_URL, backlog } from './fixture.mjs';
import { withBrowser, reopenDraft } from './browser-fixture.mjs';

await withBrowser({}, async ({ f, ctx, p, L, val, ready, saved, login, layout, go }) => {
  await layout();
  assert.equal(await L('project-name').textContent(), '票据管理');
  assert.equal(await L('issue-type').locator('option').count(), 2);
  assert.equal(await p.locator('[id*=submit],[id*=create]').count(), 0);
  assert.equal(await L('notify-user').count(), 0);
  assert.equal(await p.getByRole('button', { name: '复制正文', exact: true }).count(), 1);
  for (const id of ['issue-type', 'draft-title', 'draft-body', 'organize-ticket', 'save-version']) {
    const rect = await L(id).boundingBox();
    assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= p.viewportSize().height, id + ' should fit on a laptop');
  }
  await go('nav-toggle');
  assert.equal(await L('nav-toggle').getAttribute('aria-expanded'), 'false');
  await layout();
  await go('nav-toggle');
  assert.equal(await L('nav-toggle').getAttribute('aria-expanded'), 'true');
  await L('draft-menu-button').press('Enter');
  await L('duplicate').waitFor();
  await p.keyboard.press('Escape');
  await L('duplicate').waitFor({ state: 'hidden' });
  assert.equal(await L('draft-menu-button').evaluate(el => el === document.activeElement), true);
  console.log('PASS laptop layout, collapsible workspace navigation and keyboard dismissal of draft actions');
  await L('request').fill('导出时只有表头，没有订单记录。');
  await L('draft-title').fill('手动标题');
  await go('copy-title');
  await p.getByText('标题已复制。', { exact: true }).waitFor();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), '手动标题');
  await go('copy-body');
  assert.equal(await L('feedback-text').textContent(), '请先填写正文。');
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), '手动标题');
  await L('language').selectOption('ja');
  await L('issue-type').selectOption('2');
  await go('apply-template');
  assert.match(await val('draft-body'), /現状/);
  await L('draft-body').fill('## 导出\n\n<img src=x onerror="alert(1)">\n\n![image][example.png]');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await L('file-input').setInputFiles({ name: 'example.png', mimeType: 'image/png', buffer: png });
  await p.evaluate(
    (bytes) => {
      const d = new DataTransfer();
      d.items.add(new File([Uint8Array.from(bytes)], 'example.png', { type: 'image/png' }));
      document
        .querySelector('#request')
        .dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    },
    [...png],
  );
  assert.equal(await L('files').locator('li').count(), 2);
  await go('preview-view');
  assert.equal(await L('preview').locator('img').count(), 1);
  assert.match(await L('preview').locator('img').getAttribute('src'), /^blob:/);
  assert.equal(await L('preview').locator('img[onerror]').count(), 0);
  await go('copy-body');
  await p.getByText('正文已复制。', { exact: true }).waitFor();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), await val('draft-body'));
  await go('source-view');
  await go('save-version');
  await saved();
  assert.equal(f.provider.modelCalls.length, 0);
  await p.reload();
  await ready();
  assert.equal(await val('draft-title'), '手动标题');
  assert.equal(await val('language'), 'ja');
  assert.equal(await L('files').locator('li').count(), 2);
  console.log('PASS template, save, screenshot paste/rename, safe rendered preview, copy, reload, no AI');
  await go('new-draft');
  await L('request').fill('导出为空');
  const cards = L('reference').locator('summary');
  const reads = () => f.provider.calls.filter(call => call === 'issue').length;
  const before = reads();
  const pasted = 'a-42，' + backlog + '/view/A-42\n[A-43](' + backlog + '/view/A-43) 【設計】旧标题';
  await L('related').fill(pasted);
  await go('read-reference');
  assert.deepEqual(await cards.allTextContents(), ['A-42 · 关联票', 'A-43 · 设计票'], await L('feedback-text').textContent());
  assert.equal(reads(), before + 2);
  assert.equal(await val('related'), '');
  await saved();
  await p.reload();
  await ready();
  assert.deepEqual(await cards.allTextContents(), ['A-42 · 关联票', 'A-43 · 设计票']);
  // Write the surviving reference in the format used by the previous browser release.
  await p.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      if (this.name === 'roots' && record.data.references?.length === 1) {
        const { references: [reference], ...data } = record.data;
        record = { ...record, data: { ...data, reference, related: reference.key } };
        IDBObjectStore.prototype.put = put;
      }
      return put.call(this, record, ...args);
    };
  });
  await p.getByRole('button', { name: '移除 A-43' }).click();
  await saved();
  await p.reload();
  await ready();
  assert.equal(await val('related'), '');
  assert.deepEqual(await cards.allTextContents(), ['A-42 · 关联票']);
  for (const [text, error] of [['A-43 B-42', /当前项目/], ['A-43 A-44 A-45 A-46 A-47', /最多关联/],
    ['[A-42](' + backlog + '/view/A-43) 标题', /不一致/]]) {
    await L('related').fill(text);
    await go('read-reference');
    assert.match(await L('feedback-text').textContent(), error);
    assert.equal(await val('related'), text);
  }
  assert.equal(reads(), before + 2);
  f.provider.overrides.set('issue', () => new Response(null, { status: 404 }));
  await L('related').fill('A-42 A-43');
  await go('generate');
  assert.match(await L('feedback-text').textContent(), /A-43 读取失败/);
  assert.equal(await val('related'), 'A-42 A-43');
  assert.deepEqual(await cards.allTextContents(), ['A-42 · 关联票']);
  assert.equal(f.provider.modelCalls.length, 0);
  f.provider.overrides.delete('issue');
  await go('read-reference');
  assert.equal(reads(), before + 4);
  assert.deepEqual(await cards.allTextContents(), ['A-42 · 关联票', 'A-43 · 设计票']);
  await layout();
  console.log('PASS mixed reference paste, reload, removal, validation, failed read, retry and deduplication');
  await L('issue-type').selectOption('1');
  await L('language').selectOption('zh-CN');
  await L('file-input').setInputFiles({ name: 'example.png', mimeType: 'image/png', buffer: png });
  await L('files').locator('li').first().waitFor();
  // On a short screen the editor scrolls as one form, with the two entry
  // points to generation and delivery reachable without moving the header.
  for (const [width, height] of [[1470, 755], [1024, 620], [1220, 360]]) {
    await p.setViewportSize({ width, height });
    const ticket = await L('ticket').boundingBox(), sources = await L('sources').boundingBox();
    assert.ok(sources.y >= ticket.y + ticket.height - 1);
    await L('organize-ticket').click();
    assert.equal(await L('request').evaluate(el => el === document.activeElement), true);
    assert.ok(await L('editor').evaluate(el => el.scrollTop > 0));
    for (const id of ['generate', 'copy-body']) {
      await L(id).scrollIntoViewIfNeeded();
      await L(id).click({ trial: true });
    }
    assert.equal(await p.evaluate(() => scrollY), 0);
    await L('back-ticket').click();
    assert.equal(await L('editor').evaluate(el => el.scrollTop), 0);
    await layout();
  }
  await p.setViewportSize({ width: 1350, height: 800 });
  console.log('PASS the single-column editor keeps ticket and source actions reachable on short screens');
  await p.evaluate(() => {
    const timeout = AbortSignal.timeout;
    const deadlines = [];
    AbortSignal.timeout = (ms) => {
      deadlines.push(ms);
      return timeout.call(AbortSignal, ms);
    };
    window.restoreDeadlines = () => { AbortSignal.timeout = timeout; return deadlines; };
  });
  await go('generate');
  await p.waitForFunction(() => document.querySelector('#draft-title').value === '导出文件缺少数据');
  assert.deepEqual(await p.evaluate(() => window.restoreDeadlines()), [22_000, 65_000, 22_000, 200_000]);
  assert.equal(f.provider.modelCalls.length, 2);
  assert.deepEqual(f.provider.modelCalls.map(call => call.max_tokens), [1_200, 32_768]);
  const sent = JSON.parse(f.provider.modelCalls[1].messages[1].content[0].text);
  assert.deepEqual(sent.references.issues.map(issue => issue.description), ['原票内容', '设计规范']);
  await L('instruction').fill('只保留重点');
  await go('generate');
  await saved();
  assert.equal(f.provider.modelCalls.length, 3);
  assert.equal(JSON.parse(f.provider.modelCalls[2].messages[1].content[0].text).references, undefined);
  const versionCount = await L('version').locator('option').count();
  assert.equal(versionCount, 3);
  console.log('PASS reference, vision, generation, revision and no default resending');
  await L('version').selectOption({ index: versionCount - 1 });
  await ready();
  await L('draft-title').fill('从第一版分支');
  await go('save-version');
  assert.match(await L('version').textContent(), /源自 v1/);
  await go('draft-menu-button');
  await go('duplicate');
  assert.equal(await L('draft-count').textContent(), '3');
  await go('draft-menu-button');
  p.once('dialog', (d) => d.accept());
  await go('remove-draft');
  await p.waitForFunction(() => document.querySelector('#draft-count').textContent === '2');
  await L('browse-drafts').click();
  await L('draft-list').locator('button').first().click();
  await ready();
  assert.equal(await L('files').locator('li').count(), 1);
  console.log('PASS branching, duplicating, deleting and preserving a shared blob');
  await L('project-picker').selectOption('beta');
  await p.waitForFunction(() => document.querySelector('#project-name').textContent === '报表与导出');
  await ready();
  assert.equal(await val('draft-title'), '');
  assert.equal(await L('draft-count').textContent(), '0');
  await p.setViewportSize({ width: 375, height: 750 });
  await layout();
  assert.ok(await L('draft-title').isVisible());
  await L('organize-ticket').click();
  await L('request').fill('手机宽度测试');
  await go('append-request');
  assert.match(await val('draft-body'), /手机宽度/);
  await p.locator('[data-view="ticket"]').click();
  assert.equal(await L('draft-body').isVisible(), true);
  assert.equal(await L('request').isVisible(), false);
  assert.equal(await L('environment').isVisible(), true);
  const longTitle = '导出 CSV 时需要保留全部已选记录和当前筛选条件下的排序';
  await L('draft-title').fill(longTitle);
  await go('preview-view');
  assert.equal(await L('title-preview').textContent(), longTitle);
  assert.ok(await L('title-preview').evaluate(el =>
    el.clientHeight > 1.5 * parseFloat(getComputedStyle(el).lineHeight) && el.scrollWidth <= el.clientWidth));
  await L('draft-title').click();
  assert.equal(await L('draft-title').evaluate(el => el === document.activeElement), true);
  await L('draft-title').selectText();
  await p.keyboard.insertText(longTitle + '规则');
  await L('draft-title').blur();
  assert.equal(await L('title-preview').textContent(), longTitle + '规则');
  await go('source-view');
  await p.locator('[data-view="sources"]').click();
  assert.equal(await val('request'), '手机宽度测试');
  assert.equal(await L('request').isVisible(), true);
  assert.equal(await L('draft-body').isVisible(), false);
  await layout();
  await saved();
  await p.setViewportSize({ width: 1350, height: 800 });
  await layout();
  await L('logout').click();
  await p.locator('.login-action').waitFor();
  await login(2);
  assert.equal(await L('user').textContent(), '第二成员');
  assert.equal(await L('draft-count').textContent(), '0');
  assert.deepEqual(await p.evaluate(() => [document.cookie, JSON.stringify(localStorage).includes('手机宽度')]), [
    '',
    false,
  ]);
  await L('logout').click();
  await p.locator('.login-action').waitFor();
  await login();
  assert.equal(await val('draft-body'), '手机宽度测试');
  console.log('PASS mobile layout, project isolation, user isolation and re-login');
  await go('save-version');
  await saved();
  await L('request').fill('保留新增截图');
  await L('file-input').setInputFiles({ name: 'new.png', mimeType: 'image/png', buffer: png });
  await saved();
  await L('version').selectOption({ index: 1 });
  await ready();
  assert.equal(await L('files').locator('li').count(), 0);
  assert.equal(await L('version').locator('option').count(), 3);
  await L('draft-title').fill('新分支');
  await go('save-version');
  await saved();
  await L('version').selectOption({ index: 2 });
  await ready();
  assert.equal(await L('files').locator('li').count(), 1);
  assert.equal(await val('request'), '保留新增截图');
  await L('version').selectOption({ index: 0 });
  await ready();
  console.log('PASS attachment-only working draft protected from branching');
  const q = await ctx.newPage();
  q.setDefaultTimeout(5000);
  await q.goto(TARGET_URL);
  await reopenDraft(q);
  await q.locator('#editor').waitFor();
  await q.locator('#draft-title').fill('另一标签刚编辑');
  await q.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本机');
  await p.bringToFront();
  await ready();
  await L('version').selectOption({ index: 1 });
  await ready();
  await p.waitForFunction(() => document.querySelector('#feedback-text').textContent.includes('其他标签页'));
  await L('draft-title').fill('冲突编辑');
  await L('save-error').waitFor();
  assert.match(await L('save-error').textContent(), /其他标签/);
  await go('draft-menu-button');
  await go('duplicate');
  await saved();
  assert.equal(await val('draft-title'), '冲突编辑');
  await q.bringToFront();
  await q.reload();
  await q.locator('#editor').waitFor();
  assert.ok((await q.locator('#draft-list').textContent()).includes('另一标签刚编辑'));
  await q.close();
  await p.bringToFront();
  await ready();
  console.log('PASS two-tab conflict, version read guard, independent copy');
  await p.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    window.recoverTestStore = () => {
      IDBObjectStore.prototype.put = original;
    };
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'roots') throw new DOMException('Full', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await L('draft-body').fill('空间不足也能复制');
  await L('save-error').waitFor();
  assert.match(await L('save-error').textContent(), /空间不足/);
  await go('copy-body');
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), '空间不足也能复制');
  await p.evaluate(() => window.recoverTestStore());
  await go('save-version');
  await saved();
  console.log('PASS storage failure retains editor and allows copying');

  // A temporary metadata error must not erase existing work or trigger a model call.
  f.provider.overrides.set('categories', () => new Response(null, { status: 503 }));
  await L('refresh').click();
  await L('field-warning').waitFor();
  assert.match(await L('field-warning').textContent(), /分类加载失败/);
  assert.equal(await val('draft-body'), '空间不足也能复制');
  f.provider.overrides.delete('categories');
  f.provider.overrides.set('projects', () => new Response(null, { status: 503 }));
  await L('refresh').click();
  await p.getByText('暂时无法确认登录状态').waitFor();
  assert.equal(await L('editor').isVisible(), false);
  f.provider.overrides.delete('projects');
  await L('refresh').click();
  await ready();
  assert.equal(await val('draft-body'), '空间不足也能复制');
  assert.equal(f.provider.modelCalls.length, 3);
  console.log('PASS partial metadata and session outages preserve the draft without resending');
  // The new editor validates candidate text before replacing any part of the working copy.
  const oldBody = await val('draft-body');
  const oldTitle = await val('draft-title');
  f.provider.overrides.set('model', () => Response.json({ choices: [{
    finish_reason: 'stop',
    message: { role: 'assistant', content: JSON.stringify({
      summary: '不能覆盖原稿', description: '报告称，导出为空。', unknowns: [],
    }) },
  }] }));
  await L('mode').selectOption('draft');
  await L('request').fill('拟稿结果检查');
  await go('generate');
  await p.getByText(/未通过模板或文案检查/).waitFor();
  assert.equal(await val('draft-title'), oldTitle);
  assert.equal(await val('draft-body'), oldBody);
  assert.equal(f.provider.modelCalls.length, 4);
  console.log('PASS malformed wording leaves the original local draft untouched');
  f.provider.overrides.delete('model');
  await L('project-picker').selectOption('alpha');
  await p.waitForFunction(() => document.querySelector('#project-name').textContent === '票据管理');
  await ready();
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill(pasted);
  await go('generate');
  await saved();
  const lastInput = () => JSON.parse(f.provider.modelCalls.at(-1).messages[1].content[0].text);
  assert.equal(f.provider.modelCalls.length, 5, await L('feedback-text').textContent());
  assert.match(lastInput().report, /配合工单/);
  assert.doesNotMatch(lastInput().report, /前端|后端/);
  assert.deepEqual(lastInput().categoryOptions, ['导出']);
  assert.deepEqual(lastInput().references.issues.map(issue => issue.key), ['A-42', 'A-43']);
  const loaded = reads();
  await L('reuse').check();
  await L('instruction').fill('核对关联工单的标题');
  await go('generate');
  await saved();
  assert.equal(f.provider.modelCalls.length, 6);
  assert.deepEqual(lastInput().references, sent.references);
  assert.equal(reads(), loaded + 2, '重用两个来源时先核对最新版本');
  console.log('PASS direct generation from a batch and refresh on explicit reuse');

  const sourceRequests = [];
  const text = '下载链接有效期为 10 分钟';
  const issue = { id: 77, issueKey: 'A-77', projectId: 101, summary: '通知下载',
    description: '设计见 ' + backlog + '/view/A-42 及 https://elsewhere.example/view/A-12',
    attachments: [{ id: 10, name: '设计.png', size: png.length }, { id: 11, name: '说明.md', size: Buffer.byteLength(text) }] };
  const comment = { issueId: 77, projectId: 101, id: 23, content: '改用新按钮 ![image][设计.png]', createdUser: { name: 'private' },
    changeLog: [{ field: 'attachment', attachmentInfo: { id: 10 } }] };
  let addition;
  f.provider.overrides.set('sources', url => {
    const route = url.pathname.split('/issues/A-77')[1];
    sourceRequests.push(url.pathname);
    if (route === '') return Response.json(issue);
    if (route === '/comments/23') return Response.json(comment);
    if (route === '/comments/24' && addition) return Response.json(addition);
    if (route === '/comments') return Response.json([addition, comment,
      { ...comment, id: 22, content: '旧设计不采用', changeLog: [] }].filter(Boolean));
    if (route === '/attachments/10') return new Response(png);
    if (route === '/attachments/11') return new Response(text);
  });
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77 ' + backlog + '/view/A-77#comment-23 A-77#comment-23');
  await go('read-reference');
  const panel = L('reference');
  assert.equal(await panel.locator('input:checked').count(), 1, await L('feedback-text').textContent());
  assert.match(await L('send-scope').textContent(), /1 条已选评论/);
  assert.equal(sourceRequests.filter(path => path.endsWith('/comments/23')).length, 1);
  assert.ok(!sourceRequests.some(path => path.includes('/attachments/') || path.endsWith('/A-42')));
  assert.equal(await panel.getByRole('button', { name: /＋ 关联/ }).count(), 1);
  await panel.getByRole('button', { name: '读取评论' }).click();
  await ready();
  const old = panel.locator('.source-item').filter({ hasText: '旧设计不采用' }).locator('input');
  await old.check();
  await old.uncheck();
  await panel.getByText('＋ 关联 A-42').click();
  await ready();
  assert.equal(await cards.count(), 2);
  for (const name of ['设计.png', '说明.md']) {
    const file = panel.locator('.source-item').filter({ hasText: name }).filter({ has: p.getByText('读取附件', { exact: true }) });
    await file.getByText('读取附件').click();
    await ready();
    const box = panel.locator('.source-item').filter({ hasText: name }).getByLabel('发送给 AI');
    assert.equal(await box.isChecked(), false);
    await box.check();
  }
  await layout();
  assert.equal(f.provider.modelCalls.length, 6);
  assert.equal(await L('files').locator('li').count(), 0);
  await go('generate');
  await saved();
  assert.equal(f.provider.modelCalls.length, 8, await L('feedback-text').textContent());
  const evidence = lastInput();
  assert.match(evidence.references.material, /A-77#comment-23/);
  assert.match(evidence.references.material, /改用新按钮/);
  assert.ok(evidence.references.material.includes(text));
  assert.match(evidence.references.material, /点击导出后只有表头/);
  assert.doesNotMatch(JSON.stringify(evidence), /旧设计不采用|!\[image\]|createdUser|attachmentIds|data:image/);
  assert.equal(evidence.images.length, 0);
  await L('instruction').fill('修订用词');
  await go('generate');
  await saved();
  assert.equal(lastInput().references, undefined);
  await p.reload();
  await ready();
  assert.equal(await panel.locator('input:checked').count(), 1);
  assert.equal(await panel.locator('img').count(), 0);
  await L('reuse').check();
  await L('instruction').fill('重用已选评论');
  await go('generate');
  await saved();
  assert.match(lastInput().references.material, /改用新按钮/);
  assert.doesNotMatch(lastInput().references.material, /点击导出后只有表头|下载链接有效期/);
  console.log('PASS exact comment link, selection, related link, attachment previews, consent, reuse and isolation');
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('request').fill(backlog + '/view/A-77#comment-23');
  await go('generate');
  await saved();
  assert.match(lastInput().references.material, /改用新按钮/);
  assert.equal(await val('request'), '');
  await panel.getByLabel(/用作资料/).uncheck();
  await L('reuse').check();
  await L('instruction').fill('取消使用评论');
  await go('generate');
  await saved();
  assert.doesNotMatch(JSON.stringify(lastInput().references), /改用新按钮|#comment-23/);
  console.log('PASS direct comment input and persistent deselection');

  // Restore a committed reference from IndexedDB and then edit the upstream comment and files.
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77#comment-23');
  await go('read-reference');
  await go('save-version');
  await saved();
  await p.reload();
  await ready();
  const firstVersion = await L('version').locator('option').nth(1).getAttribute('value');
  comment.content = '第二版暂缓上线';
  addition = { ...comment, id: 24, content: '新增设计仅供参考',
    changeLog: [{ field: 'attachment', attachmentInfo: { id: 12 } }] };
  issue.attachments.push({ id: 12, name: '新增设计.png', size: png.length });
  await L('related').fill('A-77#comment-24');
  await go('read-reference');
  assert.match(await panel.innerText(), /第二版暂缓上线/);
  assert.match(await panel.innerText(), /新增附件 新增设计.png/);
  assert.equal(await panel.locator('.source-item').filter({ hasText: '新增设计.png' }).getByText('读取附件').count(), 1);
  assert.equal(await panel.locator('input:checked').count(), 2);
  await panel.locator('.source-item').filter({ hasText: '说明.md' }).getByText('读取附件').click();
  await ready();
  await panel.getByLabel('发送给 AI').check();
  assert.match(await L('send-scope').innerText(), /1 份原票文本附件/);
  comment.content = '第三版待确认';
  issue.attachments = issue.attachments.filter(file => file.id !== 11);
  await panel.getByText('读取评论', { exact: true }).click();
  await ready();
  assert.match(await panel.innerText(), /第三版待确认/);
  assert.match(await panel.innerText(), /已取消选择 说明.md/);
  assert.doesNotMatch(await L('send-scope').innerText(), /原票文本附件/);
  comment.content = '第四版以最新说明为准 ![image][设计.png]';
  issue.attachments = issue.attachments.filter(file => file.id !== 10);
  issue.attachments.push({ id: 13, name: '设计.png', size: png.length });
  await panel.getByText('刷新关联资料').click();
  await ready();
  const changedRow = panel.locator('.source-item').filter({ hasText: '第四版以最新说明为准' });
  assert.match(await changedRow.innerText(), /原附件已删除或不可用.*10/);
  assert.doesNotMatch(await changedRow.innerText(), /附件 · 设计.png/);
  assert.doesNotMatch(await panel.innerText(), /第二版暂缓上线|第三版待确认/);
  await go('generate');
  await saved();
  assert.match(lastInput().references.material, /第四版以最新说明为准/);
  assert.match(lastInput().references.material, /新增设计仅供参考/);
  assert.doesNotMatch(lastInput().references.material, /第三版待确认|旧设计不采用|下载链接有效期/);
  await L('version').selectOption(firstVersion);
  await ready();
  assert.match(await panel.textContent(), /改用新按钮/);
  assert.doesNotMatch(await panel.textContent(), /第四版|新增设计/);
  console.log('PASS refresh selected comments, invalidate removed files, avoid same-name substitution and preserve history');

  // Generating can load a newly pasted comment. It must not silently change existing evidence.
  await go('new-draft');
  await L('issue-type').selectOption('1');
  comment.content = '评审时待确认';
  comment.changeLog = [];
  addition.changeLog = [];
  issue.attachments = [{ id: 11, name: '说明.md', size: Buffer.byteLength(text) }];
  await L('related').fill('A-77#comment-23');
  await go('read-reference');
  await panel.getByText('读取附件').click();
  await ready();
  await panel.getByLabel('发送给 AI').check();
  await L('related').fill('A-77#comment-24');
  const beforeChange = f.provider.modelCalls.length;
  comment.content = '变更后已确认';
  await go('generate');
  assert.equal(f.provider.modelCalls.length, beforeChange, '已选评论变更后应在模型调用前停下');
  assert.match(await L('feedback-text').innerText(), /A-77.*评论 #23 已更新.*核对/);
  assert.match(await panel.innerText(), /变更后已确认/);
  assert.equal(await panel.locator('input:checked').count(), 3);
  assert.equal(await val('related'), '');

  // The attachment is independent of either comment, so only the selected file changes.
  issue.attachments = [];
  await L('related').fill('A-77#comment-24');
  await go('generate');
  assert.equal(f.provider.modelCalls.length, beforeChange, '已选附件单独失效时也要停下');
  assert.match(await L('feedback-text').innerText(), /A-77.*已取消选择 说明\.md.*核对/);
  assert.match(await panel.innerText(), /已取消选择 说明\.md/);
  assert.equal(await panel.locator('input:checked').count(), 2);
  assert.equal(await val('related'), '');
  await L('related').fill('A-77#comment-24');
  await go('generate');
  await saved();
  assert.equal(f.provider.modelCalls.length, beforeChange + 1);
  assert.match(lastInput().references.material, /变更后已确认/);
  assert.match(lastInput().references.material, /新增设计仅供参考/);
  assert.doesNotMatch(lastInput().references.material, /评审时待确认|下载链接有效期/);
  console.log('PASS implicit refresh pauses before sending a changed comment or dropping a selected file');

  // Selecting only files must not select their parent comments or collapse duplicate filenames.
  const uploads = [
    { id: 11, name: 'doc.txt', bytes: 'old' },
    { id: 12, name: 'doc.txt', bytes: 'new' },
    { id: 13, name: 'source.png', bytes: png },
  ];
  const rows = uploads.map(({ id }) => ({ ...comment, id: id + 290, content: id === 13 ? null : '未勾选的评论正文',
    changeLog: [{ field: 'attachment', attachmentInfo: { id } }] })).reverse();
  f.provider.overrides.set('sources', url => {
    const route = url.pathname.split('/issues/A-77')[1];
    if (route === '') return Response.json({ ...issue, description: '只有附件，正文无图片标记',
      attachments: uploads.map(({ id, name, bytes }) => ({ id, name, size: bytes.length })) });
    if (route === '/comments') return Response.json(rows);
    const file = uploads.find(item => route === '/attachments/' + item.id);
    if (file) return new Response(file.bytes);
  });
  f.provider.overrides.set('model', body => Response.json({ choices: [{ finish_reason: 'stop', message: {
    role: 'assistant', content: JSON.stringify(body.model === 'sample/vision' ? { text: '操作截图' } :
      { summary: '核对通知', description: '![image][source.png]\n#image(source.png)', unknowns: [] }),
  } }] }));
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77');
  await go('read-reference');
  await panel.locator('summary').click();
  // Open the first attachment before discovering the comments.
  const uploadRow = id => panel.locator('.source-item').filter({ hasText: 'ID ' + id });
  for (const { id } of uploads) {
    await uploadRow(id).getByText('读取附件').click();
    await ready();
    await uploadRow(id).getByLabel('发送给 AI').check();
    if (id === 11) {
      await panel.getByText('读取评论', { exact: true }).click();
      await ready();
    }
    assert.match(await uploadRow(id).innerText(), new RegExp('#comment-' + (id + 290)));
  }
  assert.equal(await panel.locator('input:checked').count(), 3);
  await go('generate');
  await saved();
  const material = lastInput().references.material;
  assert.match(material, /附件 ID 11，.*A-77#comment-301）\nold/);
  assert.match(material, /附件 ID 12，.*A-77#comment-302）\nnew/);
  assert.match(material, /附件 ID 13，.*A-77#comment-303）\n截图识别结果：操作截图/);
  assert.doesNotMatch(JSON.stringify(lastInput()), /未勾选的评论正文|原票评论|createdUser|data:image/);
  const anchor = '（截图见原票 ' + backlog + '/view/A-77#comment-303）';
  assert.equal(await val('draft-body'), anchor + '\n' + anchor);
  assert.equal(await L('files').locator('li').count(), 0);
  console.log('PASS attachment-only provenance, duplicate filenames, private comments and source image links');
  const afterImage = f.provider.modelCalls.length;
  for (const reuse of [false, true]) {
    if (reuse) {
      await p.reload();
      await ready();
      await L('reuse').check();
    }
    await L('instruction').fill('精简说明');
    await go('generate');
    await saved();
    assert.equal(await val('draft-body'), anchor + '\n' + anchor, '修订必须保留已知的原票图片出处');
    assert.equal(await L('files').locator('li').count(), 0);
    assert.doesNotMatch(JSON.stringify(lastInput()), /sourceFiles|source\.png|操作截图|data:image|未勾选的评论正文/);
    if (!reuse) assert.equal(lastInput().references, undefined);
  }
  assert.equal(f.provider.modelCalls.length, afterImage + 2, '修订时不能再次发送原票图片');
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77');
  await go('generate');
  await saved();
  assert.doesNotMatch(await val('draft-body'), /#comment-303/, '新稿不能沿用其他草稿的图片出处');
  console.log('PASS source image links survive revisions with and without reuse, including reload');
  f.provider.overrides.delete('model');

  // The worker serves readers after authentication. Preview a PDF from a comment and a local workbook.
  const pdfData = await readFile(new URL('../../test/fixtures/documents/pages.pdf', import.meta.url));
  const xlsxData = await readFile(new URL('../../test/fixtures/documents/workbook.xlsx', import.meta.url));
  const previousCalls = f.provider.modelCalls.length;
  f.provider.overrides.set('sources', url => {
    const route = url.pathname.split('/issues/A-77')[1];
    if (route === '') return Response.json({ ...issue, attachments: [{ id: 60, name: '仕様書.pdf', size: pdfData.length }] });
    if (route === '/comments/23') return Response.json({ ...comment, content: '仕様書を参照',
      changeLog: [{ field: 'attachment', attachmentInfo: { id: 60 } }] });
    if (route === '/attachments/60') return new Response(pdfData);
  });
  await go('new-draft');
  await L('issue-type').selectOption('1');
  await L('related').fill('A-77#comment-23');
  await go('read-reference');
  const docRow = panel.locator('.source-item').filter({ hasText: 'ID 60' });
  await docRow.getByText('读取附件').click();
  await ready();
  assert.match(await docRow.innerText(), /Download 42/, await L('feedback-text').innerText());
  assert.equal(await docRow.locator(':checked[type=checkbox]').count(), 0);
  await docRow.getByLabel(/发送文字/).check();
  await docRow.locator('select').selectOption('1');
  await ready();
  assert.match(await docRow.innerText(), /无文字层/);
  await docRow.getByLabel(/发送整页/).check();
  await docRow.locator('select').selectOption('2');
  await ready();
  assert.match((await docRow.innerText()).replace(/\s/g, ''), /届出書類の電子申請一覧/);
  const chooseDoc = L('documents').locator('input[type=file]');
  await chooseDoc.setInputFiles({ name: 'worksheet.xlsx', mimeType: 'application/octet-stream', buffer: xlsxData });
  await ready();
  const workbook = L('documents').locator('.doc-preview');
  assert.equal(await workbook.count(), 1, await L('feedback-text').textContent());
  assert.match(await workbook.innerText(), /A1 対象月/);
  const labels = await workbook.locator('option').allTextContents();
  assert.equal(labels.length, 4);
  assert.equal(await workbook.locator('input:checked').count(), 0);
  await workbook.locator('select').selectOption(String(labels.findIndex(t => t.includes('图表'))));
  await ready();
  assert.match(await workbook.locator('pre').textContent(), /月別件数[\s\S]*May.*June[\s\S]*34.*73/);
  await workbook.getByLabel(/发送文字/).check();
  await workbook.locator('select').selectOption(String(labels.findIndex(t => t.includes('图片'))));
  await ready();
  await workbook.getByLabel(/发送图片/).check();
  await chooseDoc.setInputFiles({ name: 'worksheet.xlsx', mimeType: 'application/octet-stream', buffer: xlsxData });
  await ready();
  assert.equal(await workbook.count(), 2);
  assert.equal(await workbook.last().locator('select').getAttribute('aria-label'), 'worksheet-2.xlsx 选择表格或图像');
  assert.equal(f.provider.modelCalls.length, previousCalls);
  assert.match(await L('send-scope').textContent(), /2 张文档画面/);
  await go('generate');
  assert.equal(f.provider.modelCalls.length, previousCalls + 3, await L('feedback-text').textContent());
  const selectedDocs = lastInput().references.material;
  assert.match(selectedDocs, /仕様書\.pdf · 第 1 页（附件 ID 60，.*#comment-23）\nDownload 42/);
  assert.match(selectedDocs, /仕様書\.pdf · 第 2 页.*\n截图识别结果/);
  assert.match(selectedDocs, /本地文档 worksheet\.xlsx .*图表.*\n标题或轴名 月別件数/);
  assert.match(selectedDocs, /本地文档 worksheet\.xlsx .*图片.*\n截图识别结果/);
  assert.doesNotMatch(selectedDocs, /worksheet-2\.xlsx|data:image|UNSELECTED_SHEET|A1 対象月|届出書類|第 3 页/);
  assert.equal(await L('files').locator('li').count(), 0);
  assert.equal(await p.locator('.doc-preview input:checked').count(), 0);
  await saved();
  await p.reload();
  await ready();
  assert.equal(await p.locator('.doc-preview').count(), 0);
  console.log('PASS PDF text, scanned page, XLSX chart and image, consent, provenance and preview isolation');
});

// Exercise the create-enabled editor independently of write access to Backlog.
await withBrowser({}, async ({ f, p, L, go, ready, saved }) => {
  const session = await p.evaluate(async () => (await fetch('/api/session')).json());
  session.capabilities.create = true;
  await p.route(TARGET_URL + '/api/session', route => route.fulfill({ json: session }));
  const category = '手続き設定変更（表示）', assignee = '开发部 佐藤 真理子';
  f.provider.overrides.set('categories', () => Response.json([{ id: 5, name: category }]));
  f.provider.overrides.set('users', () => Response.json([
    { id: 1, name: assignee }, { id: 2, name: '设计同事' }, { id: 3, name: '测试同事' },
  ]));
  await p.reload();
  await ready();
  await L('category').selectOption('5');
  await L('assignee').selectOption('1');
  await L('notify-user').selectOption('2');
  await L('notify-user').selectOption('3');
  await saved();
  await p.reload();
  await ready();
  assert.equal(await L('submission-options').evaluate(el => el.open), false);
  assert.equal(await L('notify-user').isVisible(), true);
  assert.equal(await L('notify-user').locator('option[value="2"]').count(), 0);
  await p.getByRole('button', { name: '移除通知对象 设计同事' }).click();
  assert.deepEqual(await L('notify-users').locator('button').allTextContents(), ['测试同事 ×']);
  await p.setViewportSize({ width: 1024, height: 768 });
  for (const sidebar of ['expanded', 'collapsed']) {
    if (sidebar === 'collapsed') await go('nav-toggle');
    const typeBox = await L('issue-type').boundingBox();
    const categoryBox = await L('category').boundingBox();
    assert.ok(categoryBox.y > typeBox.y);
    assert.equal(categoryBox.y, (await L('assignee').boundingBox()).y);
    for (const [id, text] of [['category', category], ['assignee', assignee]]) {
      assert.equal(await L(id).getAttribute('title'), text);
      const fits = await L(id).evaluate(select => {
        const style = getComputedStyle(select);
        const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = [style.fontWeight, style.fontSize, style.fontFamily].join(' ');
        return ctx.measureText(select.selectedOptions[0].text).width <= available + 2;
      });
      assert.ok(fits, id + ' should show its full value with sidebar ' + sidebar);
    }
  }
  await saved();
  console.log('PASS notification selection, draft restore and desktop metadata with the sidebar open and collapsed');
});
