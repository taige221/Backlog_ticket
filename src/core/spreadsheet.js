// Only follow workbook relationships inside the archive. Never load external links.
const elements = (node, name) => [...(node?.getElementsByTagNameNS('*', name) || [])];
const first = (node, name) => elements(node, name)[0];
const value = (node, name) => first(node, name)?.textContent || '';
function xml(bytes) {
  if (!bytes || bytes.length > 4 * 1024 * 1024) return;
  const text = new TextDecoder().decode(bytes);
  if (/<!DOCTYPE/i.test(text)) return;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (!first(doc, 'parsererror')) return doc;
}

function relationships(parts, path) {
  const directory = path.slice(0, path.lastIndexOf('/') + 1);
  const rels = xml(parts[directory + '_rels/' + path.slice(directory.length) + '.rels']);
  const results = new Map();
  for (const rel of elements(rels, 'Relationship')) {
    const target = rel.getAttribute('Target');
    if (!target || rel.getAttribute('TargetMode') === 'External' || /^([a-z]+:|\/\/)/i.test(target)) continue;
    const resolved = new URL(target, 'https://workbook.invalid/' + directory).pathname.slice(1);
    if (Object.hasOwn(parts, resolved)) results.set(rel.getAttribute('Id'), resolved);
  }
  return results;
}

// Prefer the chart's displayed data. Some exporters only store a cell range, without a cache.
function points(node, sheet) {
  const cache = elements(node, 'pt');
  if (cache.length) return cache.map(pt => (Number(pt.getAttribute('idx')) + 1) + '=' + value(pt, 'v')).join('，');
  const formula = value(node, 'f');
  if (!formula) return value(node, 'v');
  const range = /^(.+)!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/.exec(formula);
  if (range && Number(range[3]) <= 1048576 && range[1].replace(/^'|'$/g, '').replaceAll("''", "'") === sheet.name &&
      (!range[4] || range[4] === range[2]) && Number(range[5] || range[3]) - Number(range[3]) < 10000) {
    const data = [];
    for (let i = Number(range[3]); i <= Number(range[5] || range[3]); i++) {
      data.push((i - Number(range[3]) + 1) + '=' + (sheet.cells[range[2] + i] ?? ''));
    }
    return data.join('，');
  }
  return '仅有引用 ' + formula;
}

function chartData(doc, sheet) {
  const lines = [];
  for (const title of elements(doc, 'title')) {
    const text = elements(title, 't').map(t => t.textContent).join('') || value(title, 'v');
    if (text) lines.push('标题或轴名 ' + text);
  }
  for (const series of elements(doc, 'ser')) {
    lines.push('图表类型 ' + series.parentNode.localName);
    for (const [tag, label] of Object.entries({ tx: '系列', cat: '类别', val: '数值', xVal: 'X', yVal: 'Y', bubbleSize: '气泡大小' })) {
      const data = points(first(series, tag), sheet);
      if (data) lines.push(label + ' ' + data);
    }
    if (lines.join('\n').length > 100000) throw new Error('图表过大，请精简数据后再试。');
  }
  return lines.join('\n');
}

function drawingItems(parts, path, sheet, items, warnings) {
  if (!path) return;
  for (const drawing of relationships(parts, path).values()) {
    if (!/^xl\/drawings\/[^/]+\.xml$/.test(drawing)) continue;
    const related = relationships(parts, drawing);
    const doc = xml(parts[drawing]);
    if (!doc) { warnings.add('部分绘图无法读取。'); continue; }
    for (const anchor of doc.documentElement.children) {
      const picture = first(anchor, 'blip');
      const chart = first(anchor, 'chart');
      if (!picture && !chart) continue;
      const id = [...(picture || chart).attributes].find(a => a.localName === (picture ? 'embed' : 'id'))?.value;
      const file = related.get(id);
      const bytes = parts[file];
      const from = first(anchor, 'from');
      const position = from ? ' · 第 ' + (Number(value(from, 'row')) + 1) + ' 行' : '';
      const label = sheet.name + position + ' · ' + (picture ? '图片' : '图表') + ' ' + (items.length + 1);
      if (picture && bytes && bytes.length < 10 * 1024 * 1024) {
        const type = bytes[0] === 137 && bytes[1] === 80 ? 'image/png' :
          bytes[0] === 255 && bytes[1] === 216 ? 'image/jpeg' :
          bytes[0] === 82 && bytes[8] === 87 ? 'image/webp' : '';
        if (type) { items.push({ label, blob: new Blob([bytes], { type }) }); continue; }
      } else if (chart && bytes) {
        const text = chartData(xml(bytes), sheet);
        if (text) { items.push({ label, text }); continue; }
      }
      warnings.add('有图片或图表无法读取，外部链接不会自动访问。');
    }
  }
}

function workbook(data, modern) {
  const worker = new Worker('/reader/excel.js');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('表格解析超时，请拆分文档。')), 25000);
    worker.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = () => { clearTimeout(timer); reject(new Error('无法启动 Excel 读取器。')); };
    worker.postMessage({ data, modern }, [data.buffer]);
  }).finally(() => worker.terminate());
}

export async function spreadsheet(data, modern) {
  const { sheets, parts } = await workbook(data, modern);
  const items = [], warnings = new Set();
  const tabs = elements(xml(parts['xl/workbook.xml']), 'sheet');
  const paths = relationships(parts, 'xl/workbook.xml');
  if (!modern) warnings.add('旧版 XLS 只读单元格，读取图片和图表请另存为 XLSX。');
  for (const sheet of sheets) {
    let lines = [], size = 0;
    function flush() {
      if (!lines.length) return;
      const label = sheet.name + ' · ' + lines[0].address + ' 至 ' + lines.at(-1).address;
      items.push({ label, text: lines.map(({ address, text }) => address + ' ' + text).join('\n') });
      lines = [];
      size = 0;
    }
    for (const [address, text] of Object.entries(sheet.cells)) {
      if (size + address.length + text.length > 12000) flush();
      lines.push({ address, text });
      size += address.length + text.length + 2;
    }
    flush();
    const id = [...(tabs[sheet.index]?.attributes || [])].find(attr => attr.localName === 'id')?.value;
    drawingItems(parts, paths.get(id), sheet, items, warnings);
    if (items.length > 500) throw new Error('工作簿内容过多，请拆分后再试。');
  }
  if (!items.length) throw new Error('没有可读取的可见单元格、图片或图表。');
  return { items, warning: [...warnings].join('') };
}
