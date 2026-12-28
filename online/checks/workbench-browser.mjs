// Run through the real online entry point with isolated Backlog and model fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withBrowser, reopenDraft } from './browser-fixture.mjs';

const shot = name => ({ name, mimeType: 'image/png', buffer: Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });

// A visible element can still be a whole screen below the fold. Check before
// interacting with it, since Playwright would otherwise scroll automatically.
const inView = item => item.evaluate(el => {
  const box = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
});

test('organize sends the manual body, with or without a title, and waits for approval', () =>
  withBrowser({}, async ({ f, p, L, val, ready, saved }) => {
    const original = '按部门导出 CSV 时，日期比页面早一天。';
    const compare = p.getByRole('dialog', { name: '查看变更' });
    const calls = f.provider.modelCalls;
    const prompt = () => JSON.parse(calls.at(-1).messages[1].content[0].text);
    await L('draft-body').fill(original);
    await L('organize-ticket').click();
    assert.equal(calls.length, 0);
    assert.match(await L('send-scope').innerText(), /正文/);
    await L('generate').click();
    await compare.waitFor();
    assert.equal(prompt().report, original);
    assert.equal(await val('draft-body'), original);
    await compare.getByText('取消', { exact: true }).click();
    await ready();
    assert.equal(await val('draft-title'), '');
    assert.equal(await val('draft-body'), original);

    await L('instruction').fill('保留日期示例');
    await L('generate').click();
    await compare.waitFor();
    assert.match(prompt().report, /保留日期示例/);
    assert.ok(prompt().report.includes(original));
    await compare.getByText('取消', { exact: true }).click();
    await ready();
    await L('instruction').fill('');
    await L('back-ticket').click();
    await L('draft-title').fill('日期偏移');
    await L('jump-material').click();
    await L('material').fill('按东京时区核对。');
    await L('back-ticket').click();
    await L('file-input').setInputFiles(shot('date.png'));
    await L('organize-ticket').click();
    await L('generate').click();
    await compare.waitFor();
    assert.deepEqual(calls.map(call => call.model), ['sample/text', 'sample/text', 'sample/vision', 'sample/text']);
    assert.equal(prompt().previousDraft.description, original);
    assert.equal(prompt().previousDraft.summary, '日期偏移');
    assert.match(prompt().references.material, /东京时区/);
    assert.match(JSON.stringify(prompt().images), /date.png/);
    await compare.getByText('应用所选变更').click();
    await saved();
    assert.equal(await val('draft-body'), '导出文件中只有表头。');
    await L('version').selectOption({ index: 2 });
    await ready();
    assert.equal(await val('draft-body'), original);
  }));

test('organizing a reopened draft respects the choice to leave old sources out', () =>
  withBrowser({}, async ({ f, p, L, ready, saved, val }) => {
    await L('draft-title').fill('未导出明细');
    await L('draft-body').fill('只导出了表头');
    await L('request').fill('先前的描述');
    await L('related').fill('A-42');
    await L('jump-material').click();
    await L('material').fill('先前的补充资料');
    await saved();
    await p.reload();
    await ready();
    await L('organize-ticket').click();
    assert.equal(await L('reuse').isChecked(), false);
    await L('instruction').fill('保留复现步骤');
    await L('generate').click();
    const compare = p.getByRole('dialog', { name: '查看变更' });
    await compare.waitFor();
    const text = f.provider.modelCalls.at(-1).messages[1].content[0].text;
    assert.equal(JSON.parse(text).previousDraft.description, '只导出了表头');
    assert.equal(JSON.parse(text).report, '保留复现步骤');
    assert.doesNotMatch(text, /先前的|A-42/);
    assert.equal(f.provider.calls.includes('issue'), false);
    await compare.getByText('取消', { exact: true }).click();
    await ready();
    assert.equal(await val('draft-body'), '只导出了表头');
    assert.equal(await val('material'), '先前的补充资料');
  }));

test('source-only drafts open at the saved content on desktop and mobile', () =>
  withBrowser({ chat: true, create: true }, async ({ p, L, go, val, saved }) => {
    await L('chat-direct').click();
    await L('request').fill('导出内容为空');
    await saved();
    const id = await val('draft-picker');
    await L('open-chat').click();
    await reopenDraft(p, id);
    assert.equal(await val('request'), '导出内容为空');
    assert.ok(await inView(L('request')));
    await go('new-draft');
    await L('related').fill('A-42');
    await go('read-reference');
    await saved();
    const related = await val('draft-picker');
    assert.match(await L('draft-picker').locator('option:checked').innerText(), /A-42/);
    await L('open-chat').click();
    await p.setViewportSize({ width: 390, height: 844 });
    await reopenDraft(p, related);
    assert.ok(await inView(L('reference-count')));
    await L('back-ticket').click();
    assert.match(await L('jump-related').innerText(), /1/);
    await go('new-draft');
    await L('jump-material').click();
    await L('material').fill('补充说明');
    await saved();
    await p.reload();
    await L('editor[aria-busy="false"]').waitFor();
    assert.ok(await inView(L('material')));
    assert.equal(await val('material'), '补充说明');
    assert.match(await L('draft-picker').locator('option:checked').innerText(), /补充说明/);
    await L('back-ticket').click();
    assert.match(await L('jump-material').innerText(), /已填|✓/);
    await L('draft-body').fill('正式正文');
    await saved();
    await p.reload();
    await L('editor[aria-busy="false"]').waitFor();
    assert.ok(await inView(L('draft-body')));
  }));

test('dropping a document reveals its card, confirms the count and leaves sending opt-in', () =>
  withBrowser({}, async ({ f, L, ready }) => {
    await L('draft-body').evaluate(el => {
      const dataTransfer = new DataTransfer();
      for (const name of ['范围.md', '说明.txt']) dataTransfer.items.add(new File(['导出条件'], name, { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    const card = L('documents').getByText('范围.md', { exact: true });
    await card.waitFor();
    await ready();
    assert.ok(await inView(card));
    assert.match(await L('feedback-text').innerText(), /已读取.*2.*份/);
    assert.equal(await L('documents').locator('input:checked').count(), 0);
    assert.equal(f.provider.modelCalls.length, 0);
  }));

test('image preview switches independently control AI and original upload per image', () =>
  withBrowser({ create: true }, async ({ f, p, L, ready, saved }) => {
    await L('draft-title').fill('截图选择');
    await L('draft-body').fill('导出时缺少数据。');
    await L('file-input').setInputFiles([shot('first.png'), shot('second.png')]);
    const viewer = p.locator('dialog.shot-viewer[open]');
    const ai = viewer.getByRole('checkbox', { name: '供 AI 参考' });
    const upload = viewer.getByRole('checkbox', { name: '将原图附到 Backlog' });
    const thumbs = L('ticket-images').locator('[data-picture]');
    await thumbs.first().click();
    await viewer.waitFor();
    assert.equal(await ai.count(), 1);
    assert.ok(await ai.isChecked() && await upload.isChecked());
    await ai.uncheck();
    assert.ok(await ai.evaluate(el => document.activeElement === el));
    assert.ok(await upload.isChecked());
    await viewer.getByLabel('当前截图').selectOption('1');
    assert.ok(await ai.isChecked());
    await upload.uncheck();
    assert.ok(await ai.isChecked());
    await viewer.getByRole('button', { name: '对比两张' }).click();
    assert.deepEqual(await ai.evaluateAll(boxes => boxes.map(box => box.checked)), [true, false]);
    assert.deepEqual(await upload.evaluateAll(boxes => boxes.map(box => box.checked)), [false, true]);
    await p.keyboard.press('Escape');
    await saved();
    assert.equal(await L('files').locator('input[data-file]:checked').getAttribute('data-file'), 'second.png');
    assert.equal(await L('submission-files').locator('input:checked').count(), 1);
    assert.match(await thumbs.first().innerText(), /随票|Backlog/);
    assert.match(await thumbs.last().innerText(), /AI/);
    await p.setViewportSize({ width: 390, height: 844 });
    await thumbs.last().click();
    assert.ok(await inView(ai) && await inView(upload));
    assert.equal(await upload.isChecked(), false);
    await p.keyboard.press('Escape');
    await L('submit-preview').click();
    await L('submission-dialog').waitFor();
    assert.match(await L('submission-attachments').innerText(), /first.png/);
    assert.doesNotMatch(await L('submission-attachments').innerText(), /second.png/);
    await L('dismiss-submit').click();
    await ready();
    assert.equal(f.provider.modelCalls.length, 0);
    assert.equal(f.provider.calls.includes('upload'), false);
    assert.equal(f.provider.calls.includes('create'), false);
    await L('organize-ticket').click();
    await L('generate').click();
    const compare = p.getByRole('dialog', { name: '查看变更' });
    await compare.waitFor();
    const prompt = JSON.parse(f.provider.modelCalls.at(-1).messages[1].content[0].text);
    assert.deepEqual(prompt.images.map(image => image.name), ['second.png']);
    await compare.getByText('取消', { exact: true }).click();
    await ready();
  }));

test('source gallery preview respects projects without permission to create issues', () =>
  withBrowser({ create: false }, async ({ p, L }) => {
    await L('file-input').setInputFiles(shot('only.png'));
    await L('files').getByRole('button', { name: '放大图 1' }).click();
    const viewer = p.locator('dialog.shot-viewer[open]');
    await viewer.getByLabel('供 AI 参考').uncheck();
    assert.equal(await viewer.getByLabel('将原图附到 Backlog').count(), 0);
    await p.keyboard.press('Escape');
    assert.match(await L('ticket-images').innerText(), /仅本机/);
    await L('files').locator('[data-file]').check();
    assert.match(await L('ticket-images').innerText(), /AI/);
  }));

test('Markdown formatting participates in native undo, redo and autosave', () =>
  withBrowser({}, async ({ p, L, val, saved, ready }) => {
    const original = '导出订单失败';
    await L('draft-body').click();
    await p.keyboard.insertText(original);
    await L('draft-body').selectText();
    await p.locator('[data-format="bold"]').click();
    assert.equal(await val('draft-body'), '**' + original + '**');
    await p.keyboard.press('ControlOrMeta+z');
    assert.equal(await val('draft-body'), original);
    await p.keyboard.press('ControlOrMeta+Shift+z');
    assert.equal(await val('draft-body'), '**' + original + '**');
    await p.keyboard.press('ControlOrMeta+z');
    await saved();
    await p.reload();
    await ready();
    assert.equal(await val('draft-body'), original);
  }));
