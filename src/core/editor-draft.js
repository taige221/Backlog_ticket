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

// Use the same representation for stored comment citations and model input.
export function commentMaterial(issue, comment) {
  const url = issue.url + '#comment-' + comment.id;
  const time = comment.updated || comment.created;
  const missing = comment.missingAttachmentIds?.length ? '\n原评论有附件已删除或不可用。' : '';
  return '原票评论 ' + url + (time ? '（' + time + '）' : '') + '\n' +
    (referenceText(comment.content, url) || '该评论仅含附件。') + missing;
}

// Only selected evidence belongs in the prompt. Never expose the attachment catalogue or user records.
export function sourceMaterial(material, issues, files = []) {
  const parts = [material];
  for (const issue of issues) {
    for (const comment of issue.comments || []) parts.push(commentMaterial(issue, comment));
  }
  for (const { url, name, id, text, image } of files) {
    parts.push((url ? '原票附件 ' + name + '（' + (id ? '附件 ID ' + id + '，' : '') + url + '）' : '本地文档 ' + name) + '\n' +
      (image ? '截图识别结果：' : '') + (url ? referenceText(text, url) : text));
  }
  const result = parts.filter(Boolean).join('\n\n');
  if (result.length > 40_000) throw new Error('已选评论、附件内容与补充资料合计超过 40000 字，请精简后再试。');
  return result;
}

// Match the outline we tell the model to preserve. Do not migrate older drafts
// if their project template has changed, or restructure a translation.
export function draftStructure({ mode, previous, template, format }) {
  if (mode === 'revise' && previous && template && bodyHeadings(template, format).length &&
      matchesTemplateStructure(previous.description, template, format)) return template;
  return previous?.description ?? template;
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
  const structure = draftStructure({ mode, previous: base, template: skeleton, format });
  const original = previous?.description;
  const input = { ...body, template: skeleton, previous: base };
  if (reference) {
    const clean = issue => ({ ...issue, description: referenceText(issue.description, issue.url) });
    input.reference = Array.isArray(reference) ? reference.map(clean) : clean(reference);
  }
  return {
    input, structure,
    // Run before updating any form field, even if the model supplied valid JSON.
    finish(result, { needsReview = false } = {}) {
      const draft = withoutLegacyNotes(result, format);
      const description = mode === 'title' ? original :
        linkReferenceImages(localize(withoutTemplateFillingHints(draft.description, hints, format)), references, localNames);
      const unknowns = mode === 'title' ? [] : draft.unknowns;
      if (description.length > 40_000 || (!needsReview && structure && !matchesTemplateStructure(description, structure, format))) {
        throw new Error('正文长度或章节顺序不符合要求。');
      }
      assertDraftWording(description, format, { preserveNarration: needsReview || description === original, unknowns });
      const { summary } = draft;
      validateDraft({ version: 1, attachments: [], summary, description, unknowns, language });
      return { summary, description, unknowns, ...(draft.category && { category: draft.category }),
        ...(mode !== 'title' && draft.review?.length && { review: draft.review }) };
    },
  };
}
