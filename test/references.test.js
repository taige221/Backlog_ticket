import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentParent, parseIssueKeys, referenceFields, sourceIssues } from '../src/core/references.js';
import { editorDraft } from '../src/core/editor-draft.js';
import { getIssueReference } from '../src/backlog.js';
import { validateDraft } from '../src/core/draft.js';
import { attachmentNames, draftDescriptionForBacklog } from '../src/attachments.js';

const origin = 'https://fixture.backlog.com';
const project = 'EXAMPLE';
const parse = input => parseIssueKeys(input, { origin, project });
const copied = '[EXAMPLE-10001](https://fixture.backlog.com/view/EXAMPLE-10001) 【設計】商品一覧で月別の在庫推移を確認できるようにする';

test('同一批可混合粘贴编号、链接、Markdown 和日文标题，先后顺序不变，按编号去重', () => {
  assert.deepEqual(parse(copied), ['EXAMPLE-10001']);
  assert.deepEqual(parse(copied.replace('【設計】', '[設計] ')), ['EXAMPLE-10001']);
  assert.deepEqual(parse(' example-10002，EXAMPLE-1、' + origin + '/view/EXAMPLE-10002\r\n- ' + copied +
    ' タイトル内の EXAMPLE-9\nEXAMPLE-2; EXAMPLE-3\tEXAMPLE-1'),
  ['EXAMPLE-10002', 'EXAMPLE-1', 'EXAMPLE-10001', 'EXAMPLE-2', 'EXAMPLE-3']);
  assert.deepEqual(parse(copied + '\n[example-42](' + origin + '/view/EXAMPLE-42) 【Backend】差分'), ['EXAMPLE-10001', 'EXAMPLE-42']);
  assert.deepEqual(parseIssueKeys('A_B-4 ' + origin + '/view/demo-5/', { origin }), ['A_B-4', 'DEMO-5']);
});

test('逐张校验粘贴内容，拒绝伪造标题、非本站链接、错项目和超限批次', () => {
  for (const bad of ['EXAMPLE-0', 'EXAMPLE-01', 'EXAMPLE-9007199254740993', '???', 'OTHER-42',
    'https://other.test/view/EXAMPLE-1', origin + '/view/../view/EXAMPLE-1', origin + '/view/EXAMPLE-1?x=1',
    '[EXAMPLE-1](https://other.test/view/EXAMPLE-1) 日文标题', '[EXAMPLE-1](EXAMPLE-1)',
    '[EXAMPLE-1](' + origin + '/view/EXAMPLE-2) 【設計】']) {
    assert.throws(() => parse('EXAMPLE-1\n' + bad), /工单|项目|站点/);
  }
  assert.throws(() => parse('EXAMPLE-1 EXAMPLE-2 EXAMPLE-3 EXAMPLE-4 EXAMPLE-5 EXAMPLE-6'), /最多关联 5/);
  assert.throws(() => parse('；，'), /工单/);
  assert.throws(() => parse('EXAMPLE-1\n'.repeat(1000)), /过长/);
});

test('旧单票读取接口可识别带标题的链接，拒绝在批量输入里擅自选择一张', async () => {
  const config = { backlog: { origin, project } };
  const calls = [];
  const options = { env: { BACKLOG_API_KEY: 'fixture' }, fetchImpl: async url => {
    calls.push(url.pathname);
    return Response.json({ issueKey: 'EXAMPLE-10001', summary: '来自 Backlog 的标题', description: '工单正文' });
  } };
  assert.equal((await getIssueReference(config, copied, options)).summary, '来自 Backlog 的标题');
  await assert.rejects(getIssueReference(config, copied + '\nEXAMPLE-10002', options), /一张/);
  assert.deepEqual(calls, ['/api/v2/issues/EXAMPLE-10001']);
});

const issue = (key, description) => ({ key, url: origin + '/view/' + key, summary: key, description });
const one = issue('EXAMPLE-1', '#image(shared.png)\n#image(one.png)');
const two = issue('EXAMPLE-2', '![image][shared.png]\n#image(two.png)\n#image(x-2.png)');

test('附件出处优先使用上传 ID，多个可能的评论之间不猜测', () => {
  const upload = { id: 301, attachmentIds: [5] };
  const mention = { id: 302, attachmentIds: [5], inferred: true };
  assert.equal(attachmentParent([mention, upload], 5), upload);
  assert.equal(attachmentParent([upload, { ...upload, id: 303 }], 5), undefined);
  assert.equal(attachmentParent([mention, { ...mention, id: 304 }], 5), undefined);
  assert.equal(attachmentParent([upload], 6), undefined);
});

test('同名原票图片保留两个来源，保护本地附件、转义和代码示例，兼容旧稿交付', () => {
  const sourceFiles = [one, two].map(({ key }, i) => ({ key, id: 10 + i, commentId: 30 + i, name: 'only.png', image: true }));
  const references = { issues: [one, two], sourceFiles };
  const link = '（截图见原票 ' + one.url + '#comment-30、' + two.url + '#comment-31）';
  const snippets = ['\\#image(only.png)', '`![image][only.png]`', '~~~', '#image(only.png)', '~~~'];
  const description = ['![image][only.png]', '#image(only.png)', ...snippets].join('\n');
  const expected = [link, link, ...snippets].join('\n');
  const result = { summary: '图片说明', description, unknowns: [] };
  const body = { mode: 'draft', format: 'markdown', language: 'zh-CN', template: '' };
  const online = editorDraft(body, { references });
  assert.equal(online.finish(result).description, expected);
  assert.equal(online.input.sourceFiles, undefined);
  assert.equal(editorDraft(body, { references, localNames: ['only.png'] }).finish(result).description, description);
  assert.equal(draftDescriptionForBacklog({ description, references }, [], 'markdown'), expected);
  assert.equal(draftDescriptionForBacklog({ description: '![image][only.png]', references }, ['only.png'], 'markdown'), '![image][only.png]');
  const draft = { version: 1, ...result, attachments: [], references };
  assert.doesNotThrow(() => validateDraft(draft));
  for (const change of [{ key: 'OTHER-1' }, { id: 0 }, { commentId: -1 }, { name: '../other.png' }, { image: 'yes' }]) {
    assert.throws(() => validateDraft({ ...draft, references: { ...references, sourceFiles: [{ ...sourceFiles[0], ...change }] } }), /原票附件/);
  }
});

test('单张保留旧草稿结构，多张校验每一份快照并拒绝歧义', () => {
  const check = references => validateDraft({ version: 1, summary: '标题', description: '正文', unknowns: [], attachments: [], references });
  assert.deepEqual(referenceFields([one]), { issue: one });
  assert.deepEqual(sourceIssues(check({ issue: one }).references), [one]);
  assert.deepEqual(sourceIssues(check(referenceFields([one, two])).references), [one, two]);
  for (const issues of [[], [one, null], [one, one], [one, { ...two, description: undefined }], 'bad']) {
    assert.throws(() => check({ issues }), /关联工单/);
  }
  assert.throws(() => check({ issue: one, issues: [two] }), /关联工单/);
});

test('不同工单的附件各自指回原票，同名截图保留所有出处，本地附件和代码块保持原样', () => {
  const references = { issues: [one, two] };
  assert.deepEqual(attachmentNames(['x.png', 'x.png'], undefined, two.description), ['x.png', 'x-3.png']);
  assert.deepEqual(attachmentNames(['x.png', 'x.png'], undefined, references), ['x.png', 'x-3.png']);
  const lines = ['#image(one.png)', '#image(two.png)', '#image(shared.png)', '#image(x-2.png)', '~~~', '#image(one.png)', '~~~'];
  const text = draftDescriptionForBacklog({ references, description: lines.join('\n') }, ['x-2.png'], 'backlog');
  assert.deepEqual(text.split('\n'), ['（截图见原票 ' + one.url + '）', '（截图见原票 ' + two.url + '）',
    '（截图见原票 ' + one.url + '、' + two.url + '）', ...lines.slice(3)]);
});
