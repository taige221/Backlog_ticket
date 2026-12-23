import test from 'node:test';
import assert from 'node:assert/strict';
import { availableAttachmentName, parseIssueTargets, targetLines, suggestedLinks } from '../src/core/references.js';
import { checkSelection } from '../src/core/documents.js';
import { loadSources, mergeCommentPage, panelTargets, splitTargets } from '../src/core/source-panel.js';
import { readSource } from '../src/core/backlog-sources.js';
import { sourceMaterial } from '../src/core/editor-draft.js';
import { draftDescriptionForBacklog } from '../src/attachments.js';

const scope = { origin: 'https://fixture.backlog.com', project: 'DEMO' };
const url = scope.origin + '/view/DEMO-42';
const issue = {
  id: 420, projectId: 3, issueKey: 'DEMO-42', attachments: [
    { id: 51, name: 'screen.png', size: 8 }, { id: 52, name: 'screen.png', size: 8 },
    { id: 53, name: 'doc.txt', size: 3 }, { id: 54, name: 'doc.html', size: 1 },
    { id: 55, name: 'huge.png', size: 10 * 1024 * 1024 + 1 },
  ],
};
const input = issue.issueKey;
const comment = { id: 201, issueId: 420, projectId: 3, content: '![image][screen.png]',
  createdUser: { name: 'private' }, changeLog: [{ field: 'attachment', attachmentInfo: { id: 52 } }] };

test('编辑多票输入只保留仍选中的票和评论校验信息，新增评论需单独读取', () => {
  const chosen = { id: 201, digest: 'checked' };
  const first = { key: input, comments: [chosen, { id: 204 }], attachments: issue.attachments };
  const old = [first, { key: 'DEMO-43', comments: [] }];
  const targets = parseIssueTargets('DEMO-44 DEMO-42#comment-201 DEMO-42#comment-203', scope);
  assert.deepEqual(splitTargets(old, targets), {
    retained: [{ ...first, comments: [chosen] }],
    pending: [{ key: 'DEMO-44', commentIds: [] }, { key: input, commentIds: [203] }],
  });
  assert.deepEqual(splitTargets(old, parseIssueTargets(input, scope)), {
    retained: [{ ...first, comments: [] }], pending: [],
  });
  const { retained } = splitTargets(old, targets);
  assert.deepEqual(panelTargets(targets, retained, [{ ...first, comments: [] }]), [
    { key: 'DEMO-44', commentIds: [] }, { key: input, commentIds: [203] },
  ]);
  assert.deepEqual(panelTargets(targets, retained, []), [{ key: 'DEMO-44', commentIds: [] }]);
  assert.equal(first.comments.length, 2);
});

test('同名 PDF 和表格跳过已占编号，忽略大小写及 Unicode 等价写法', () => {
  const taken = [{ name: '仕様書.pdf' }, { name: '仕様書-2.PDF' }, { name: 'café.xls' }];
  assert.equal(availableAttachmentName('仕様書.pdf', taken), '仕様書-3.pdf');
  assert.equal(availableAttachmentName('cafe\u0301.xls', taken), 'cafe\u0301-2.xls');
  assert.equal(availableAttachmentName('仕様書.xlsx', taken), '仕様書.xlsx');
  const long = '表'.repeat(83) + '.xlsx';
  const alias = availableAttachmentName(long, [{ name: long }]);
  assert.match(alias, /-2\.xlsx$/);
  assert.ok(Buffer.byteLength(alias) <= 255);
});

test('同一票的多个评论保留精确锚点，正文只建议同项目本站链接', () => {
  const a = url + '#comment-201', b = url + '#comment-203';
  const rows = parseIssueTargets('DEMO-42 ' + a + '\n[DEMO-42 | 更新 设计](' + b + ') 设计稿\n' + a, scope);
  assert.deepEqual(rows, [{ key: input, commentIds: [201, 203] }]);
  assert.deepEqual(parseIssueTargets(targetLines(rows), scope), rows);
  const bad = [url + '#comment-0', url + '#comment-01', url + '#comment-9007199254740992',
    url + '#comment-1?x', a.replace('DEMO', 'OTHER'), a.replace('fixture', 'outside'), a + '/file'];
  for (const link of bad) assert.throws(() => parseIssueTargets(link, scope));
  assert.throws(() => parseIssueTargets('[DEMO-42#comment-203](' + a + ')', scope), /不一致/);
  assert.throws(() => parseIssueTargets(Array.from({ length: 21 }, (_, i) => url + '#comment-' + (i + 1)).join('\n'), scope), /20/);
  assert.deepEqual(suggestedLinks('[设计](' + a + ') ' + bad.join(' ') + ' ' + a + '、' + b, scope),
    ['DEMO-42#comment-201', 'DEMO-42#comment-203']);
});

test('追加或重贴指定评论时整张票刷新，按 ID 保留选择，失败不覆盖原快照', async () => {
  const before = [{ key: input, description: '旧版', comments: [comment], attachments: issue.attachments }];
  const original = structuredClone(before);
  const calls = [];
  const read = async (key, query) => {
    calls.push(query?.id ?? key);
    if (!query) return { key, description: '新版', attachments: [] };
    if (query.id === 203) throw new Error('missing');
    return { id: query.id, content: '最新 ' + query.id, attachmentIds: [] };
  };
  await assert.rejects(loadSources(before, [{ key: input, commentIds: [202, 203] }], read), /DEMO-42#comment-203/);
  assert.deepEqual(calls, [input, 201, 202, 203]);
  assert.deepEqual(before, original);
  const [next] = await loadSources(before, [{ key: input, commentIds: [202, 201] }], read);
  assert.deepEqual(next.comments.map(row => row.content), ['最新 201', '最新 202']);
  assert.equal(next.description, '新版');
  assert.deepEqual(next.attachments, []);
  const [again] = await loadSources(before, [{ key: input, commentIds: [201] }], read);
  assert.equal(again.comments[0].content, '最新 201');
  assert.deepEqual(before, original);
});

test('评论分页按 ID 更新已选行，保留其他页的选择，清除已失效的附件归属', () => {
  const cached = { key: input, attachments: issue.attachments,
    comments: [{ id: 3, content: '旧版', attachmentIds: [51] }, { id: 2, content: '其他页', attachmentIds: [52] }] };
  const page = { attachments: [], comments: [{ id: 4, content: '未选择', attachmentIds: [] }, { id: 3, content: '新版', attachmentIds: [] }] };
  const updated = mergeCommentPage(cached, page);
  assert.deepEqual(updated.comments, [page.comments[1], { id: 2, content: '其他页', attachmentIds: [], missingAttachmentIds: [52] }]);
  assert.equal(cached.comments[0].content, '旧版');
  assert.deepEqual(cached.comments[1].attachmentIds, [52]);
  assert.deepEqual(updated.attachments, []);
});

test('原附件已删除时不使用同名新文件，空评论仍保留缺失提示', async () => {
  const current = { ...issue, attachments: [issue.attachments[0]] };
  const request = { input, kind: 'comment', id: comment.id };
  const result = await readSource(current, request, () => comment);
  assert.deepEqual(result.attachmentIds, []);
  assert.deepEqual(result.missingAttachmentIds, [52]);
  const list = await readSource(current, { input, kind: 'comments' }, () => [{ ...comment, content: null }]);
  assert.deepEqual(list.comments[0].missingAttachmentIds, [52]);
  assert.match(sourceMaterial('', [{ url, comments: list.comments }]), /附件已删除或不可用/);
});

test('无附件 ID 时只识别唯一文件名的有效图片语法，排除普通引用、转义和代码示例', async () => {
  const current = { ...issue, attachments: [issue.attachments[0]] };
  const ids = async content => (await readSource(current, { input, kind: 'comment', id: comment.id },
    () => ({ ...comment, content, changeLog: [] }))).attachmentIds;
  const tag = '![截图][screen.png]';
  for (const example of ['[note][screen.png]', '`' + tag + '`', '    ' + tag, '\\' + tag,
    '~~~md\n' + tag + '\n~~~', '{code}\n#image(screen.png)\n{/code}', '`#image(screen.png)`']) {
    assert.deepEqual(await ids(example), [], example);
  }
  assert.deepEqual(await ids(tag + ' #image(screen.png)'), [51]);
  assert.deepEqual(await ids('#image(screen.png)'), [51]);
});

test('按评论所属工单、项目和 ID 核对，保留纯附件评论，过滤系统变更并按原始游标翻页', async () => {
  const request = { input, kind: 'comment', id: comment.id };
  const result = await readSource(issue, request, async path => {
    assert.equal(path, 'issues/DEMO-42/comments/201');
    return comment;
  });
  assert.deepEqual(result, { id: 201, attachmentIds: [52], content: comment.content });
  for (const patch of [{ issueId: 5 }, { projectId: 6 }, { id: 202 }, { content: null, changeLog: [] }]) {
    await assert.rejects(readSource(issue, request, async () => ({ ...comment, ...patch })));
  }
  const page = await readSource(issue, { input, kind: 'comments' }, async () =>
    Array.from({ length: 20 }, (_, i) => ({ ...comment, id: 201 - i, content: null, ...(i && { changeLog: [] }) })));
  assert.equal(page.comments.length, 1);
  assert.equal(page.before, 182);
  const last = await readSource(issue, { input, kind: 'comments', id: page.before }, async path => {
    assert.match(path, /count=20&maxId=182$/);
    return [{ ...comment, id: 181, changeLog: [] }];
  });
  assert.equal(last.before, undefined);
  assert.deepEqual(last.comments[0].attachmentIds, []);
});

test('原票图片标记指回指定评论，补充资料超限提示精简', () => {
  const item = { key: input, url, description: '原票', comments: [comment] };
  const material = sourceMaterial('资料', [item]);
  assert.ok(material.includes(url + '#comment-201'));
  assert.doesNotMatch(material, /!\[image\]|private/);
  assert.throws(() => sourceMaterial('a'.repeat(40_000), [item]), /40000/);
  assert.equal(draftDescriptionForBacklog({ references: { issue: item }, description: comment.content }, [], 'markdown'),
    '（截图见原票 ' + url + '#comment-201）');
});

test('只下载清单内允许的附件，校验实际长度、文件头和文本编码', async () => {
  const get = (id, value) => readSource(issue, { input, kind: 'attachment', id }, null, async path => {
    assert.equal(path, 'issues/DEMO-42/attachments/' + id);
    assert.ok([51, 53].includes(id));
    return new Response(value);
  });
  for (const id of [54, 55, 99, '../', '53', 0]) await assert.rejects(get(id, 'x'), { status: 400 });
  for (const data of ['xx', 'xxxx']) await assert.rejects(get(53, data), { status: 413 });
  for (const data of [Buffer.from([255, 234, 255]), 'a\0c']) await assert.rejects(get(53, data), { status: 400 });
  await assert.rejects(get(51, '<script>'), { status: 400 });
  assert.equal((await get(53, '文')).type, 'text/plain');
});

test('文档预览按文件名及内容校验，超限文件不会下载', async () => {
  const get = (name, size, bytes) => readSource({ ...issue, attachments: [{ id: 60, name, size }] },
    { input, kind: 'attachment', id: 60 }, null, async () => new Response(bytes));
  for (const [name, bytes, type] of [
    ['仕様.PDF', '%PDF-1.7', 'application/pdf'],
    ['数据.xlsx', Uint8Array.of(80, 75, 3, 4), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['旧表.XLS', Uint8Array.of(208, 207, 17, 224, 161, 177, 26, 225), 'application/vnd.ms-excel'],
  ]) {
    const result = await get(name, bytes.length, bytes);
    assert.equal(result.type, type);
    await assert.rejects(get(name, 4, 'text'), /扩展名/);
    await assert.rejects(get(name, 10 * 1024 * 1024 + 1), /过大/);
  }
  const file = { name: 'scan.pdf', size: 6, parts: [{ dataUrl: 'image' }] };
  assert.throws(() => checkSelection([{ ...file, parts: Array(6).fill(file.parts[0]) }]), /最多 5 张/);
  assert.throws(() => checkSelection([file, { size: 10 * 1024 * 1024 }]), /10 MiB/);
  assert.throws(() => checkSelection([{ ...file, parts: [{ text: '字'.repeat(40001) }] }]), /40000/);
});
