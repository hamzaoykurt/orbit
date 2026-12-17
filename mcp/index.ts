import { validPasswordHash } from '../auth/password';
import { accessGranted, authorizationServerMetadata, authorize, bearerChallenge, protectedResourceMetadata, register, token } from './oauth';
import { publicOrigin } from './config';
import { handleRpc } from './rpc';

// Remote MCP server (claude.ai custom connector) and its OAuth 2.1 authorization server.
// worker/index.ts sends these paths here BEFORE the session gate: they carry their own auth.
const WELL_KNOWN = new Set(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']);
export const isMcpPath = (path: string) => path === '/mcp' || path.startsWith('/oauth/') || WELL_KNOWN.has(path);

/** Browsers send Origin; a page on another site must not drive /mcp (DNS rebinding). Server-to-server calls send none. */
function originAllowed(request: Request, env: Cloudflare.Env) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  if (origin === publicOrigin(env) || origin === new URL(request.url).origin || origin === 'https://claude.ai' || origin === 'https://claude.com') return true;
  try { const url = new URL(origin); return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'); } catch { return false; }
}

export async function handleMcp(request: Request, env: Cloudflare.Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    url.protocol = 'https:';
    return new Response(null, { status: 308, headers: { Location: url.href } });
  }
  const path = url.pathname;
  if (WELL_KNOWN.has(path)) {
    // Public documents: browser-based MCP clients (e.g. MCP Inspector) read them cross-origin.
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': '*', 'Access-Control-Max-Age': '86400' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, OPTIONS' } });
    const response = path === '/.well-known/oauth-authorization-server' ? authorizationServerMetadata(env) : protectedResourceMetadata(env);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }
  // Without configured credentials nothing can be signed or checked: closed, like the gate.
  if (!env.ORBIT_AUTH_USERNAME || !validPasswordHash(env.ORBIT_AUTH_PASSWORD_HASH)) return Response.json({ error: 'temporarily_unavailable', error_description: 'Giriş henüz yapılandırılmadı.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  try {
    if (path === '/oauth/register') return await register(request, env);
    if (path === '/oauth/authorize') return await authorize(request, env);
    if (path === '/oauth/token') return await token(request, env);
    if (path === '/mcp') {
      if (!originAllowed(request, env)) return Response.json({ error: 'Geçersiz istek kaynağı.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
      if (!await accessGranted(request, env)) return bearerChallenge(env, request.headers.has('authorization') ? 'invalid_token' : undefined);
      // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
      return await handleRpc(request, env.DB);
    }
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('MCP/OAuth service unavailable', error instanceof Error ? error.message : 'unknown error');
    return Response.json({ error: 'temporarily_unavailable', error_description: 'Hizmete şu anda ulaşılamıyor.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
