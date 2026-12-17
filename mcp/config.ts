// Public identity of the MCP resource and its authorization server. Fixed, not derived from the
// request: metadata, audience and the WWW-Authenticate pointer must not follow a Host header.
// ORBIT_PUBLIC_ORIGIN overrides it (staging / local checks); production uses the default.
const DEFAULT_ORIGIN = 'https://os.cosmibit.com';

export function publicOrigin(env: Cloudflare.Env) {
  const configured = (env as { ORBIT_PUBLIC_ORIGIN?: string }).ORBIT_PUBLIC_ORIGIN?.trim();
  if (configured) {
    try { const url = new URL(configured); if (url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') return url.origin; } catch { /* fall through */ }
  }
  return DEFAULT_ORIGIN;
}
export const resourceUrl = (env: Cloudflare.Env) => `${publicOrigin(env)}/mcp`;
export const resourceMetadataUrl = (env: Cloudflare.Env) => `${publicOrigin(env)}/.well-known/oauth-protected-resource`;

export const SCOPES = ['orbit', 'offline_access'] as const;
export const ACCESS_SECONDS = 60 * 60;
export const REFRESH_SECONDS = 90 * 86_400;
export const CODE_SECONDS = 5 * 60;
// Hash domains in orbit_auth_sessions / orbit_auth_attempts. Never shared with the web cookie
// ("<token>") or the native app ("app-token:"), so no token works at another door.
export const ACCESS_DOMAIN = 'mcp-access:';
export const REFRESH_DOMAIN = 'mcp-refresh:';
export const CODE_DOMAIN = 'mcp-code:';
export const FAMILY_DOMAIN = 'mcp-family:';
export const ROTATED_DOMAIN = 'mcp-rotated:';
