import { checkSelection } from '../../src/core/documents.js';
import { categorySummary } from '../../src/core/fields.js';
import { sourceMaterial } from '../../src/core/editor-draft.js';
import { issueList } from '../../src/core/references.js';
import { contractConflicts } from '../../src/core/evidence.js';

export function categorySuggestions(fields, titleLimit) {
  // Keep project IDs local. Ambiguous names cannot be mapped back to a single option.
  const categories = new Map();
  for (const { name, id } of fields.categories) {
    if (name.length <= 255) categories.set(name, categories.has(name) ? null : String(id));
  }
  const categoryOptions = [...categories.keys()].filter(name => categories.get(name));

  function suggestedCategory(result) {
    if (!categories.get(result.category)) return;
    const label = /^\s*【([^】]+)】/.exec(result.summary)?.[1];
    const old = label && categoryOptions.find(name => name.toLowerCase() === label.toLowerCase());
    const summary = categorySummary(result.summary, result.category, old);
    if (summary.length <= titleLimit && summary !== '【' + result.category + '】') {
      result.summary = summary;
      return categories.get(result.category);
    }
  }
  return { categoryOptions, suggestedCategory };
}

export function prepareEvidence(input, { sourceFiles, documents, shots, references, sendOriginal, previous,
  raw, material, direct, bodyAsReport }) {
  const { mode } = input;
  const initial = mode === 'draft';
  const evidence = [...sourceFiles, ...documents];
  checkSelection(evidence, shots);
  const selections = evidence.flatMap(file => file.parts ? file.parts.map(part => ({
    name: file.name + ' · ' + part.label, id: file.id, url: file.url, image: !!part.dataUrl,
    text: part.text, dataUrl: part.dataUrl, part,
  })) : [file]);
  // Workers receive recognition text in separate requests, never the original files.
  const sizes = [...shots, ...sourceFiles.filter(file => file.image)].map(file => file.size);
  const pages = selections.filter(file => file.part && file.image).length;
  if (sizes.length || pages) input.visuals = { sizes, pages };
  if (!initial) input.previous = previous;
  if (sendOriginal) {
    const tickets = references.map(({ key, url, summary, description }) => ({ key, url, summary, description }));
    if (tickets.length) input.reference = tickets.length === 1 ? tickets[0] : tickets;
    if (initial && !bodyAsReport && direct && raw.includes('#comment-')) input.request = '';
    const description = (!initial || (bodyAsReport && !direct)) && raw;
    input.material = sourceMaterial([description, material].filter(Boolean).join('\n\n'), references,
      selections.filter(file => !file.image));
  }
  if (!input.request && !input.material && !input.reference && !shots.length && !selections.length &&
      (mode === 'draft' || mode === 'revise')) {
    throw new Error(initial ? '请填写描述、关联工单或勾选截图。' : '请填写修改要求或勾选补充资料。');
  }
  const conflict = contractConflicts({ issues: issueList(input.reference), material: input.material });
  return { selections, evidence, conflict };
}

export async function recognizeEvidence(input, { api, options, analyzed, selections, shots, annotations, notify, onFailure }) {
  const task = options.signal;
  // Identity, not a filename, is the retry key. All cache entries stay in
  // memory for just this editor / attempt. Never merge unchecked results.
  const recognize = async (key, name, makeFile) => {
    task.throwIfAborted();
    if (analyzed.has(key)) return analyzed.get(key);
    try {
      const result = await api.analyze(makeFile(), options);
      task.throwIfAborted();
      analyzed.set(key, result.text);
      return result.text;
    } catch (error) {
      if (error.preflight || error.status === 429 || error.code === 'STOP_UNCONFIRMED') throw error;
      task.throwIfAborted();
      onFailure({ key, name });
      throw new Error('未能读取「' + name + '」。' + error.message + ' 可取消勾选后继续。');
    }
  };
  for (const file of selections.filter(file => file.image)) {
    notify('正在识别「' + file.name + '」…');
    const text = await recognize(file.part || file.blob, file.name, () => file.dataUrl ?
      new File([Uint8Array.from(atob(file.dataUrl.split(',')[1]), c => c.charCodeAt(0))],
        'document.jpg', { type: 'image/jpeg' }) : new File([file.blob], file.name, { type: file.blob.type }));
    input.material = sourceMaterial(input.material, [], [{ ...file, text }]);
  }
  for (const file of shots) {
    notify('正在识别截图 ' + (input.images.length + 1) + ' / ' + shots.length + '…');
    const text = await recognize(file, file.name, () => file);
    input.images.push({ ...annotations.find(item => item.name === file.name), name: file.name, text });
  }
}

export function imageDelivery({ sourceFiles, sourceImageFiles, references, files }) {
  // Resolve image tags locally even on revisions without reuse. Never persist or resend preview bytes.
  const anchors = new Map();
  for (const { key, id, name, commentId, image } of [...sourceImageFiles, ...sourceFiles]) {
    if (image) anchors.set(key + '/' + id, { key, id, name, commentId, image });
  }
  const nextImages = [...anchors.values()];
  const delivery = { references: { issues: references, sourceFiles: nextImages },
    localNames: files.map(file => file.name) };
  return { nextImages, delivery };
}
