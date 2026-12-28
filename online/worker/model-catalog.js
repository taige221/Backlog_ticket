import { supportedEfforts } from '../../src/core/reasoning.js';
import { digest } from './cookies.js';

const endpoint = 'https://openrouter.ai/api/v1/models/user';
const lifetime = 30 * 60;
export const modelName = value => typeof value === 'string' && value.length <= 200 &&
  /^~?(?:[\w.-]+\/)?[\w.-]+(?::[\w-]+)?$/.test(value);
export const modelEnabled = env => env.ALLOW_MODEL === 'true' && typeof env.MODEL_API_KEY === 'string' &&
  /^[\x21-\x7e]{1,2048}$/.test(env.MODEL_API_KEY);

// /models/user applies the account's provider preferences and guardrails.
// Never forward arbitrary upstream metadata, presets or noninteractive endpoints.
export function directory(data) {
  if (!Array.isArray(data) || data.length > 10000) throw new Error('Invalid model catalog');
  const models = new Map();
  for (const item of data) {
    const id = item?.id;
    // Vision-capable chat models can still write tickets. Exclude generators
    // whose outputs include images, audio or video alongside text.
    const { input_modalities: inputs, output_modalities: outputs } = item?.architecture ?? {};
    if (!modelName(id) || id.endsWith(':batch') || models.has(id) ||
        !Array.isArray(inputs) || !inputs.includes('text') ||
        !Array.isArray(outputs) || outputs.length !== 1 || outputs[0] !== 'text') continue;
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : [];
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 160) : id;
    const efforts = supportedEfforts(item.reasoning);
    const limit = item.top_provider?.max_completion_tokens;
    models.set(id, { id, name, efforts, tools: params.includes('tools'), ...(inputs.includes('image') && { vision: true }),
      ...(params.includes('response_format') && { json: true }),
      ...(Number.isSafeInteger(limit) && limit > 0 && limit < 32768 && { maxTokens: limit }) });
  }
  return [...models.values()].sort((a, b) => a.id < b.id ? -1 : 1);
}

const enabled = env => env.MODEL_CATALOG === 'openrouter' && modelEnabled(env);
// Older cached entries do not contain the output modalities needed to filter them.
const scopeOf = env => digest(JSON.stringify(['vision-input-v2', env.TICKET_ENV, env.PUBLIC_ORIGIN, env.MODEL_API_KEY]));

export async function refreshCatalog(env, fetchImpl = fetch) {
  if (!enabled(env)) return;
  const scope = await scopeOf(env);
  const res = await fetchImpl(endpoint, {
    headers: { Authorization: 'Bearer ' + env.MODEL_API_KEY, Accept: 'application/json' },
    redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('Model catalog unavailable');
  const models = directory((await res.json()).data);
  await env.DB.prepare(`INSERT OR REPLACE INTO model_catalog (id,scope,updated,models)
    VALUES (1,?,unixepoch(),?)`).bind(scope, JSON.stringify(models)).run();
  return models;
}

// Called only after live membership has been checked. A new key cannot use the
// previous directory. Only session initialization may refresh a cold cache.
export async function withCatalog(env, initialize = false) {
  if (!enabled(env)) return env;
  try {
    const row = await env.DB.prepare(`SELECT models FROM model_catalog
      WHERE id=1 AND scope=? AND updated>unixepoch()-?`).bind(await scopeOf(env), lifetime).first();
    const models = row ? JSON.parse(row.models) : initialize ? await refreshCatalog(env) : null;
    if (Array.isArray(models)) {
      const index = models.findIndex(m => m.id === env.MODEL_NAME);
      if (index > 0) models.unshift(...models.splice(index, 1));
      return { ...env, models };
    }
  } catch { /* Keep the original administrator-configured model during an outage. */ }
  return { ...env, catalogUnavailable: true };
}
