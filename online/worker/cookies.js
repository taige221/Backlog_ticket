import { base64url } from 'jose';
import { sessionCookie, stateCookie } from '../http.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const version = 'v2';
const ivLength = 12;
const tagLength = 128;
const now = () => Math.floor(Date.now() / 1000);
export const stateLifetime = 600;
export const sessionLifetime = 8 * 3600;
export const tokenType = 'ticket-backlog-tokens';
export const pendingType = 'ticket-pending';
export const pendingLifetime = 60;
export const readingType = 'source-reading';
export const receiptType = 'ticket-receipt';
export const receiptLifetime = 600;
const lifetimes = new Map([
  [stateCookie, stateLifetime], [pendingType, pendingLifetime], [sessionCookie, sessionLifetime],
  [readingType, sessionLifetime], [tokenType, sessionLifetime], [receiptType, receiptLifetime],
]);

// Cache only the imported deployment key. Never share a request's identity, cookie, or grants.
let imported;
async function key(env) {
  const secret = env.SESSION_KEY;
  if (imported && imported.secret === secret) return imported.key;
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid key');
  const raw = Uint8Array.from(secret.match(/../g), pair => parseInt(pair, 16));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  imported = { secret, key };
  return key;
}

function params(env, type, iv, binding) {
  if (!lifetimes.has(type)) throw new Error('Invalid cookie type');
  if (type === tokenType && !binding) throw new Error('Missing session binding');
  // Authenticate the context without serializing it into every cookie.
  const additionalData = encoder.encode(JSON.stringify([
    version, type, env.TICKET_ENV, env.PUBLIC_ORIGIN, env.BACKLOG_ORIGIN, env.BACKLOG_CLIENT_ID,
    ...(type === tokenType ? [binding] : []),
  ]));
  return { name: 'AES-GCM', iv, additionalData, tagLength };
}

export async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return base64url.encode(new Uint8Array(bytes));
}

export async function seal(env, type, claims, expires, binding) {
  const iat = now();
  if (!Number.isSafeInteger(expires) || expires <= iat || expires - iat > lifetimes.get(type)) {
    throw new Error('Invalid cookie lifetime');
  }
  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  const data = encoder.encode(JSON.stringify({ ...claims, iat, exp: expires }));
  const encrypted = await crypto.subtle.encrypt(params(env, type, iv, binding), await key(env), data);
  const bytes = new Uint8Array(ivLength + encrypted.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(encrypted), ivLength);
  const value = version + '.' + base64url.encode(bytes);
  if (value.length > (type === tokenType ? 12000 : 3960)) throw new Error('Session too large');
  return value;
}

export async function open(env, type, value, binding) {
  if (!value || value.length > (type === tokenType ? 12000 : 3960) || !value.startsWith(version + '.')) return null;
  try {
    const encoded = value.slice(version.length + 1);
    const bytes = base64url.decode(encoded);
    if (bytes.length <= ivLength + tagLength / 8 || base64url.encode(bytes) !== encoded) return null;
    const data = await crypto.subtle.decrypt(params(env, type, bytes.subarray(0, ivLength), binding),
      await key(env), bytes.subarray(ivLength));
    const claims = JSON.parse(decoder.decode(data));
    const { iat, exp } = claims;
    const t = now();
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat > t ||
        exp <= t || exp - iat > lifetimes.get(type)) return null;
    return claims;
  } catch {
    return null;
  }
}
