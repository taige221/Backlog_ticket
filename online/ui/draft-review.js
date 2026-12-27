import { mergeReview } from '../../src/core/draft-review.js';
import { evidenceSources, contractWarnings } from '../../src/core/evidence.js';
import { issueList } from '../../src/core/references.js';

export function proposeRevision({ input, chosen, result, previous, categoryId, instruction,
  investigated, nextImages, sendOriginal, current }) {
  const { reviewWarning, imageNotes, review, unknowns, protectEdits, warnings,
    sourcesChanged, sourceImageFiles, reviewSources } = current;
  const { mode } = input;
  const initial = mode === 'draft';
  if (!chosen.summary.trim() || !chosen.description.trim()) throw new Error('所选变更会清空标题或正文，请保留有效内容。');
  const partial = chosen.description !== result.description;
  const keptOriginal = partial || chosen.summary !== result.summary;
  const next = {
    summary: chosen.summary, description: chosen.description,
    ...(categoryId && chosen.summary === result.summary && { categoryId }),
    instruction: investigated?.warning && mode === 'revise' ? instruction : '',
    reviewWarning: investigated?.warning || (keptOriginal || (!initial && !investigated) ? reviewWarning : ''),
    imageNotes: [...imageNotes.filter(row => !input.images.some(item => item.name === row.name)), ...input.images],
    review, unknowns, protectEdits, warnings, sourcesChanged, sourceImageFiles,
  };
  let nextSources = reviewSources;
  if (mode !== 'title') {
    next.sourceImageFiles = nextImages;
    const items = evidenceSources({ images: input.images, issues: issueList(input.reference), material: input.material });
    const merged = mergeReview({
      previous: { review: initial && !partial ? [] : review, unknowns }, proposed: result,
      description: next.description, previousSources: reviewSources, sources: items, refreshed: sendOriginal,
    });
    next.review = merged.review;
    next.unknowns = merged.unknowns;
    if (mode !== 'translate' && (chosen.summary !== previous.summary || chosen.description !== previous.description)) {
      next.protectEdits = keptOriginal;
    }
    const lookup = new Map(items.map(item => [item.id, item]));
    for (const entry of reviewSources) {
      if (next.review.some(row => !row.outdated && row.ids.includes(entry.id)) && !lookup.has(entry.id)) lookup.set(entry.id, entry);
    }
    nextSources = [...lookup.values()];
    if (sendOriginal) {
      next.warnings = input.ordinary ? [] : contractWarnings({ issues: issueList(input.reference), material: input.material,
        description: next.description });
      next.sourcesChanged = false;
    }
  }
  return { next, nextSources };
}
