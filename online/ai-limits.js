// First browser protocol that requires review of ambiguous legacy drafts.
export const aiClientVersion = '3';

// Leave time for membership checks and transport in the browser, and for D1
// finalization before the queue can reclaim an abandoned execution.
export const aiLimits = {
  generate: {
    maxTokens: 32_768, modelMs: 180_000, browserMs: 200_000, leaseSeconds: 210,
    // The provider envelope may include reasoning in both text and detail fields.
    responseBytes: 512 * 1024,
  },
  analyze: {
    maxTokens: 1_200, modelMs: 45_000, browserMs: 65_000, leaseSeconds: 90,
    responseBytes: 128 * 1024,
  },
};

// Both ends apply the same budget to the actual, purpose-specific context.
// A reviewed finding is a separate data field, never a privileged message.
export const conversationLimits = Object.freeze({
  message: 12_000, finding: 40_000, count: 120, total: 60_000, draft: 40_000,
});
export const findingPrefix = '代码调查结论（静态，未运行验证）\n';
