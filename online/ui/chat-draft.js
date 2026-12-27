import { checkScreenshots } from '../../src/core/limits.js';
import { option } from './editor-view.js';
import { namedImage } from './draft-attachments.js';

export function chatDraftGenerator({ fields, defaultType, store, api, categoryOptions, suggestedCategory, requestLimit }) {
  // Generate against the conversation's own root. Never use the hidden direct
  // editor as scratch space, even during a cancelled or failed generation.
  return async function generateDraft({ thread, base, turns, input, options, conclusion }) {
    const old = base?.data || {};
    const type = old.typeId ? option(fields.types, old.typeId) : defaultType;
    const category = option(fields.categories, old.categoryId)?.name;
    const { language } = input;
    const chatImages = [...(old.chatImages || [])];
    const next = [...(base?.files ?? [])];
    const reserved = new Set([...next, ...chatImages].map(f => f.name.toLowerCase()));
    for (const name of old.retiredImages || []) reserved.add(name.toLowerCase());
    const imageNotes = [...(old.imageNotes || [])];
    for (const file of turns.flatMap(m => m.images || [])) {
      if (chatImages.some(image => image.source === file.name)) continue;
      const attachment = namedImage(file, reserved);
      chatImages.push({ source: file.name, name: attachment.name });
      const note = input.images.find(item => item.name === file.name);
      if (note) imageNotes.push({ ...note, name: attachment.name });
      next.push(attachment);
    }
    checkScreenshots(next);
    // A direct-editor attachment is never implicitly selected for chat.
    // Keep the mapping even after removal to avoid resurrecting a deleted file.
    const included = imageNotes.filter(n => chatImages.some(image => image.name === n.name));
    Object.assign(input, { language, issueType: type?.name || '', template: type?.template || '',
      templateSummary: type?.templateSummary || '', category, ...(!old.categoryId && { categoryOptions }),
      images: included });
    const result = await api.generate(input, { ...options, conclusion, delivery: { localNames: next.map(f => f.name) } });
    options.signal.throwIfAborted();
    const categoryId = old.categoryId || suggestedCategory(result) || '';
    const raw = turns.map(m => m.text).join('\n\n');
    const data = { ...old, conversationId: thread.id, chatVersion: 1, chatRevision: thread.revision, chatImages,
      language, categoryId, typeId: old.typeId ?? String(type?.id ?? ''), imageNotes,
      summary: result.summary, description: result.description, unknowns: result.unknowns, review: result.review || [],
      request: raw.length <= requestLimit ? raw : thread.title, instruction: '', investigationReport: '',
      warnings: [], reviewWarning: '', protectEdits: false, ticketEdited: false, committed: true, ordinary: true };
    delete data.chatReview;
    if (base && !old.committed) {
      base = await store.save({ ...base, data: { ...old, committed: true, ticketEdited: false } }, { commit: true, thread });
      options.signal.throwIfAborted();
    }
    return store.save({ ...base, data, files: next }, { commit: true, thread });
  };
}
