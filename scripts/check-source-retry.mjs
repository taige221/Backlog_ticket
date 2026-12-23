// Isolated local workbench, synthetic Backlog and model. Never uses a user's configuration or session.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import * as XLSX from '@e965/xlsx';
import { startWebServer } from '../src/web-server.js';
import { saveJson, exampleConfig } from '../src/config.js';

const pdf = await readFile(new URL('../test/fixtures/documents/pages.pdf', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const root = await mkdtemp(path.join(tmpdir(), 'ticket-source-retry-'));
const filename = path.join(root, 'config.json');
const origin = 'https://fixture.backlog.com';
const calls = [], errors = [], submissions = [];
const comment = { id: 200, projectId: 3, issueId: 77, content: '暂不上线' };
const parent = { ...comment, id: 201, content: '不选这条评论',
  changeLog: [1, 2, 3].map(id => ({ field: 'attachment', attachmentInfo: { id } })) };
let data = 'test text';
const paused = Promise.withResolvers();
const release = Promise.withResolvers();
async function fetchImpl(url, options) {
  const route = new URL(url).pathname;
  if (route.endsWith('/issues/DEMO-78')) return Response.json({
    issueKey: 'DEMO-78', id: 78, projectId: 3, summary: '第二张票', description: '第二张票的正文', attachments: [],
  });
  if (route.endsWith('/issues/DEMO-77')) return Response.json({
    issueKey: 'DEMO-77', summary: '测试', description: '原票内容', id: 77, projectId: 3,
    attachments: [{ id: 1, name: 'doc.txt', size: data.length }, { id: 2, name: 'demo.png', size: png.length },
      { id: 3, name: 'pages.pdf', size: pdf.length }],
  });
  if (route.endsWith('/comments/200')) return Response.json(comment);
  if (route.endsWith('/comments/201')) return Response.json(parent);
  if (route.endsWith('/comments')) return Response.json([parent, comment]);
  if (route.endsWith('/attachments/1')) return new Response(data);
  if (route.endsWith('/attachments/2')) return new Response(png);
  if (route.endsWith('/attachments/3')) return new Response(pdf);
  if (route.endsWith('/projects/DEMO')) return Response.json({ id: 3, projectKey: 'DEMO', name: '项目', textFormattingRule: 'markdown' });
  if (route.endsWith('/issueTypes')) return Response.json([{ id: 1, name: 'Task', templateDescription: '' }]);
  if (route.endsWith('/responses')) {
    calls.push(JSON.parse(JSON.parse(options.body).input[0].content[0].text));
    if (calls.length === 2) {
      paused.resolve();
      await release.promise;
    }
    if (calls.length <= 2) return new Response('temporary failure', { status: 503 });
    const result = { summary: '测试标题', description: '测试草稿', unknowns: [] };
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  }
  return Response.json([]);
}

let server, browser;
try {
  await saveJson(filename, { ...exampleConfig, model: { ...exampleConfig.model, name: 'test-model' }, backlog: { origin, project: 'DEMO' } });
  server = await startWebServer({ filename, env: { OPENAI_API_KEY: 'synthetic', BACKLOG_API_KEY: 'synthetic' }, fetchImpl });
  browser = await chromium.launch({ headless: process.env.HEADED !== '1' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const el = id => page.locator('#' + id);
  const panel = el('source-panel');
  const send = async () => {
    const [response] = await Promise.all([page.waitForResponse(res => res.url().endsWith('/api/draft')), el('send').click()]);
    submissions.push(response.request().postDataJSON());
    await el('send').waitFor({ state: 'visible' });
    return response;
  };
  const attachment = id => panel.locator('.source-item').filter({ hasText: 'ID ' + id });
  async function checkSelection() {
    assert.match(await el('reference-caption').innerText(), /1 条评论.*3 个原票附件/);
    assert.equal(await panel.locator('input:checked').count(), 4);
    await panel.locator('img[alt="demo.png"]').evaluate(img => img.decode());
    assert.equal(await attachment(3).getByLabel(/发送文字/).isChecked(), true);
    assert.match(await panel.innerText(), /doc\.txt.*#comment-201/);
  }
  await page.goto(server.url);
  await page.locator('#reference-form summary').click();
  await el('related-issue').fill(origin + '/view/DEMO-77#comment-200');
  await el('read-sources').click();
  await panel.getByText('读取评论').click();
  await panel.getByText(parent.content).waitFor();
  for (const id of [1, 2, 3]) {
    await attachment(id).getByText('读取附件').click();
    await attachment(id).getByLabel(id === 3 ? /发送文字/ : '发送给 AI').check();
  }
  await checkSelection();

  comment.content = '今日上线';
  const related = el('related-issue');
  await related.focus();
  await related.press('End');
  await related.pressSequentially(' DEMO-');
  assert.equal(await panel.isHidden(), true);
  await related.pressSequentially('78');
  await checkSelection();
  await el('related-keys').getByLabel('移除 DEMO-78').click();
  assert.equal(await related.inputValue(), 'DEMO-77#comment-200');
  await checkSelection();
  await related.fill('DEMO-77#comment-200 DEMO-78');
  await send();
  assert.equal(submissions[0].sourceAttachments?.length, 3, '追加票号时丢失了原票附件');
  assert.equal(submissions[0].sourceComments?.[0].id, 200);
  assert.ok(submissions[0].sourceComments[0].digest);
  assert.equal(calls.length, 0, '已预览评论在追加关联票后仍需核对');
  console.log('PASS appending a second ticket preserves selected files and comment checks');
  assert.match(await el('notice').textContent(), /#comment-200 已变更.*刷新关联资料/);
  assert.equal(calls.length, 0);
  await checkSelection();
  await panel.locator('details[data-issue="DEMO-77"]').getByText('刷新关联资料').click();
  await panel.getByText(comment.content).waitFor();
  await send();
  assert.equal(calls.length, 1);
  await checkSelection();
  console.log('PASS changed preview blocked, refreshed selection retained after model failure');

  const background = send();
  await Promise.race([paused.promise, background.then(() => assert.fail('second request did not reach the model'))]);
  await el('new-chat').click();
  await page.waitForFunction(() => !document.querySelector('#related-issue').value);
  release.resolve();
  await background;
  await page.locator('.recent-draft').filter({ hasText: '生成未完成' }).click();
  await attachment(1).getByLabel('发送给 AI').waitFor();
  await checkSelection();
  const pages = attachment(3).locator('select');
  await pages.selectOption('1');
  await attachment(3).getByText(/无文字层/).waitFor();
  await pages.selectOption('0');
  await attachment(3).getByLabel(/发送文字/).waitFor();

  data = 'test edit';
  await send();
  assert.match(await el('notice').textContent(), /附件已变更/);
  assert.equal(calls.length, 2);
  data = 'test text';
  const success = await send();
  assert.equal(success.ok(), true);
  assert.equal(calls.length, 3);
  for (const request of submissions.slice(1)) {
    assert.deepEqual(request.sourceAttachments, submissions[0].sourceAttachments);
    assert.deepEqual(request.sourceComments, submissions[1].sourceComments);
    assert.match(request.sourceAttachments[0].digest, /^[0-9a-f]{64}$/);
  }
  for (const call of calls) {
    assert.deepEqual(call.references.issues.map(item => item.key), ['DEMO-77', 'DEMO-78']);
    assert.match(call.references.material, /今日上线/);
    assert.match(call.references.material, /附件 ID 3，.*DEMO-77#comment-201）\nDownload 42/);
    assert.deepEqual(call.references.sourceImages, [{ id: 2, name: 'demo.png', url: origin + '/view/DEMO-77#comment-201' }]);
    assert.match(call.references.material, /附件 ID 1，.*DEMO-77#comment-201）\ntest text/);
    assert.doesNotMatch(call.references.material, /不选这条评论|暂不上线/);
  }
  assert.equal(await el('source-list').getByText(/doc\.txt/).getAttribute('href'), origin + '/view/DEMO-77#comment-201');
  assert.deepEqual(errors, []);
  console.log('PASS background retry, unchanged digests, changed file blocked and original comment anchor preserved');

  await el('new-chat').click();
  await page.locator('#reference-form summary').click();
  const docs = el('documents');
  for (const [price, allowed] of [[2000, '否'], [1300, '是']]) {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['单价', '是否可下载'], [price, allowed]]);
    XLSX.utils.book_append_sheet(book, sheet, '明细');
    await docs.locator('input[type=file]').setInputFiles({
      name: '需求.xlsx', mimeType: 'application/octet-stream', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
    });
    await docs.getByText(new RegExp(String(price))).waitFor();
    await docs.locator('.doc-preview').last().getByLabel(/发送文字/).check();
  }
  const names = await docs.locator('strong').allTextContents();
  assert.deepEqual(names, ['需求.xlsx', '需求-2.xlsx']);
  await el('request').fill('对比两份文档中的单价和下载规则');
  await send();
  const material = calls.at(-1).references.material;
  assert.deepEqual(submissions.at(-1).documents.map(file => file.name), names);
  assert.match(material, /本地文档 需求\.xlsx · 明细 · A1 至 B2\n[^\n]*\n[^\n]*\nA2 2000\nB2 否/);
  assert.match(material, /本地文档 需求-2\.xlsx · 明细 · A1 至 B2\n[^\n]*\n[^\n]*\nA2 1300\nB2 是/);
  assert.deepEqual(errors, []);
  console.log('PASS same-name workbooks have distinct labels in the preview and model input');
} finally {
  release.resolve();
  await browser?.close();
  await server?.close();
  await rm(root, { recursive: true, force: true });
}
