// Shared by the current browser and the Worker fallback for already open, older tabs.
import { assertDraftWording, validateDraft, withoutLegacyNotes } from './draft.js';
import {
  bodyHeadings, localizeGenericHeadings, matchesTemplateStructure,
  templateFillingHints, withoutTemplateFillingHints,
} from './templates.js';
import { linkReferenceImages, mapIssueImageTags } from './image-tags.js';

export function referenceText(description, url) {
  if (!description.includes('![') && !description.includes('#image(')) return description.replace(/\r\n/g, '\n');
  return mapIssueImageTags(description, () => '（截图见原票 ' + url + '）').replace(/\r\n/g, '\n');
}

// Only selected evidence belongs in the prompt. Never expose the attachment catalogue or user records.
export function sourceMaterial(material, issues, files = []) {
  const parts = [material];
  for (const issue of issues) {
    for (const comment of issue.comments || []) {
      const url = issue.url + '#comment-' + comment.id;
      const time = comment.updated || comment.created;
      const missing = comment.missingAttachmentIds?.length ? '\n原评论有附件已删除或不可用。' : '';
      parts.push('原票评论 ' + url + (time ? '（' + time + '）' : '') + '\n' +
        (referenceText(comment.content, url) || '该评论仅含附件。') + missing);
    }
  }
  for (const { url, name, id, text, image } of files) {
    parts.push((url ? '原票附件 ' + name + '（' + (id ? '附件 ID ' + id + '，' : '') + url + '）' : '本地文档 ' + name) + '\n' +
      (image ? '截图识别结果：' : '') + (url ? referenceText(text, url) : text));
  }
  const result = parts.filter(Boolean).join('\n\n');
  if (result.length > 40_000) throw new Error('已选评论、附件内容与补充资料合计超过 40000 字，请精简后再试。');
  return result;
}

export function editorDraft(body, delivery = {}) {
  const { template, format, language, mode, previous, reference } = body;
  const references = delivery.references ?? (reference && { issues: reference });
  const localNames = delivery.localNames ?? body.images?.map(file => file.name);
  const hints = template ? templateFillingHints(template, format) : [];
  const skeleton = withoutTemplateFillingHints(template, hints, format);
  const translating = mode === 'translate';
  const fixed = translating ? bodyHeadings(skeleton, format).map(item => item.title) : [];
  const localize = text => translating ? localizeGenericHeadings(text, format, language, fixed) : text;
  const base = previous && { ...previous, description: localize(previous.description) };
  const structure = base?.description ?? skeleton;
  const original = previous?.description;
  const input = { ...body, template: skeleton, previous: base };
  if (reference) {
    const clean = issue => ({ ...issue, description: referenceText(issue.description, issue.url) });
    input.reference = Array.isArray(reference) ? reference.map(clean) : clean(reference);
  }
  return {
    input,
    // Run before updating any form field, even if the model supplied valid JSON.
    finish(result) {
      const draft = withoutLegacyNotes(result, format);
      const description = mode === 'title' ? original :
        linkReferenceImages(localize(withoutTemplateFillingHints(draft.description, hints, format)), references, localNames);
      const unknowns = mode === 'title' ? [] : draft.unknowns;
      if (description.length > 40_000 || (structure && !matchesTemplateStructure(description, structure, format))) {
        throw new Error('正文长度或章节顺序不符合要求。');
      }
      assertDraftWording(description, format, { preserveNarration: description === original, unknowns });
      const { summary } = draft;
      validateDraft({ version: 1, attachments: [], summary, description, unknowns, language });
      return { summary, description, unknowns };
    },
  };
}
