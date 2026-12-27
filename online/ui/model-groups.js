// Text-only output also covers routing, moderation, retrieval and narrow tools.
// Use endpoint families, not a list of approved providers or a model-size cutoff.
const nonChat = /(?:^|[-_. /])(?:embed(?:ding)?s?|rerank(?:er)?|moderation|classifi(?:er|cation)|safeguard|guard(?:rail)?s?|router|ocr|transcri(?:be|ption)|whisper|tts|stt|speech|image|video|audio|music)(?:$|[-_. /0-9])/i;
const specialized = [
  /^openrouter\/(?:auto|free|bodybuilder|fusion|pareto)\b/,
  /^(?:unbiased\/pareto|nvidia\/switchyard|sakana\/fugu)\b/,
  /^(?:scaledown\/(?:toolcall|extract|summarize)|inference-net\/schematron|tencent\/hy-mt\d*)\b/,
  /^(?:relace\/relace-(?:apply|search)|morph\/morph-v\d+|bytedance\/ui-tars|juice\/juice-\d+)\b/,
];

export function languageModel({ id, name }) {
  const endpoint = id.toLowerCase().replace(/^~/, '').split(':')[0];
  const slug = endpoint.split('/').at(-1);
  return !nonChat.test(slug) && !nonChat.test(name) && !specialized.some(pattern => pattern.test(endpoint));
}

export function providerGroups(models) {
  const providers = new Map();
  for (const model of models) {
    // OpenRouter aliases such as ~openai/gpt-mini-latest belong with openai/*.
    const key = model.id.includes('/') ? model.id.split('/')[0].replace(/^~/, '').toLowerCase() : '其他';
    const group = providers.get(key) || { models: [] };
    const label = model.name.match(/^([^:]{1,48}):\s/)?.[1];
    if (label && !group.label) group.label = label;
    group.models.push(model);
    providers.set(key, group);
  }
  const groups = new Map();
  for (const [key, group] of providers) {
    const label = key === 'x-ai' ? 'xAI' : group.label || key;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(...group.models);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, 'en'));
}
