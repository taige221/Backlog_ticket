// The model can refer to this call's index only. Display text and URLs always
// come from the workbench, never from a generated reference or suggestion.
export function evidenceSources({ images = [], issues = [], material = '', sourceImages = [] }) {
  const sources = [];
  for (const [i, image] of images.entries()) {
    if (image.sentToModel === false && !image.text) continue;
    sources.push({ id: 'image:' + image.name, label: '图 ' + (i + 1) + ' · ' + image.name, image: true,
      text: image.text || image.note || '' });
  }
  for (const { key, summary, description, url } of issues) {
    sources.push({ id: 'issue:' + key, label: key, text: summary + '\n' + description, url });
  }
  const used = new Set();
  function append(id, label, text, url) {
    let unique = id;
    for (let i = 2; used.has(unique); i++) unique = id + ':' + i;
    used.add(unique);
    sources.push({ id: unique, label, text, ...(url && { url }) });
  }
  // Keep the existing references.material protocol, including older workbench clients.
  for (const block of (material || '').split(/\n\n(?=原票评论 |原票附件 |本地文档 )/)) {
    if (!block.trim()) continue;
    const first = block.split('\n', 1)[0];
    const comment = /^原票评论 https?:\/\/\S+\/view\/([\w-]+)#comment-(\d+)/.exec(first);
    const attachment = /^原票附件 .*（附件 ID (\d+)，.*\/view\/([\w-]+)/.exec(first);
    const local = first.startsWith('本地文档 ');
    if (comment) append('comment:' + comment[2], comment[1] + ' · 评论 #' + comment[2], block);
    else if (attachment) append('file:' + attachment[1], first.split('（附件 ID')[0].slice(0, 110), block);
    else if (local) append('doc:' + first.slice(5, 285), first.slice(5, 130), block);
    else append('material', '补充资料', block);
  }
  for (const file of sourceImages) append('source:' + (file.id || file.name), file.name, file.name, file.url);
  return sources;
}

// A malformed optional annotation must not make an otherwise usable ticket fail.
export function reviewRows(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  for (const row of value.slice(0, 48)) {
    if (typeof row?.anchor !== 'string' || !row.anchor.trim() || row.anchor.length > 600) continue;
    const ids = Array.isArray(row.ids) ? [...new Set(row.ids.filter(id => typeof id === 'string' && id.length <= 300))].slice(0, 15) : [];
    const item = { anchor: row.anchor, ids };
    if (typeof row.question === 'string' && row.question.trim() && row.question.length <= 1000) {
      item.question = row.question.trim();
      if (typeof row.suggestion === 'string' && row.suggestion.trim() && row.suggestion.length <= 1500) {
        item.suggestion = row.suggestion.trim();
      }
    }
    if (ids.length || item.question) rows.push(item);
  }
  return rows;
}

export function filterReview(review, sources) {
  const ids = new Set(sources.map(item => item.id));
  return reviewRows(review).map(row => ({ ...row, ids: row.ids.filter(id => ids.has(id)) }))
    .filter(row => row.ids.length || row.question);
}

function tables(text, preferred = new Set()) {
  const result = [];
  let table;
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) { table = null; continue; }
    const fields = line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim().replace(/^`|`$/g, ''));
    if (!table) {
      // Column order is independent of the contract. Prefer the named query
      // field, then non-group identifiers, even when procedureId comes last.
      const candidates = fields.map((_, i) => i).filter(i =>
        /^[a-zA-Z]\w*(?:Id|Kbn|Code|Type|_ID|_CODE)$/.test(fields[i]));
      const category = /^(?:(?:procedure|category|group)(?:Id|Code)|大类|分類|种类|手续类型|手続き種別)$/i;
      const value = candidates.find(i => preferred.has(fields[i])) ??
        candidates.find(i => !category.test(fields[i])) ?? candidates[0];
      if (value === undefined) continue;
      let group = fields.findIndex((s, i) => i !== value && category.test(s));
      if (group < 0) group = fields.findIndex((s, i) => i !== value && /(?:Id|大类|分類|种类)$/.test(s));
      const label = fields.findIndex((s, i) => i !== value && i !== group &&
        (/^(?:label|name|displayName)$/i.test(s) || !/^[\w-]+$/.test(s)));
      table = { value, group, label, field: fields[value], rows: [] };
      result.push(table);
    } else if (/^[A-Z][A-Z0-9_]+$/.test(fields[table.value] || '')) {
      table.rows.push({ value: fields[table.value], group: fields[table.group], label: fields[table.label] });
    }
  }
  return result.filter(item => item.rows.length);
}

function expectedCount(issues) {
  for (const { description = '' } of issues) {
    const match = /(?:^|[^\d])(\d{1,3})\s*(?:个|项|件の|つの)?\s*(?:书类)?(?:选项|選択肢|枚举)(?:的|の)?(?:对应关系|对照|映射|一覧|対応|表)/.exec(description);
    if (match) return Number(match[1]);
  }
}

function contractFields(issues) {
  const keys = new Set();
  for (const { description = '' } of issues) {
    for (const match of description.matchAll(/(?:独立\s*(?:query|查询)\s*参数|必填查询参数|独立(?:した)?クエリパラメータ)[\s`「:：]*([a-zA-Z]\w*)/gi)) {
      if (!/^(?:filter|query|parameter)$/i.test(match[1])) keys.add(match[1]);
    }
  }
  return keys;
}

// An obsolete field can still be named in the new specification to explain the migration.
export function deprecatedFields(description = '') {
  const fields = new Set();
  for (const sentence of description.split(/[\n。；！？]/)) {
    if (!/(?:不再|旧方案|此前方案|废弃|不要使用|已改为|廃止|旧仕様|使用しない)/.test(sentence)) continue;
    for (const key of sentence.match(/[a-zA-Z]\w*/g) || []) fields.add(key);
  }
  return fields;
}

export function contractConflicts({ issues = [], material = '' }) {
  const fields = contractFields(issues);
  const conflicts = [];
  const deprecated = new Set(issues.flatMap(issue => [...deprecatedFields(issue.description)]));
  const count = expectedCount(issues);
  const documents = tables(material, fields);
  for (const table of documents) {
    if (fields.size && !fields.has(table.field) && deprecated.has(table.field)) {
      const rows = documents.filter(t => t.field === table.field).flatMap(t => t.rows);
      const different = count && count !== rows.length ? '（原票 ' + count + ' 项，文档 ' + rows.length + ' 行）' : '';
      conflicts.push('关联票要求独立查询参数 ' + [...fields].join('、') + '，补充资料的对照表仍使用 ' +
        table.field + different + '。请核对接口和文档版本。');
    }
  }
  return [...new Set(conflicts)];
}

export function contractWarnings({ issues = [], material = '', description }) {
  const warnings = contractConflicts({ issues, material });
  const original = issues.map(item => item.description).join('\n');
  const evidence = original + '\n' + material;
  const fields = contractFields(issues);
  const expected = tables(evidence, fields);
  const count = expectedCount(issues);
  const known = new Set(expected.flatMap(t => t.rows.map(row => row.value)));
  if (count && known.size < count && /(?:\.md\b|文档|文件)/i.test(original)) {
    warnings.push('关联票提到 ' + count + ' 个选项，尚未找到完整对照表。可粘贴表格或勾选接口文档。');
  }
  if (typeof description !== 'string') return warnings;
  const actual = tables(description, new Set([...fields, ...expected.map(table => table.field)]));
  for (const entry of actual) {
    if (fields.has(entry.field) && !expected.some(table => table.field === entry.field)) {
      const unsupported = entry.rows.filter(row => !evidence.includes(row.value));
      if (unsupported.length) warnings.push(entry.field + ' 包含未在资料中找到的值，请先核对 ' +
        unsupported.slice(0, 3).map(row => row.value).join('、'));
    }
  }
  for (const field of new Set(expected.map(table => table.field))) {
    const rows = expected.filter(t => t.field === field).flatMap(t => t.rows);
    const output = actual.filter(t => t.field === field).flatMap(t => t.rows);
    const byValue = new Map(rows.map(row => [row.value, row]));
    const values = new Set(output.map(item => item.value));
    const words = new Set(description.match(/[A-Za-z0-9_]+/g));
    const missing = [...byValue.keys()].filter(value => !(output.length ? values : words).has(value));
    if (missing.length) warnings.push(field + ' 对照待补 ' + missing.length + ' 项，例如 ' + missing.slice(0, 3).join('、'));
    const suspicious = new Set(), seen = new Set();
    for (const item of output) {
      const row = byValue.get(item.value);
      if (!row || seen.has(item.value) ||
          (row.group && row.group !== item.group) ||
          (row.label && row.label !== item.label)) {
        suspicious.add(item.value);
      }
      seen.add(item.value);
    }
    if (suspicious.size) warnings.push(field + ' 的值、名称、归属或重复项待核对。请检查 ' + [...suspicious].slice(0, 5).join('、'));
  }
  return warnings;
}
