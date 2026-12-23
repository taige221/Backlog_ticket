// One short-lived worker per workbook. No macros, formula evaluation or external data fetching.
importScripts('/reader/fflate.js', '/reader/xlsx.js');

const limit = 40 * 1024 * 1024;
function unpack(data) {
  let total = 0, count = 0;
  const parts = fflate.unzipSync(data, { filter(entry) {
    total += entry.originalSize;
    if (++count > 2500 || total > limit || entry.originalSize > 20 * 1024 * 1024) {
      throw new RangeError();
    }
    return !entry.name.endsWith('/');
  } });
  if (!parts['xl/workbook.xml'] || !parts['[Content_Types].xml']) throw new Error();
  return parts;
}

self.onmessage = event => {
  try {
    const { data, modern } = event.data;
    const zip = modern ? unpack(data) : null;
    // Read the bounded archive, including only the entries checked above.
    const book = XLSX.read(zip ? fflate.zipSync(zip, { level: 0 }) : data, {
      type: 'array', cellHTML: false, cellStyles: true, bookVBA: false, bookDeps: false,
    });
    if (!book.SheetNames.length || book.SheetNames.length > 150) throw new RangeError();
    let count = 0, chars = 0;
    const sheets = [];
    for (const [index, name] of book.SheetNames.entries()) {
      if (book.Workbook?.Sheets?.[index]?.Hidden) continue;
      const sheet = book.Sheets[name];
      if (!sheet) continue;
      const cells = {};
      for (const address of Object.keys(sheet)) {
        if (!/^[A-Z]{1,3}[1-9]\d*$/.test(address)) continue;
        const { r, c } = XLSX.utils.decode_cell(address);
        if (sheet['!rows']?.[r]?.hidden || sheet['!cols']?.[c]?.hidden) continue;
        const cell = sheet[address];
        const value = cell.v == null && cell.f ? '公式无缓存值 =' + cell.f : XLSX.utils.format_cell(cell);
        if (!value) continue;
        chars += value.length;
        if (++count > 150000 || chars > 2000000) throw new RangeError();
        cells[address] = value;
      }
      sheets.push({ name, index, cells });
    }
    const parts = {};
    if (zip) for (const [path, bytes] of Object.entries(zip)) {
      if (/^xl\/(?:worksheets|chartsheets)\/[^/]+\.xml$/.test(path)) parts[path] = true;
      if (/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|(?:worksheets|chartsheets)\/_rels\/[^/]+\.rels|drawings\/(?:_rels\/)?[^/]+|(?:drawings\/)?charts\/[^/]+\.xml|media\/[^/]+)$/.test(path)) {
        parts[path] = bytes;
      }
    }
    self.postMessage({ sheets, parts });
  } catch (error) {
    self.postMessage({ error: error instanceof RangeError ? '表格过大，请拆分工作簿后再试。' :
      '无法读取 Excel，请确认文件完整、未加密且格式正确。' });
  }
};
