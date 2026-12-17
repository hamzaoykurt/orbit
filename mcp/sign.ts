import { hash } from '../auth/gate';

// Stateless signed blobs (client_id from dynamic registration, authorization codes).
// Key = SHA-256("mcp-sign:" + password hash): a new password invalidates every client and code.
const encoder = new TextEncoder();
const b64 = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');

async function key(env: Cloudflare.Env) {
  const raw = Buffer.from(await hash(`mcp-sign:${env.ORBIT_AUTH_PASSWORD_HASH}`), 'hex');
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function sign(env: Cloudflare.Env, payload: Record<string, unknown>) {
  const body = b64(encoder.encode(JSON.stringify(payload)));
  const mac = await crypto.subtle.sign('HMAC', await key(env), encoder.encode(body));
  return `${body}.${b64(mac)}`;
}

/** The payload if the signature is valid and `t` matches, otherwise null. Never throws. */
export async function verify<T extends Record<string, unknown>>(env: Cloudflare.Env, value: unknown, type: string): Promise<T | null> {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await key(env), Buffer.from(match[2], 'base64url'), encoder.encode(match[1]));
    if (!ok) return null;
    const payload: unknown = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as { t?: unknown }).t === type ? payload as T : null;
  } catch { return null; }
}

/** base64url HMAC of [input] under the signing key (43 chars): deterministic secrets, see rotatedPair. */
export async function derive(env: Cloudflare.Env, input: string) {
  return b64(await crypto.subtle.sign('HMAC', await key(env), encoder.encode(`derive:${input}`)));
}
