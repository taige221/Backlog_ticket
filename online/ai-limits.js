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
