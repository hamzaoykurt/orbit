import { ATTEMPT_WINDOW, attemptKey, countAttempt, credentialVersion, credentialsMatch, hash, readBounded, seconds } from '../auth/gate';
import { ACCESS_DOMAIN, ACCESS_SECONDS, CODE_DOMAIN, FAMILY_DOMAIN, ROTATED_DOMAIN, CODE_SECONDS, REFRESH_DOMAIN, REFRESH_SECONDS, SCOPES, publicOrigin, resourceMetadataUrl, resourceUrl } from './config';
import { derive, sign, verify } from './sign';
import { authorizePage, errorPage } from './authorize-page';

// OAuth 2.1 for the MCP connector: public clients only (no secret), PKCE S256 mandatory,
// stateless dynamic registration, one user (the Orbit owner) who signs in with the Orbit password.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CLAUDE_CALLBACKS = new Set(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']);
const MAX_REDIRECTS = 5;
const MAX_REDIRECT_LENGTH = 256;

type ClientPayload = { t: 'client'; r: string[]; n?: string; iat: number; j: string };
type CodePayload = { t: 'code'; c: string; r: string; ch: string; s: string; exp: number; j: string };

const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const noStore = { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' };
const oauthError = (error: string, description: string, status = 400) => Response.json({ error, error_description: description }, { status, headers: noStore });
const json = (data: unknown, status = 200, headers: HeadersInit = noStore) => Response.json(data, { status, headers });

/**
 * The canonical form of an allowed redirect, or null. Allowed: the exact Claude callbacks, or a
 * loopback http address on any port whose host is written exactly "localhost" or "127.0.0.1"
 * (any case; short or numeric forms like 127.1 / 2130706433 are refused). Loopback addresses are
 * stored and compared in URL-normalised form (LOCALHOST -> localhost, :80 dropped).
 */
export function canonicalRedirect(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > MAX_REDIRECT_LENGTH || /[\s\\#]/.test(value)) return null;
  if (CLAUDE_CALLBACKS.has(value)) return value;
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:[/?]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1') && !url.username && !url.password && !url.hash ? url.href : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- metadata

export function protectedResourceMetadata(env: Cloudflare.Env) {
  return json({ resource: resourceUrl(env), authorization_servers: [publicOrigin(env)], scopes_supported: [...SCOPES], bearer_methods_supported: ['header'], resource_name: 'Orbit' }, 200, { 'Cache-Control': 'public, max-age=300' });
}

export function authorizationServerMetadata(env: Cloudflare.Env) {
  const origin = publicOrigin(env);
  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES],
  }, 200, { 'Cache-Control': 'public, max-age=300' });
}

/** 401 for /mcp that points the client at the metadata (RFC 9728 §5.1). */
export function bearerChallenge(env: Cloudflare.Env, error?: 'invalid_token') {
  return Response.json({ error: error ?? 'unauthorized', error_description: 'Orbit erişim jetonu gerekli.' }, {
    status: 401,
    headers: { ...noStore, 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl(env)}"${error ? `, error="${error}"` : ''}` },
  });
}

// ---------------------------------------------------------------- registration

export async function register(request: Request, env: Cloudflare.Env) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const text = await readBounded(request, 'application/json', 8192);
  let body: Record<string, unknown> | null = null;
  try { const parsed: unknown = text === null ? null : JSON.parse(text); body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; } catch { body = null; }
  if (!body) return oauthError('invalid_client_metadata', 'JSON istemci bilgisi gerekli.');
  const { redirect_uris: redirects, client_name: name, token_endpoint_auth_method: method, grant_types: grants, response_types: responses } = body;
  if (!Array.isArray(redirects) || !redirects.length || redirects.length > MAX_REDIRECTS) return oauthError('invalid_redirect_uri', 'redirect_uris 1-5 adres içermeli.');
  const canonical = redirects.map(canonicalRedirect);
  if (!canonical.every(Boolean)) return oauthError('invalid_redirect_uri', 'Bu yönlendirme adresine izin verilmiyor.');
  if (method !== undefined && method !== 'none') return oauthError('invalid_client_metadata', 'Yalnızca token_endpoint_auth_method "none" desteklenir.');
  if (grants !== undefined && (!Array.isArray(grants) || !grants.every(g => g === 'authorization_code' || g === 'refresh_token'))) return oauthError('invalid_client_metadata', 'Desteklenmeyen grant_types.');
  if (responses !== undefined && (!Array.isArray(responses) || !responses.every(r => r === 'code'))) return oauthError('invalid_client_metadata', 'Desteklenmeyen response_types.');
  const clientName = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '';
  const issuedAt = seconds();
  // j: every registration is its own client, even with identical metadata in the same second.
  const payload: ClientPayload = { t: 'client', r: [...new Set(canonical as string[])], iat: issuedAt, j: Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url'), ...(clientName ? { n: clientName } : {}) };
  const clientId = await sign(env, payload);
  return json({
    client_id: clientId, client_id_issued_at: issuedAt, redirect_uris: payload.r, ...(clientName ? { client_name: clientName } : {}),
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPES.join(' '),
  }, 201);
}

// ---------------------------------------------------------------- authorization

type AuthorizeRequest = { clientId: string; client: ClientPayload; redirectUri: string; challenge: string; state: string; scope: string; params: Record<string, string> };

async function readAuthorizeRequest(env: Cloudflare.Env, source: URLSearchParams): Promise<AuthorizeRequest | string> {
  const get = (name: string) => source.get(name) ?? '';
  const clientId = get('client_id');
  const client = await verify<ClientPayload>(env, clientId, 'client');
  if (!client || !Array.isArray(client.r)) return 'Tanınmayan istemci (client_id).';
  const redirectUri = source.has('redirect_uri') ? canonicalRedirect(get('redirect_uri')) : client.r.length === 1 ? client.r[0] : null;
  if (!redirectUri || !client.r.includes(redirectUri)) return 'Yönlendirme adresi bu istemci için kayıtlı değil.';
  if (get('response_type') !== 'code') return 'response_type "code" olmalı.';
  if (get('code_challenge_method') !== 'S256') return 'PKCE gerekli: code_challenge_method "S256" olmalı.';
  const challenge = get('code_challenge');
  if (!TOKEN_PATTERN.test(challenge)) return 'Geçersiz code_challenge.';
  const state = get('state');
  if (state.length > 1024 || /[\u0000-\u001f\u007f]/.test(state)) return 'Geçersiz state.';
  const requested = get('scope').split(' ').filter(Boolean);
  if (!requested.every(scope => (SCOPES as readonly string[]).includes(scope))) return 'Desteklenmeyen kapsam (scope).';
  const resource = source.get('resource');
  if (resource !== null && resource.replace(/\/$/, '') !== resourceUrl(env)) return 'Geçersiz resource.';
  const scope = requested.length ? [...new Set(requested)].join(' ') : SCOPES.join(' ');
  const params: Record<string, string> = { client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope };
  if (state) params.state = state;
  if (resource !== null) params.resource = resource;
  return { clientId, client, redirectUri, challenge, state, scope, params };
}

const pageFor = (request: AuthorizeRequest, extra: { error?: string; status?: number; retryAfter?: number } = {}) => {
  const target = new URL(request.redirectUri);
  return authorizePage({ params: request.params, host: target.host, clientName: request.client.n, formTarget: target.origin, ...extra });
};

// The sign-in form must come from this site's own page. Browsers send `Origin: null` instead of the
// origin when the page's referrer policy was no-referrer (pages served before this fix, privacy
// settings); then Sec-Fetch-Site, which a page cannot forge, has to say same-origin.
export function sameOriginForm(request: Request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site === 'cross-site' || site === 'same-site') return false;
  if (origin === new URL(request.url).origin) return true;
  return (origin === null || origin === 'null') && site === 'same-origin';
}

export async function authorize(request: Request, env: Cloudflare.Env) {
  if (request.method === 'GET' || request.method === 'HEAD') {
    const parsed = await readAuthorizeRequest(env, new URL(request.url).searchParams);
    return typeof parsed === 'string' ? errorPage(parsed) : pageFor(parsed);
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  // A cross-site page must not be able to submit the owner's password form (login CSRF / clickjacking).
  if (!sameOriginForm(request)) return errorPage('Geçersiz istek kaynağı.', 403);
  const text = await readBounded(request, 'application/x-www-form-urlencoded', 16384);
  if (text === null) return errorPage('Geçersiz form.');
  const form = new URLSearchParams(text);
  const parsed = await readAuthorizeRequest(env, form);
  if (typeof parsed === 'string') return errorPage(parsed);
  const username = form.get('username') ?? '';
  const password = form.get('password') ?? '';
  if (!username || username.length > 64 || !password || password.length > 256) return pageFor(parsed, { error: 'Kullanıcı adı veya parola hatalı.', status: 401 });
  // Same budget as the web form and the app token: 10 tries per 15 minutes per client address.
  const now = seconds();
  const key = await attemptKey(request);
  const attempt = await countAttempt(env, key, now);
  if (!attempt || attempt.attempts > 10) return pageFor(parsed, { error: 'Çok fazla giriş denemesi. Biraz sonra tekrar dene.', status: 429, retryAfter: Math.max(1, (attempt?.expires_at ?? now + ATTEMPT_WINDOW) - now) });
  if (!await credentialsMatch(env, username, password)) return pageFor(parsed, { error: 'Kullanıcı adı veya parola hatalı.', status: 401 });
  await env.DB.prepare('DELETE FROM orbit_auth_attempts WHERE expires_at <= ? OR key = ?').bind(now, key).run();
  const code: CodePayload = { t: 'code', c: await hash(parsed.clientId), r: parsed.redirectUri, ch: parsed.challenge, s: parsed.scope, exp: now + CODE_SECONDS, j: randomToken() };
  const target = new URL(parsed.redirectUri);
  target.searchParams.set('code', await sign(env, code));
  if (parsed.state) target.searchParams.set('state', parsed.state);
  return new Response(null, { status: 302, headers: { Location: target.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

// ---------------------------------------------------------------- tokens

// Tokens are "<family>.<secret>". A family is one authorization (code exchange) and every pair
// rotated from it; its row must exist for any of its tokens to work, so deleting it revokes them all.
const FAMILY_TOKEN = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const refreshHash = (clientHash: string, token: string) => hash(`${REFRESH_DOMAIN}${clientHash}:${token}`);
const familyHash = (family: string) => hash(`${FAMILY_DOMAIN}${family}`);

const ROTATION_GRACE = 10;
const insertSession = 'INSERT INTO orbit_auth_sessions (token_hash, credential_version, remembered, created_at, refreshed_at, expires_at)';

type Pair = { access: string; refresh: string };
/** A new family's first pair: random. */
const randomPair = (family: string): Pair => ({ access: `${family}.${randomToken()}`, refresh: `${family}.${randomToken()}` });
/**
 * The pair that replaces [oldRefresh]: derived from it with the server key, so a parallel refresh
 * with the same token inside the grace window gets the very same pair without storing any secret.
 */
const rotatedPair = async (env: Cloudflare.Env, family: string, oldRefresh: string): Promise<Pair> =>
  ({ access: `${family}.${await derive(env, `access:${oldRefresh}`)}`, refresh: `${family}.${await derive(env, `refresh:${oldRefresh}`)}` });

/**
 * Stores [pair] and answers with it. A new family is created; a rotated pair is only written while its
 * family row still exists (checked inside the same transaction), so a revoked family never comes back.
 * Inserts are idempotent (same derived pair from a parallel request). null = the family is gone.
 */
async function issueTokens(env: Cloudflare.Env, clientHash: string, scope: string, family: string, pair: Pair, newFamily: boolean) {
  const now = seconds();
  const version = await credentialVersion(env);
  const familyKey = await familyHash(family);
  const live = 'WHERE EXISTS (SELECT 1 FROM orbit_auth_sessions WHERE token_hash = ? AND credential_version = ? AND expires_at > ?)';
  await env.DB.batch([
    env.DB.prepare('DELETE FROM orbit_auth_sessions WHERE expires_at <= ? OR credential_version != ?').bind(now, version),
    // The family lives as long as its newest refresh token.
    newFamily
      ? env.DB.prepare(`${insertSession} VALUES (?, ?, 1, ?, ?, ?)`).bind(familyKey, version, now, now, now + REFRESH_SECONDS)
      : env.DB.prepare('UPDATE orbit_auth_sessions SET refreshed_at = ?, expires_at = ? WHERE token_hash = ? AND credential_version = ? AND expires_at > ?').bind(now, now + REFRESH_SECONDS, familyKey, version, now),
    env.DB.prepare(`${insertSession} SELECT ?, ?, 0, ?, ?, ? ${live} ON CONFLICT(token_hash) DO NOTHING`)
      .bind(await hash(ACCESS_DOMAIN + pair.access), version, now, now, now + ACCESS_SECONDS, familyKey, version, now),
    // The refresh hash includes the client: a refresh token only works with the client_id it was issued to.
    env.DB.prepare(`${insertSession} SELECT ?, ?, 1, ?, ?, ? ${live} ON CONFLICT(token_hash) DO NOTHING`)
      .bind(await refreshHash(clientHash, pair.refresh), version, now, now, now + REFRESH_SECONDS, familyKey, version, now),
  ]);
  const alive = await env.DB.prepare('SELECT 1 AS ok FROM orbit_auth_sessions WHERE token_hash = ? AND credential_version = ? AND expires_at > ?').bind(familyKey, version, now).first();
  if (!alive) return null;
  return json({ access_token: pair.access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: pair.refresh, scope });
}

async function verifierMatches(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  // Both are public-length strings; compare without an early exit anyway.
  let diff = digest.length ^ challenge.length;
  for (let i = 0; i < Math.min(digest.length, challenge.length); i++) diff |= digest.charCodeAt(i) ^ challenge.charCodeAt(i);
  return diff === 0;
}

export async function token(request: Request, env: Cloudflare.Env) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const text = await readBounded(request, 'application/x-www-form-urlencoded', 16384);
  if (text === null) return oauthError('invalid_request', 'application/x-www-form-urlencoded gövde gerekli.');
  const form = new URLSearchParams(text);
  const clientId = form.get('client_id') ?? '';
  const client = await verify<ClientPayload>(env, clientId, 'client');
  if (!client) return oauthError('invalid_client', 'Tanınmayan istemci.', 401);
  const clientHash = await hash(clientId);
  const resource = form.get('resource');
  if (resource !== null && resource.replace(/\/$/, '') !== resourceUrl(env)) return oauthError('invalid_target', 'Geçersiz resource.');
  const grant = form.get('grant_type');
  const now = seconds();

  if (grant === 'authorization_code') {
    const code = await verify<CodePayload>(env, form.get('code'), 'code');
    if (!code || typeof code.exp !== 'number' || code.exp <= now || code.c !== clientHash) return oauthError('invalid_grant', 'Kod geçersiz ya da süresi dolmuş.');
    if (canonicalRedirect(form.get('redirect_uri')) !== code.r) return oauthError('invalid_grant', 'redirect_uri eşleşmiyor.');
    if (!await verifierMatches(form.get('code_verifier') ?? '', code.ch)) return oauthError('invalid_grant', 'PKCE doğrulaması başarısız.');
    // Single use: the first exchange claims the code until it would have expired anyway.
    const claimed = await env.DB.prepare('INSERT INTO orbit_auth_attempts (key, attempts, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO NOTHING RETURNING key')
      .bind(CODE_DOMAIN + await hash(form.get('code')!), code.exp).first();
    if (!claimed) return oauthError('invalid_grant', 'Kod daha önce kullanılmış.');
    await env.DB.prepare('DELETE FROM orbit_auth_attempts WHERE expires_at <= ?').bind(now).run();
    const family = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
    return (await issueTokens(env, clientHash, code.s, family, randomPair(family), true)) ?? oauthError('invalid_grant', 'Kod geçersiz.');
  }

  if (grant === 'refresh_token') {
    const refresh = form.get('refresh_token') ?? '';
    const family = FAMILY_TOKEN.exec(refresh)?.[1];
    if (!family) return oauthError('invalid_grant', 'Yenileme jetonu geçersiz.');
    const scope = form.get('scope');
    if (scope !== null && !scope.split(' ').filter(Boolean).every(s => (SCOPES as readonly string[]).includes(s))) return oauthError('invalid_scope', 'Desteklenmeyen kapsam.');
    // Rotation with a grace window. First a marker is written, but only while the presented refresh token
    // is still valid; it stays for 10 s. Every request that finds the marker gets the same derived pair
    // (parallel refreshes of one token both succeed). Without it the token was rotated longer ago, never
    // existed or belongs to another client: a replay, so the whole family ends.
    const version = await credentialVersion(env);
    const oldHash = await refreshHash(clientHash, refresh);
    const marker = ROTATED_DOMAIN + oldHash;
    await env.DB.prepare(`INSERT INTO orbit_auth_attempts (key, attempts, expires_at) SELECT ?, 1, ?
      WHERE EXISTS (SELECT 1 FROM orbit_auth_sessions WHERE token_hash = ? AND credential_version = ? AND expires_at > ?) ON CONFLICT(key) DO NOTHING`)
      .bind(marker, now + ROTATION_GRACE, oldHash, version, now).run();
    const graced = await env.DB.prepare('SELECT 1 AS ok FROM orbit_auth_attempts WHERE key = ? AND expires_at > ?').bind(marker, now).first();
    if (!graced) {
      await env.DB.prepare('DELETE FROM orbit_auth_sessions WHERE token_hash = ?').bind(await familyHash(family)).run();
      return oauthError('invalid_grant', 'Yenileme jetonu geçersiz ya da süresi dolmuş.');
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM orbit_auth_sessions WHERE token_hash = ?').bind(oldHash),
      env.DB.prepare('DELETE FROM orbit_auth_attempts WHERE expires_at <= ?').bind(now),
    ]);
    const issued = await issueTokens(env, clientHash, scope?.trim() || SCOPES.join(' '), family, await rotatedPair(env, family, refresh), false);
    return issued ?? oauthError('invalid_grant', 'Bu bağlantı iptal edilmiş; yeniden bağlan.');
  }

  return oauthError('unsupported_grant_type', 'Desteklenmeyen grant_type.');
}

/** true when the request carries a live MCP access token. */
export async function accessGranted(request: Request, env: Cloudflare.Env) {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(request.headers.get('authorization') ?? '');
  const family = match ? FAMILY_TOKEN.exec(match[1])?.[1] : undefined;
  if (!match || !family) return false;
  // Both the token and its family must be live (a revoked family ends its access tokens at once).
  const row = await env.DB.prepare('SELECT COUNT(*) AS live FROM orbit_auth_sessions WHERE token_hash IN (?, ?) AND credential_version = ? AND expires_at > ?')
    .bind(await hash(ACCESS_DOMAIN + match[1]), await familyHash(family), await credentialVersion(env), seconds()).first<{ live: number }>();
  return row?.live === 2;
}
