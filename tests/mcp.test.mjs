import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse } from 'miniflare';
import { loadModuleUrl } from './load-module.mjs';

// Remote MCP server + OAuth 2.1 against the REAL gate, the REAL mcp/ module and the REAL /api/state
// route inside workerd (Miniflare + D1). The routing mirrors worker/index.ts (isMcpPath before the gate).
const password = 'mcp-test-password-only';
const salt = Buffer.alloc(16, 7);
const passwordHash = `scrypt:16384:8:5:${salt.toString('hex')}:${scryptSync(password, salt, 32, { N: 16384, r: 8, p: 5 }).toString('hex')}`;
const origin = 'https://os.cosmibit.com';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
let mf, database;
const googleKey = 'google-test-key';
let google = () => new MfResponse('unexpected', { status: 500 });

before(async () => {
  const bundle = await build({
    stdin: {
      contents: `import {withAuthentication} from './auth/gate'; import {handleMcp,isMcpPath} from './mcp'; import * as state from './app/api/state/route';
        export default {fetch(request,env){env.ASSETS={fetch:async()=>new Response('asset')};const path=new URL(request.url).pathname;
          if(isMcpPath(path)) return handleMcp(request,env);
          return withAuthentication(request,env,async()=>path==='/api/state'&&state[request.method]?state[request.method](request):new Response('not found',{status:404}))}};`,
      resolveDir: process.cwd(), loader: 'ts',
    },
    platform: 'node', format: 'esm', bundle: true, write: false, external: ['cloudflare:workers'],
  });
  mf = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'],
    bindings: { ORBIT_AUTH_USERNAME: 'emir', ORBIT_AUTH_PASSWORD_HASH: passwordHash, GOOGLE_OAUTH_CLIENT_ID: 'client', GOOGLE_OAUTH_CLIENT_SECRET: 'secret', GOOGLE_TOKEN_ENCRYPTION_KEY: googleKey },
    outboundService: async request => google(request),
  });
  database = await mf.getD1Database('DB');
  for (const file of ['0001_orbit_state.sql', '0002_auth.sql', '0004_google_calendar.sql']) {
    await database.batch(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8').split(';').map(query => query.trim()).filter(Boolean).map(query => database.prepare(query)));
  }
});
after(async () => { await mf?.dispose(); });

let ip = 1;
const nextIp = () => `198.51.100.${ip++ % 250}`;
const request = (path, options = {}) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...options, headers: { 'cf-connecting-ip': nextIp(), ...options.headers } });
const form = (path, body, headers = {}) => request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body).toString() });
const pkce = () => { const verifier = randomBytes(48).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const sha = value => createHash('sha256').update(value).digest('hex');

async function registerClient(redirect_uris = [CLAUDE], extra = {}) {
  const response = await request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris, client_name: 'Claude', ...extra }) });
  return { response, body: await response.json() };
}
const authParams = (clientId, challenge, extra = {}) => ({ response_type: 'code', client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', scope: 'orbit offline_access', resource: `${origin}/mcp`, ...extra });
const signIn = (params, credentials = { username: 'emir', password }, headers = {}) => form('/oauth/authorize', { ...params, ...credentials }, { origin, ...headers });
async function authorizeCode(clientId, challenge, extra = {}) {
  const response = await signIn(authParams(clientId, challenge, extra));
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  return { location, code: location.searchParams.get('code') };
}
const exchange = (clientId, code, verifier, extra = {}) => form('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: CLAUDE, ...extra });
async function connect() {
  const { body: client } = await registerClient();
  const { verifier, challenge } = pkce();
  const { code } = await authorizeCode(client.client_id, challenge);
  const response = await exchange(client.client_id, code, verifier);
  assert.equal(response.status, 200);
  return { clientId: client.client_id, ...(await response.json()) };
}
let rpcId = 1;
const rpc = (accessToken, method, params, headers = {}) => request('/mcp', {
  method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, ...(params ? { params } : {}) }),
});
const call = async (accessToken, name, args = {}) => {
  const response = await rpc(accessToken, 'tools/call', { name, arguments: args });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  return { text: result.content[0].text, isError: result.isError };
};
const stateRow = () => database.prepare("SELECT state_json, revision FROM orbit_state WHERE workspace_id = 'orbit-personal-os'").first();
const readState = async () => JSON.parse((await stateRow()).state_json);
async function seedState(state) {
  await database.prepare("INSERT INTO orbit_state (workspace_id, state_json, revision) VALUES ('orbit-personal-os', ?, 5) ON CONFLICT(workspace_id) DO UPDATE SET state_json = excluded.state_json, revision = 5").bind(JSON.stringify(state)).run();
}

// ------------------------------------------------------------------------------------------- metadata

test('metadata: protected resource and authorization server documents use the fixed public origin', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const body = await (await request(path)).json();
    assert.equal(body.resource, `${origin}/mcp`);
    assert.deepEqual(body.authorization_servers, [origin]);
  }
  const cors = await request('/.well-known/oauth-authorization-server', { headers: { origin: 'http://localhost:6274' } });
  assert.equal(cors.headers.get('access-control-allow-origin'), '*');
  const preflight = await request('/.well-known/oauth-protected-resource', { method: 'OPTIONS', headers: { origin: 'http://localhost:6274', 'access-control-request-method': 'GET' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET');
  assert.equal((await request('/oauth/token', { method: 'OPTIONS' })).headers.get('access-control-allow-origin'), null, 'only the metadata is CORS-open');
  // A forged Host does not move the issuer.
  const forged = await mf.dispatchFetch('https://evil.example/.well-known/oauth-authorization-server');
  const as = await forged.json();
  assert.equal(as.issuer, origin);
  assert.equal(as.authorization_endpoint, `${origin}/oauth/authorize`);
  assert.equal(as.token_endpoint, `${origin}/oauth/token`);
  assert.equal(as.registration_endpoint, `${origin}/oauth/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(as.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(as.scopes_supported, ['orbit', 'offline_access']);
});

// ------------------------------------------------------------------------------------------- registration

test('register: Claude callbacks and loopback on any port are accepted, everything else is invalid_redirect_uri', async () => {
  const ok = await registerClient([CLAUDE, 'https://claude.com/api/mcp/auth_callback', 'http://localhost:6274/oauth/callback', 'http://127.0.0.1:33418/cb']);
  assert.equal(ok.response.status, 201);
  assert.match(ok.response.headers.get('cache-control'), /no-store/);
  assert.equal(ok.body.token_endpoint_auth_method, 'none');
  assert.equal(ok.body.client_secret, undefined);
  for (const bad of ['https://evil.example/api/mcp/auth_callback', 'https://claude.ai/api/mcp/other', 'http://claude.ai/api/mcp/auth_callback', 'https://localhost/cb', 'http://localhost.evil.example/cb',
    'http://evil.example/cb', 'javascript:alert(1)', 'http://user@localhost/cb', 'http://localhost/cb#frag', `${CLAUDE}?x=1`]) {
    const { response, body } = await registerClient([bad]);
    assert.equal(response.status, 400, bad);
    assert.equal(body.error, 'invalid_redirect_uri', bad);
  }
  assert.equal((await registerClient([])).body.error, 'invalid_redirect_uri');
  assert.equal((await registerClient([CLAUDE], { token_endpoint_auth_method: 'client_secret_basic' })).body.error, 'invalid_client_metadata');
  const notJson = await request('/oauth/register', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal((await notJson.json()).error, 'invalid_client_metadata');
  assert.equal((await request('/oauth/register')).status, 405);
});

// ------------------------------------------------------------------------------------------- authorize

test('authorize GET: shows the sign-in form naming the target host, with anti-framing and no-store headers', async () => {
  const { body: client } = await registerClient();
  const { challenge } = pkce();
  const response = await request(`/oauth/authorize?${new URLSearchParams(authParams(client.client_id, challenge, { state: '"><script>x</script>' }))}`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /claude\.ai/);
  assert.match(html, /name="password"/);
  assert.ok(!html.includes('<script>x</script>'), 'state is escaped');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(response.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.match(response.headers.get('cache-control'), /no-store/);
});

test('authorize: bad client, redirect, PKCE or state is an error page and never a redirect', async () => {
  const { body: client } = await registerClient();
  const { body: other } = await registerClient(['http://localhost:9999/cb']);
  const { challenge } = pkce();
  const [payload, mac] = client.client_id.split('.');
  const tampered = `${Buffer.from(JSON.stringify({ t: 'client', r: ['https://evil.example/cb'], iat: 1 })).toString('base64url')}.${mac}`;
  const cases = [
    authParams('not-a-client', challenge),
    authParams(tampered, challenge, { redirect_uri: 'https://evil.example/cb' }),
    authParams(`${payload}.${'A'.repeat(43)}`, challenge),
    authParams(client.client_id, challenge, { redirect_uri: 'http://localhost:9999/cb' }),
    authParams(other.client_id, challenge),
    authParams(client.client_id, challenge, { code_challenge_method: 'plain' }),
    authParams(client.client_id, '', {}),
    authParams(client.client_id, challenge, { response_type: 'token' }),
    authParams(client.client_id, challenge, { scope: 'admin' }),
    authParams(client.client_id, challenge, { resource: 'https://evil.example/mcp' }),
    authParams(client.client_id, challenge, { state: 'a\nb' }),
  ];
  for (const params of cases) {
    const get = await request(`/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(get.status, 400, JSON.stringify(params).slice(0, 80));
    assert.equal(get.headers.get('location'), null);
    const post = await signIn(params);
    assert.equal(post.status, 400);
    assert.equal(post.headers.get('location'), null);
  }
});

test('authorize POST: cross-site submission is refused, wrong password re-shows the form, right password redirects with code and state', async () => {
  const { body: client } = await registerClient();
  const { challenge } = pkce();
  const params = authParams(client.client_id, challenge);
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'null', 'sec-fetch-site': 'same-site' }, { origin: 'null', 'sec-fetch-site': 'cross-site' }, { origin, 'sec-fetch-site': 'cross-site' }]) {
    const response = await signIn(params, undefined, headers);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('location'), null);
  }
  const wrong = await signIn(params, { username: 'emir', password: 'wrong' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('location'), null);
  assert.match(await wrong.text(), /Kullanıcı adı veya parola hatalı/);
  assert.equal((await signIn(params, { username: 'someone', password })).status, 401);
  const { location, code } = await authorizeCode(client.client_id, challenge);
  assert.equal(`${location.origin}${location.pathname}`, CLAUDE);
  assert.equal(location.searchParams.get('state'), 'st-1');
  assert.ok(code && code.length > 40);
});

test('authorize POST from the real page: Origin null with Sec-Fetch-Site same-origin signs in; the page keeps the origin header', async () => {
  const { body: client } = await registerClient();
  const { challenge } = pkce();
  const params = authParams(client.client_id, challenge);
  const page = await request(`/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'same-origin', 'no-referrer makes browsers send Origin: null on the form POST');
  const response = await signIn(params, undefined, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  assert.equal(response.status, 302);
  assert.ok(new URL(response.headers.get('location')).searchParams.get('code'));
});

test('attempt limit: 10 wrong passwords lock the client address, shared with the app token door', async () => {
  const { body: client } = await registerClient();
  const params = authParams(client.client_id, pkce().challenge);
  const attacker = '203.0.113.90';
  for (let i = 0; i < 11; i++) {
    const response = await signIn(params, { username: 'emir', password: 'wrong' }, { 'cf-connecting-ip': attacker });
    assert.equal(response.status, i < 10 ? 401 : 429, `attempt ${i + 1}`);
    if (i === 10) assert.ok(Number(response.headers.get('retry-after')) > 0);
  }
  assert.equal((await signIn(params, undefined, { 'cf-connecting-ip': attacker })).status, 429, 'right password is refused too');
  const appToken = await request('/auth/token', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': attacker }, body: JSON.stringify({ username: 'emir', password }) });
  assert.equal(appToken.status, 429);
  // A successful sign-in from another address clears only that address' budget.
  const patient = '203.0.113.91';
  await signIn(params, { username: 'emir', password: 'wrong' }, { 'cf-connecting-ip': patient });
  assert.equal((await signIn(params, undefined, { 'cf-connecting-ip': patient })).status, 302);
  assert.equal(await database.prepare('SELECT 1 FROM orbit_auth_attempts WHERE key = ?').bind(sha(`login:${patient}`)).first(), null);
});

// ------------------------------------------------------------------------------------------- token

test('token: code + PKCE gives a 1 h access and 90 d refresh token, stored only as domain-separated hashes', async () => {
  const tokens = await connect();
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.match(tokens.access_token, /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refresh_token, /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens.access_token.split('.')[0], tokens.refresh_token.split('.')[0], 'one family');
  const access = await database.prepare('SELECT * FROM orbit_auth_sessions WHERE token_hash = ?').bind(sha(`mcp-access:${tokens.access_token}`)).first();
  assert.equal(access.expires_at - access.created_at, 3600);
  const refresh = await database.prepare('SELECT * FROM orbit_auth_sessions WHERE token_hash = ?').bind(sha(`mcp-refresh:${sha(tokens.clientId)}:${tokens.refresh_token}`)).first();
  assert.equal(refresh.expires_at - refresh.created_at, 90 * 86400);
  const dump = JSON.stringify(await database.prepare('SELECT * FROM orbit_auth_sessions').all());
  assert.ok(!dump.includes(tokens.access_token) && !dump.includes(tokens.refresh_token));
});

test('token: wrong PKCE, wrong redirect, other client and a reused code all fail with invalid_grant', async () => {
  const { body: client } = await registerClient();
  const { body: other } = await registerClient();
  const { verifier, challenge } = pkce();
  const { code } = await authorizeCode(client.client_id, challenge);
  const expectGrant = async (response, label) => { assert.equal(response.status, 400, label); assert.equal((await response.json()).error, 'invalid_grant', label); };
  await expectGrant(await exchange(client.client_id, code, pkce().verifier), 'wrong verifier');
  await expectGrant(await exchange(client.client_id, code, 'short'), 'malformed verifier');
  await expectGrant(await exchange(client.client_id, code, verifier, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }), 'other redirect');
  await expectGrant(await exchange(other.client_id, code, verifier), 'other client');
  await expectGrant(await exchange(client.client_id, `${code.slice(0, -2)}AA`, verifier), 'forged code');
  // Failed checks did not burn the code; the first real exchange does.
  assert.equal((await exchange(client.client_id, code, verifier)).status, 200);
  await expectGrant(await exchange(client.client_id, code, verifier), 'reused code');
  assert.equal((await exchange('nope', code, verifier)).status, 401);
  const unsupported = await form('/oauth/token', { grant_type: 'password', client_id: client.client_id });
  assert.equal((await unsupported.json()).error, 'unsupported_grant_type');
  const json = await request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await json.json()).error, 'invalid_request');
});

const refreshWith = (clientId, token) => form('/oauth/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: token });

test('refresh: rotation issues a new pair in the same family and keeps working', async () => {
  const first = await connect();
  const rotated = await refreshWith(first.clientId, first.refresh_token);
  assert.equal(rotated.status, 200);
  const second = await rotated.json();
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.notEqual(second.access_token, first.access_token);
  assert.equal((await rpc(first.access_token, 'ping')).status, 200, 'older access token lives until it expires');
  assert.equal((await rpc(second.access_token, 'ping')).status, 200);
  const third = await refreshWith(first.clientId, second.refresh_token);
  assert.equal(third.status, 200);
  assert.equal((await rpc((await third.json()).access_token, 'ping')).status, 200);
});

const expireGrace = () => database.prepare("UPDATE orbit_auth_attempts SET expires_at = 0 WHERE key LIKE 'mcp-rotated:%'").run();

test('refresh grace: parallel or immediate repeats of one refresh token get the same new pair and revoke nothing', async () => {
  const first = await connect();
  const [a, b] = await Promise.all([refreshWith(first.clientId, first.refresh_token), refreshWith(first.clientId, first.refresh_token)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const [pairA, pairB] = [await a.json(), await b.json()];
  assert.equal(pairA.refresh_token, pairB.refresh_token);
  assert.equal(pairA.access_token, pairB.access_token);
  const again = await (await refreshWith(first.clientId, first.refresh_token)).json();
  assert.equal(again.refresh_token, pairA.refresh_token, 'still inside the 10 s grace');
  assert.equal((await rpc(pairA.access_token, 'ping')).status, 200);
  assert.equal((await rpc(first.access_token, 'ping')).status, 200, 'family alive');
  assert.equal((await refreshWith(first.clientId, pairA.refresh_token)).status, 200, 'the shared new pair rotates on');
});

test('refresh reuse: replaying a rotated refresh token revokes the whole family (access + refresh)', async () => {
  const first = await connect();
  const second = await (await refreshWith(first.clientId, first.refresh_token)).json();
  await expireGrace();
  const replay = await refreshWith(first.clientId, first.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
  for (const access of [first.access_token, second.access_token]) assert.equal((await rpc(access, 'ping')).status, 401, 'family access revoked');
  assert.equal((await (await refreshWith(first.clientId, second.refresh_token)).json()).error, 'invalid_grant', 'family refresh revoked');
  // Another authorization of the same client is a separate family and keeps working.
  const other = await connect();
  assert.equal((await rpc(other.access_token, 'ping')).status, 200);
});

test('refresh: a token used with another client fails (and, as a suspected leak, ends its family)', async () => {
  const tokens = await connect();
  const { body: other } = await registerClient();
  assert.equal((await (await refreshWith(other.client_id, tokens.refresh_token)).json()).error, 'invalid_grant');
  assert.equal((await rpc(tokens.access_token, 'ping')).status, 401);
  assert.equal((await (await refreshWith(tokens.clientId, tokens.refresh_token)).json()).error, 'invalid_grant');
  assert.equal((await (await refreshWith(tokens.clientId, 'A'.repeat(43))).json()).error, 'invalid_grant');
});

test('a password change (new credential version) invalidates access and refresh tokens', async () => {
  const tokens = await connect();
  assert.equal((await rpc(tokens.access_token, 'ping')).status, 200);
  await database.prepare("UPDATE orbit_auth_sessions SET credential_version = 'old' WHERE token_hash IN (?, ?)")
    .bind(sha(`mcp-access:${tokens.access_token}`), sha(`mcp-refresh:${sha(tokens.clientId)}:${tokens.refresh_token}`)).run();
  assert.equal((await rpc(tokens.access_token, 'ping')).status, 401);
  const refreshed = await form('/oauth/token', { grant_type: 'refresh_token', client_id: tokens.clientId, refresh_token: tokens.refresh_token });
  assert.equal((await refreshed.json()).error, 'invalid_grant');
});

test('signed blobs: a client_id signed under another password hash does not verify', async () => {
  const sign = await import(loadModuleUrl(new URL('../mcp/sign.ts', import.meta.url)));
  const envA = { ORBIT_AUTH_PASSWORD_HASH: passwordHash };
  const envB = { ORBIT_AUTH_PASSWORD_HASH: passwordHash.replace(/.$/, c => (c === '0' ? '1' : '0')) };
  const blob = await sign.sign(envA, { t: 'client', r: [CLAUDE] });
  assert.deepEqual((await sign.verify(envA, blob, 'client')).r, [CLAUDE]);
  assert.equal(await sign.verify(envB, blob, 'client'), null);
  assert.equal(await sign.verify(envA, blob, 'code'), null, 'type tag is checked');
});

// ------------------------------------------------------------------------------------------- /mcp transport

test('/mcp: no or wrong token is 401 with WWW-Authenticate pointing at the resource metadata; tokens do not cross doors', async () => {
  const none = await request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  const garbage = await rpc('A'.repeat(43), 'ping');
  assert.equal(garbage.status, 401);
  assert.match(garbage.headers.get('www-authenticate'), /error="invalid_token"/);
  // The native app token is not an MCP token, and an MCP token opens nothing behind the session gate.
  const app = await (await request('/auth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'emir', password }) })).json();
  assert.equal((await rpc(app.token, 'ping')).status, 401);
  const { access_token: access, refresh_token: refresh } = await connect();
  assert.equal((await request('/api/state', { headers: { authorization: `Bearer ${access}` } })).status, 401);
  assert.equal((await request('/api/state', { headers: { authorization: `Bearer ${refresh}` } })).status, 401);
  assert.equal((await rpc(refresh, 'ping')).status, 401, 'a refresh token is not an access token');
});

test('/mcp: initialize negotiates the version, notifications are 202, tools/list lists every tool', async () => {
  const { access_token: token } = await connect();
  const init = await (await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'orbit');
  const future = await (await rpc(token, 'initialize', { protocolVersion: '2099-01-01' })).json();
  assert.equal(future.result.protocolVersion, '2025-11-25');
  const note = await request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), '');
  assert.deepEqual((await (await rpc(token, 'ping')).json()).result, {});
  const list = await (await rpc(token, 'tools/list')).json();
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['orbit_bugun', 'yapilacaklari_listele', 'yapilacak_ekle', 'yapilacak_tamamla', 'not_ekle', 'notlari_ara', 'aliskanlik_isaretle', 'kibleteyn_listele', 'kibleteyn_gorev_ekle', 'kibleteyn_gorev_tamamla', 'kibleteyn_gorev_duzenle', 'kibleteyn_gorev_sil', 'takvim_listele', 'takvim_ekle', 'takvim_sil', 'orbit_bildirimleri', 'kibleteyn_odemeleri_listele', 'kibleteyn_odeme_isaretle', 'kibleteyn_odeme_ekle', 'proje_listele', 'proje_gorev_ekle', 'proje_gorev_tamamla', 'proje_gorev_duzenle', 'proje_gorev_sil', 'orbit_veri_bolumleri', 'orbit_veri_oku', 'orbit_veri_yaz', 'orbit_veri_sil', 'orbit_fitness_ozeti']);
  for (const tool of list.result.tools) { assert.equal(tool.inputSchema.type, 'object'); assert.ok(tool.description.length > 20); }
  assert.equal((await (await rpc(token, 'resources/list')).json()).error.code, -32601);
  assert.equal((await (await rpc(token, 'tools/call', { name: 'nope', arguments: {} })).json()).error.code, -32602);
  assert.equal((await rpc(token, 'ping', undefined, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
  assert.equal((await rpc(token, 'ping', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await rpc(token, 'ping', undefined, { origin: 'https://claude.ai' })).status, 200);
  const get = await request('/mcp', { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } });
  assert.equal(get.status, 405);
  const batch = await request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '[{"jsonrpc":"2.0","id":1,"method":"ping"}]' });
  assert.equal(batch.status, 400);
  const broken = await request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{nope' });
  assert.equal((await broken.json()).error.code, -32700);
});

// ------------------------------------------------------------------------------------------- tools

test('tools: personal list add / list / complete behave like the app and touch only their keys', async () => {
  const { access_token: token } = await connect();
  await seedState({ tasks: [{ id: 'keep' }], customPersonal: { todo: ['Eski iş'], buy: [], visit: [] }, personalOrder: { todo: [] }, completed: { 'personal-todo-0': true }, personalRemovedItems: ['personal-todo-1'], personalItemDetails: {} });
  const added = await call(token, 'yapilacak_ekle', { baslik: 'Faturayı öde', not: 'Ay sonu', onemli: true });
  assert.equal(added.isError, false);
  assert.match(added.text, /personal-todo-10/);
  let state = await readState();
  assert.equal((await stateRow()).revision, 6);
  assert.deepEqual(state.customPersonal.todo, ['Eski iş', 'Faturayı öde']);
  assert.deepEqual(state.personalItemDetails['personal-todo-10'], { title: 'Faturayı öde', note: 'Ay sonu', priority: 'important', source: 'claude' });
  assert.equal(state.personalOrder.todo[0], 'personal-todo-10');
  assert.ok(!state.personalOrder.todo.includes('personal-todo-1'), 'removed items stay out of the order');
  assert.deepEqual(state.tasks, [{ id: 'keep' }], 'unrelated data survives');
  const buy = await call(token, 'yapilacak_ekle', { baslik: 'Kask', liste: 'buy' });
  assert.match(buy.text, /personal-buy-26/);
  assert.deepEqual((await readState()).personalItemDetails['personal-buy-26'], { title: 'Kask', note: '', priority: 'normal', price: '', link: '', source: 'claude' });
  const list = await call(token, 'yapilacaklari_listele', { liste: 'todo' });
  assert.match(list.text.split('\n')[1], /Faturayı öde \(önemli\) · personal-todo-10/);
  assert.match(list.text, /\[x\] Tüm mevcut projelerimi/);
  assert.ok(!list.text.includes('Masaüstü bilgisayarın uygulamalar menüsünü düzenle'), 'removed default hidden');
  assert.equal((await call(token, 'yapilacaklari_listele', { liste: 'other' })).isError, true);

  const done = await call(token, 'yapilacak_tamamla', { baslik: 'faturayı' });
  assert.match(done.text, /Tamamlandı: Faturayı öde/);
  assert.equal((await readState()).completed['personal-todo-10'], true);
  const revision = (await stateRow()).revision;
  const ambiguous = await call(token, 'yapilacak_tamamla', { baslik: 'Masaüstü' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /birden çok/);
  assert.match(ambiguous.text, /personal-todo-2/);
  assert.equal((await stateRow()).revision, revision, 'ambiguous title changes nothing');
  const undo = await call(token, 'yapilacak_tamamla', { id: 'personal-todo-10', tamamlandi: false });
  assert.match(undo.text, /Yeniden açıldı/);
  assert.equal('personal-todo-10' in (await readState()).completed, false);
  assert.equal((await call(token, 'yapilacak_tamamla', { id: 'personal-todo-1' })).isError, true, 'removed item');
  assert.equal((await call(token, 'yapilacak_tamamla', { id: 'drop table' })).isError, true);
  assert.equal((await call(token, 'yapilacak_tamamla', {})).isError, true);
  assert.equal((await call(token, 'yapilacak_ekle', { baslik: '   ' })).isError, true);
  assert.equal((await call(token, 'yapilacak_ekle', { baslik: 'x'.repeat(201) })).isError, true);
  // An app still holding the old revision gets the usual 409 and merges.
  const app = await (await request('/auth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'emir', password }) })).json();
  const stale = await request('/api/state', { method: 'PUT', headers: { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ state: {}, revision: 5 }) });
  assert.equal(stale.status, 409);
  state = await readState();
  assert.equal(state.customPersonal.todo.length, 2);
});

test('tools: notes are added on top with the app shape and found by search', async () => {
  const { access_token: token } = await connect();
  await seedState({ notes: [{ id: 'n1', title: 'Eski fikir', body: 'Gezegen haritası', date: 'Dün', tone: 'blue', kind: 'idea' }] });
  const added = await call(token, 'not_ekle', { baslik: 'Repo sorusu', icerik: 'Orbit MCP nasıl çalışır?', tur: 'claude' });
  assert.equal(added.isError, false);
  const [note, old] = (await readState()).notes;
  assert.equal(old.id, 'n1');
  assert.match(note.id, /^note-[0-9a-f-]{36}$/);
  assert.deepEqual({ ...note, id: 'x' }, { id: 'x', title: 'Repo sorusu', body: 'Orbit MCP nasıl çalışır?', date: 'Şimdi · Claude', tone: 'coral', kind: 'claude', context: '', outcome: '', nextStep: '', links: [], images: [], source: 'claude' });
  await call(token, 'not_ekle', { baslik: 'Hızlı', icerik: 'x' });
  assert.equal((await readState()).notes[0].kind, 'quick');
  assert.equal((await readState()).notes[0].tone, 'violet');
  assert.equal((await call(token, 'not_ekle', { baslik: 'a', icerik: 'b', tur: 'secret' })).isError, true);
  const search = await call(token, 'notlari_ara', { sorgu: 'GEZEGEN' });
  assert.match(search.text, /1 not bulundu/);
  assert.match(search.text, /Eski fikir/);
  assert.match((await call(token, 'notlari_ara', { tur: 'claude' })).text, /Repo sorusu/);
  assert.match((await call(token, 'notlari_ara', { sorgu: 'yok-böyle-bir-şey' })).text, /bulunamadı/);
  assert.match((await call(token, 'notlari_ara', { limit: 1 })).text, /ilk 1 tanesi/);
  assert.equal((await call(token, 'notlari_ara', { limit: 500 })).isError, true);
});

test('tools: habits are ticked under foundations.days, automatic ones are refused with the manual list', async () => {
  const { access_token: token } = await connect();
  const { routeDayKey, shiftDay } = await import(loadModuleUrl(new URL('../mcp/tools/catalog.ts', import.meta.url)));
  const today = routeDayKey(new Date());
  await seedState({ foundations: { v: 1, setup: { stil: '2026-12-10' }, days: { '2020-01-01': ['dil'] } } });
  const ticked = await call(token, 'aliskanlik_isaretle', { aliskanlik: 'dil' });
  assert.equal(ticked.isError, false);
  let foundations = (await readState()).foundations;
  assert.deepEqual(foundations.days[today], ['dil']);
  assert.deepEqual(foundations.setup, { stil: '2026-12-10' }, 'other fields untouched');
  assert.equal(foundations.days['2020-01-01'], undefined, 'pruned like the native toggle');
  const yesterday = shiftDay(today, -1);
  await call(token, 'aliskanlik_isaretle', { aliskanlik: 'soz', tarih: yesterday });
  await call(token, 'aliskanlik_isaretle', { aliskanlik: 'dil', yapildi: false });
  foundations = (await readState()).foundations;
  assert.deepEqual(foundations.days[yesterday], ['soz']);
  assert.equal(foundations.days[today], undefined, 'empty day removed');
  const auto = await call(token, 'aliskanlik_isaretle', { aliskanlik: 'namaz' });
  assert.equal(auto.isError, true);
  assert.match(auto.text, /otomatik/);
  assert.match(auto.text, /dil \(Dil kontrolü\)/);
  assert.equal((await call(token, 'aliskanlik_isaretle', { aliskanlik: 'uçmak' })).isError, true);
  assert.equal((await call(token, 'aliskanlik_isaretle', { aliskanlik: 'dil', tarih: shiftDay(today, 1) })).isError, true, 'future');
  assert.equal((await call(token, 'aliskanlik_isaretle', { aliskanlik: 'dil', tarih: '2026-02-30' })).isError, true, 'invalid date');
});

test('tools: orbit_bugun summarises the route day, sleep, habits, open todos and recent notes', async () => {
  const { access_token: token } = await connect();
  const { routeDayKey } = await import(loadModuleUrl(new URL('../mcp/tools/catalog.ts', import.meta.url)));
  const today = routeDayKey(new Date());
  await seedState({
    dayRoute: { v: 1, days: { [today]: { cards: { english: 'full', sport: 'skip', book: 'mini' }, prayers: ['Sabah', 'Öğle'], life: 'Misafir geldi', bedAt: '00:30' } }, sleep: { [today]: { bed: '23:40', wake: '06:50', q: 4 } } },
    foundations: { v: 1, days: { [today]: ['dil'] } },
    customPersonal: { todo: ['Claude işi'] }, completed: { 'personal-todo-0': true },
    notes: Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, title: `Not ${i}`, body: '', date: 'Bugün', kind: 'quick' })),
  });
  const { text, isError } = await call(token, 'orbit_bugun');
  assert.equal(isError, false);
  assert.match(text, new RegExp(`Bugün: ${today}`));
  assert.match(text, /İngilizce tam/);
  assert.match(text, /Spor atlandı/);
  assert.match(text, /Namaz: 2\/5 \(Sabah, Öğle\)/);
  assert.match(text, /Hayat oldu: Misafir geldi/);
  assert.match(text, /yatış 23:40, kalkış 06:50, kalite 4/);
  assert.match(text, /\[x\] Dil kontrolü · dil/);
  assert.match(text, /\[ \] Sabah sporu/);
  // Native daySatisfies: English played and no game before it; tonight's bed 00:30 is past 00:00.
  assert.match(text, /\[x\] İngilizce B2, bilim/);
  assert.match(text, /\[ \] Uyku düzeni/);
  const state = await readState();
  state.dayRoute.days[today] = { ...state.dayRoute.days[today], funBroke: true, bedAt: '23:50' };
  await seedState(state);
  const again = (await call(token, 'orbit_bugun')).text;
  assert.match(again, /\[ \] İngilizce B2, bilim/);
  assert.match(again, /\[x\] Uyku düzeni/);
  assert.match(text, /Claude işi · personal-todo-9/);
  assert.ok(!text.includes('Tüm mevcut projelerimi'), 'completed todo is not open');
  assert.match(text, /Not 9 /);
  assert.ok(!text.includes('Not 10'), 'only the last 10 notes');
});

test('tools: a write that would pass 512 KB is refused and nothing is stored', async () => {
  const { access_token: token } = await connect();
  await seedState({ filler: 'x'.repeat(512 * 1024 - 5000) });
  const before = await stateRow();
  const result = await call(token, 'not_ekle', { baslik: 'Büyük', icerik: 'y'.repeat(19000) });
  assert.equal(result.isError, true);
  assert.match(result.text, /512 KB/);
  assert.equal((await stateRow()).revision, before.revision);
});

// ------------------------------------------------------------------------------------------- units

test('mutateState retries on a revision conflict and gives up after 3 retries', async () => {
  const { mutateState } = await import(loadModuleUrl(new URL('../mcp/state.ts', import.meta.url)));
  const fakeDb = (failures) => {
    let revision = 7, writes = 0;
    return {
      reads: () => revision,
      prepare: sql => ({ bind: (...args) => ({ first: async () => {
        if (sql.startsWith('SELECT')) return { state_json: JSON.stringify({ n: revision }), revision, updated_at: '' };
        writes++;
        if (writes <= failures) { revision++; return null; } // someone else wrote in between
        assert.equal(args[2], revision, 'compares the revision it read');
        return { revision: ++revision };
      } }) }),
    };
  };
  const db = fakeDb(2);
  const seen = [];
  const text = await mutateState(db, draft => { seen.push(draft.n); draft.touched = true; return { text: 'ok' }; });
  assert.equal(text, 'ok');
  assert.deepEqual(seen, [7, 8, 9], 'each retry starts from the newer row');
  await assert.rejects(mutateState(fakeDb(10), () => ({ text: 'never' })), /başka bir cihazdan/);
});

test('route day: Europe/Istanbul, starts at 04:00', async () => {
  const { routeDayKey } = await import(loadModuleUrl(new URL('../mcp/tools/catalog.ts', import.meta.url)));
  assert.equal(routeDayKey(new Date('2026-12-16T00:59:00Z')), '2026-12-15'); // 03:59 Istanbul
  assert.equal(routeDayKey(new Date('2026-12-16T01:00:00Z')), '2026-12-16'); // 04:00 Istanbul
  assert.equal(routeDayKey(new Date('2026-12-16T20:59:00Z')), '2026-12-16'); // 23:59 Istanbul
  assert.equal(routeDayKey(new Date('2026-12-16T21:30:00Z')), '2026-12-16'); // 00:30 next day, still this route day
});

test('personal defaults are an exact copy of personalLists in app/page.tsx', async () => {
  const { PERSONAL_DEFAULTS } = await import(loadModuleUrl(new URL('../mcp/tools/catalog.ts', import.meta.url)));
  const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
  const start = page.indexOf('const personalLists = {');
  const block = page.slice(start, page.indexOf('};', start));
  for (const list of ['todo', 'buy', 'visit']) {
    const line = block.split(/\r?\n/).find(entry => entry.trimStart().startsWith(`${list}:`));
    const items = new Function(`return ${line.slice(line.indexOf('items: ') + 7, line.lastIndexOf(']') + 1)}`)();
    assert.deepEqual([...PERSONAL_DEFAULTS[list]], items, list);
  }
});

// ------------------------------------------------------------------------------------------- Kıbleteyn

test('Kıbleteyn seed data is an exact copy of departments, programCategories and programs in app/page.tsx', async () => {
  const data = await import(loadModuleUrl(new URL('../mcp/tools/kibleteyn-data.ts', import.meta.url)));
  const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
  const grab = start => { const i = page.indexOf(start); return page.slice(page.indexOf('[', i), page.indexOf('\n];', i) + 2); };
  const evaluate = source => new Function(`return ${source.replace(/icon: \w+, /g, '').replace(/progress: \d+, (summary)/g, '$1')}`)();
  assert.deepEqual(evaluate(grab('const departments = [')).map(({ id, title, summary, tasks }) => ({ id, title, summary, tasks })), JSON.parse(JSON.stringify(data.DEPARTMENTS)));
  assert.deepEqual(evaluate(grab('const programCategories = [')), JSON.parse(JSON.stringify(data.TOUR_CATEGORIES)));
  assert.deepEqual(evaluate(grab('const programs: Program[] = [')), JSON.parse(JSON.stringify(data.SEED_TOURS)));
});

test('Kıbleteyn: listing shows departments and tours with ids', async () => {
  const { access_token: token } = await connect();
  await seedState({ customPrograms: [{ id: 'program-1700000000000', title: 'Ocak Umresi', range: '10–15 OCA', status: 'Taslak' }], removedProgramIds: ['p2'], completed: { 'dept-web-0': true } });
  const overview = (await call(token, 'kibleteyn_listele')).text;
  assert.match(overview, /Genel Operasyon \(general\): 0\/5/);
  assert.match(overview, /Web Sitesi \(web\): 1\/21/);
  assert.match(overview, /1–4 Eylül Programı \(p1\)/);
  assert.match(overview, /Ocak Umresi \(program-1700000000000\)/);
  assert.ok(!overview.includes('(p2)'), 'removed tour hidden');
  const web = (await call(token, 'kibleteyn_listele', { departman: 'web' })).text;
  assert.match(web, /\[x\] Turasistan ve web sitesini senkron hale getir · dept-web-0/);
  const vize = (await call(token, 'kibleteyn_listele', { tur: 'Ocak Umresi', kategori: 'Vize' })).text;
  assert.match(vize, /Nusuk'ta grup oluştur · program-program-1700000000000-0-0/);
  assert.ok(!vize.includes('Diyanet'), 'category filter');
  assert.equal((await call(token, 'kibleteyn_listele', { departman: 'web', tur: 'p1' })).isError, true);
  assert.equal((await call(token, 'kibleteyn_listele', { tur: 'p9' })).isError, true);
  assert.equal((await call(token, 'kibleteyn_listele', { departman: 'hr' })).isError, true);
});

test('Kıbleteyn: a department task goes on top and every done mark moves with its task', async () => {
  const { access_token: token } = await connect();
  await seedState({ completed: { 'dept-general-0': true, 'dept-general-4': true, 'dept-web-0': true, 'personal-todo-0': true } });
  const added = await call(token, 'kibleteyn_gorev_ekle', { departman: 'general', baslik: 'Rehber listesini güncelle' });
  assert.match(added.text, /dept-general-0/);
  const state = await readState();
  assert.deepEqual(state.customDepartmentTasks, { general: ['Rehber listesini güncelle'] });
  assert.deepEqual(state.departmentRemovedTasks, { general: [] });
  assert.deepEqual(state.completed, { 'dept-general-1': true, 'dept-general-5': true, 'dept-web-0': true, 'personal-todo-0': true });
  const list = (await call(token, 'kibleteyn_listele', { departman: 'general' })).text.split('\n');
  assert.match(list[1], /\[ \] Rehber listesini güncelle · dept-general-0/);
  assert.match(list[2], /\[x\] 14 Aralık/);
  assert.match(list[6], /\[x\] WhatsApp mesaj taslağı hazırla · dept-general-5/);
});

test('Kıbleteyn edge: adding a wording that was removed un-hides it, and marks still land on the right tasks', async () => {
  const { access_token: token } = await connect();
  // Visible: 14 Aralık(0), Çanta stokla(1), Uygulama(2), WhatsApp(3); "Ravza sistemi yap" is hidden.
  await seedState({ departmentRemovedTasks: { general: ['Ravza sistemi yap'] }, completed: { 'dept-general-1': true, 'dept-general-3': true } });
  await call(token, 'kibleteyn_gorev_ekle', { departman: 'general', baslik: 'Ravza sistemi yap' });
  // Now: Ravza(new, 0), 14 Aralık(1), Ravza(built-in, 2), Çanta stokla(3), Uygulama(4), WhatsApp(5).
  assert.deepEqual((await readState()).completed, { 'dept-general-3': true, 'dept-general-5': true });
  const list = (await call(token, 'kibleteyn_listele', { departman: 'general' })).text;
  assert.match(list, /\[x\] Çanta stokla · dept-general-3/);
  assert.match(list, /\[x\] WhatsApp mesaj taslağı hazırla · dept-general-5/);
  assert.match(list, /\[ \] Ravza sistemi yap · dept-general-2/);
});

test('Kıbleteyn: a tour task goes on top of its category; other categories and tours keep their marks', async () => {
  const { access_token: token } = await connect();
  // "Çıktı al" (Diyanet Kartı, built-in index 5) is hidden for p1, so "Kaşe / imza tamamla" is at 5.
  await seedState({ programRemovedTasks: { p1: ['Çıktı al'] }, completed: { 'program-p1-0-0': true, 'program-p1-1-2': true, 'program-p1-1-5': true, 'program-p2-0-0': true } });
  assert.equal((await call(token, 'kibleteyn_gorev_ekle', { tur: 'p1', baslik: 'x' })).isError, true, 'category required');
  assert.equal((await call(token, 'kibleteyn_gorev_ekle', { departman: 'web', tur: 'p1', kategori: 'Vize', baslik: 'x' })).isError, true);
  assert.equal((await call(token, 'kibleteyn_gorev_ekle', { tur: 'p9', kategori: 'Vize', baslik: 'x' })).isError, true);
  const added = await call(token, 'kibleteyn_gorev_ekle', { tur: 'p1', kategori: 'Vize', baslik: 'Çıktı al' });
  assert.match(added.text, /program-p1-0-0/);
  const state = await readState();
  assert.deepEqual(state.programExtraTasks, { p1: { Vize: ['Çıktı al'] } });
  assert.deepEqual(state.programRemovedTasks, { p1: [] });
  // Vize: +1. Diyanet: "Çıktı al" re-appears at 5, so "Kaşe / imza tamamla" moves to 6. p2 untouched.
  assert.deepEqual(state.completed, { 'program-p1-0-1': true, 'program-p1-1-2': true, 'program-p1-1-6': true, 'program-p2-0-0': true });
  const diyanet = (await call(token, 'kibleteyn_listele', { tur: 'p1', kategori: 'Diyanet Kartı' })).text;
  assert.match(diyanet, /\[x\] Kaşe \/ imza tamamla · program-p1-1-6/);
});

test('Kıbleteyn: complete by id or title, ambiguous titles return candidates and change nothing', async () => {
  const { access_token: token } = await connect();
  await seedState({});
  const ambiguous = await call(token, 'kibleteyn_gorev_tamamla', { baslik: 'WhatsApp grubu oluştur' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /program-p1-3-0/);
  assert.equal((await stateRow()).revision, 5);
  const byTour = await call(token, 'kibleteyn_gorev_tamamla', { baslik: 'WhatsApp grubu oluştur', tur: 'p3' });
  assert.match(byTour.text, /Tamamlandı: WhatsApp grubu oluştur \(14–18 Aralık Umre \/ WhatsApp\) · program-p3-3-0/);
  const byTitle = await call(token, 'kibleteyn_gorev_tamamla', { baslik: 'broşür' });
  assert.match(byTitle.text, /dept-web-18/);
  await call(token, 'kibleteyn_gorev_tamamla', { id: 'dept-design-0' });
  let completed = (await readState()).completed;
  assert.deepEqual(completed, { 'program-p3-3-0': true, 'dept-web-18': true, 'dept-design-0': true });
  await call(token, 'kibleteyn_gorev_tamamla', { id: 'dept-design-0', tamamlandi: false });
  completed = (await readState()).completed;
  assert.equal('dept-design-0' in completed, false);
  assert.match((await call(token, 'kibleteyn_gorev_tamamla', { id: 'dept-web-18' })).text, /Zaten tamamlanmış/);
  assert.equal((await call(token, 'kibleteyn_gorev_tamamla', { id: 'dept-design-1' })).isError, true, 'out of range');
  assert.equal((await call(token, 'kibleteyn_gorev_tamamla', { id: 'personal-todo-0' })).isError, true, 'not a Kıbleteyn id');
  assert.equal((await call(token, 'kibleteyn_gorev_tamamla', { baslik: 'olmayan görev' })).isError, true);
});

test('a revoked family is not brought back by a refresh token that was still stored', async () => {
  const tokens = await connect();
  const family = tokens.refresh_token.split('.')[0];
  const familyKey = sha(`mcp-family:${family}`);
  await database.prepare('DELETE FROM orbit_auth_sessions WHERE token_hash = ?').bind(familyKey).run();
  const before = (await database.prepare('SELECT COUNT(*) AS n FROM orbit_auth_sessions').first()).n;
  const refreshed = await refreshWith(tokens.clientId, tokens.refresh_token);
  assert.equal((await refreshed.json()).error, 'invalid_grant');
  assert.equal(await database.prepare('SELECT 1 FROM orbit_auth_sessions WHERE token_hash = ?').bind(familyKey).first(), null, 'family stays deleted');
  assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM orbit_auth_sessions').first()).n, before - 1, 'no new tokens, the used refresh is gone');
  assert.equal((await rpc(tokens.access_token, 'ping')).status, 401);
});

test('redirects: loopback host is canonicalised, short and numeric loopback forms are refused', async () => {
  const { response, body } = await registerClient(['http://LOCALHOST:6274/cb', 'http://127.0.0.1:80/x']);
  assert.equal(response.status, 201);
  assert.deepEqual(body.redirect_uris, ['http://localhost:6274/cb', 'http://127.0.0.1/x']);
  const { verifier, challenge } = pkce();
  const params = authParams(body.client_id, challenge, { redirect_uri: 'http://LocalHost:6274/cb' });
  const signed = await signIn(params);
  assert.equal(signed.status, 302);
  const location = new URL(signed.headers.get('location'));
  assert.equal(`${location.origin}${location.pathname}`, 'http://localhost:6274/cb');
  const exchanged = await exchange(body.client_id, location.searchParams.get('code'), verifier, { redirect_uri: 'http://localhost:6274/cb' });
  assert.equal(exchanged.status, 200);
  for (const bad of ['http://127.1/cb', 'http://2130706433/cb', 'http://0x7f.0.0.1/cb', 'http://127.0.0.01/cb', 'http://[::1]/cb', 'http://localhost.:1/cb', 'http://loc%61lhost/cb']) {
    assert.equal((await registerClient([bad])).body.error, 'invalid_redirect_uri', bad);
  }
});

test('tool arguments outside the schema are refused (additionalProperties: false)', async () => {
  const { access_token: token } = await connect();
  const list = await (await rpc(token, 'tools/list')).json();
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  await seedState({});
  const typo = await call(token, 'yapilacak_ekle', { baslik: 'x', onemlii: true });
  assert.equal(typo.isError, true);
  assert.match(typo.text, /Bilinmeyen alan: onemlii/);
  assert.equal((await stateRow()).revision, 5, 'nothing written');
  assert.equal((await call(token, 'orbit_bugun', { x: 1 })).isError, true);
});

// ------------------------------------------------------------------------------------------- calendar

async function connectGoogle() {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(googleKey).digest(), iv);
  cipher.setAAD(Buffer.from('orbit-google-calendar:emir'));
  const token = Buffer.concat([cipher.update('refresh'), cipher.final(), cipher.getAuthTag()]);
  await database.prepare('INSERT OR REPLACE INTO orbit_google_calendar_credentials (owner, refresh_token_ciphertext, refresh_token_iv) VALUES (?, ?, ?)').bind('emir', token.toString('base64url'), iv.toString('base64url')).run();
}
function fakeGoogle(items = [], fail = false) {
  const seen = [];
  google = async request => {
    const url = new URL(request.url);
    if (url.hostname === 'oauth2.googleapis.com') return MfResponse.json({ access_token: 'access' });
    seen.push({ method: request.method, url, body: request.method === 'POST' ? await request.json() : null });
    if (fail) return new MfResponse('{}', { status: 500 });
    if (request.method === 'GET') return MfResponse.json({ items });
    return request.method === 'DELETE' ? new MfResponse(null, { status: 204 }) : MfResponse.json({ id: 'g-new', htmlLink: 'https://calendar.google.com/x' });
  };
  return seen;
}

test('takvim: works without Google and says so; days, times and bad input', async () => {
  const { access_token: token } = await connect();
  await database.prepare('DELETE FROM orbit_google_calendar_credentials').run();
  await seedState({ notes: ['keep'], settings: { subscriptions: [{ id: 's1', name: 'Müzik', amount: 60, currency: 'TRY', nextDate: '2027-01-08' }, { id: 's2', name: 'Bitmiş', amount: 1, nextDate: '2027-01-05', active: false }, { id: 's3', name: 'Sonra', amount: 1, nextDate: '2027-01-09' }, { id: 's4', nextDate: 'bozuk' }] }, calendarEvents: { '2027-01-03': [{ id: 'e2', title: 'Geç', time: '15:00', duration: '30 dk' }, { id: 'e1', title: 'Erken', time: 'Saat yok', duration: 'Süre yok' }], '2027-01-09': [{ id: 'far', title: 'Uzak' }], '2027-01-04': 'bozuk' } });
  const list = await call(token, 'takvim_listele', { baslangic: '2027-01-02', gun: 7 });
  assert.equal(list.isError, false);
  assert.match(list.text, /2027-01-03 Pazar\n- tüm gün Erken · Orbit · e1\n- 15:00 Geç \(30 dk\) · Orbit · e2/);
  assert.doesNotMatch(list.text, /Uzak|Bitmiş|Sonra/);
  assert.match(list.text, /Abonelik ödemeleri:\n- 2027-01-08 Müzik · 60 TRY/);
  assert.match(list.text, /Google Takvim okunamadı/);
  const added = await call(token, 'takvim_ekle', { baslik: 'Diş', tarih: '2027-01-03', saat: '09:30' });
  assert.match(added.text, /Takvime eklendi: Diş · 2027-01-03 Pazar 09:30.*Google Takvim’e kopyalanamadı/);
  let state = await readState();
  assert.equal(state.calendarEvents['2027-01-03'].length, 3);
  assert.deepEqual(state.notes, ['keep']);
  assert.match((await call(token, 'takvim_ekle', { baslik: ' diş ', tarih: '2027-01-03', saat: '09:30' })).text, /Zaten takvimde/);
  state = await readState();
  assert.equal(state.calendarEvents['2027-01-03'].length, 3);
  for (const bad of [{ baslik: 'x', tarih: '2027-02-30' }, { baslik: 'x', tarih: '2027-01-03', saat: '9:30' }, { baslik: 'x', tarih: '2027-01-03', saat: '24:00' }, { tarih: '2027-01-03' }]) assert.equal((await call(token, 'takvim_ekle', bad)).isError, true, JSON.stringify(bad));
  assert.equal((await call(token, 'takvim_listele', { baslangic: 'yarın' })).isError, true);
});

test('takvim: Google events are merged once, the Google copy is silent, delete removes both', async () => {
  const { access_token: token } = await connect();
  await connectGoogle();
  await seedState({ calendarEvents: { '2027-01-03': [{ id: 'e1', title: 'Ortak', time: '10:00', duration: '60 dk', googleEventId: 'g1' }], '2027-02-01': [{ id: 'moved', title: 'Taşındı', time: '10:00', googleEventId: 'g3' }] } });
  let seen = fakeGoogle([
    { id: 'g1', summary: 'Ortak', start: { dateTime: '2027-01-03T07:00:00Z' }, end: { dateTime: '2027-01-03T08:00:00Z' } },
    { id: 'gx', summary: 'Kimlikle', start: { date: '2027-01-03' }, extendedProperties: { private: { orbitEventId: 'e1' } } },
    { id: 'g3', summary: 'Eski gün', start: { date: '2027-01-04' } },
    { id: 'g2', summary: 'Google’dan', start: { dateTime: '2027-01-03T21:30:00Z' }, end: { dateTime: '2027-01-03T22:15:00Z' } },
    { id: 'g4', status: 'cancelled', start: { date: '2027-01-03' } },
  ]);
  const list = await call(token, 'takvim_listele', { baslangic: '2027-01-02' });
  assert.equal(list.text.match(/Ortak/g).length, 1);
  assert.doesNotMatch(list.text, /Kimlikle|Eski gün|g4|Uyarı/);
  assert.match(list.text, /2027-01-04 Pazartesi\n- 00:30 Google’dan \(45 dk\) · Google · g2/, 'Istanbul day');
  assert.equal(seen[0].url.searchParams.get('timeMin'), '2027-01-02T00:00:00+03:00');

  seen = fakeGoogle();
  assert.match((await call(token, 'takvim_ekle', { baslik: 'Toplantı', tarih: '2027-01-05', saat: '14:00', sure_dk: 30 })).text, /Google Takvim’e de kopyalandı/);
  const post = seen.find(entry => entry.method === 'POST').body;
  assert.deepEqual(post.reminders, { useDefault: false, overrides: [] });
  assert.equal(post.start.dateTime, '2027-01-05T11:00:00.000Z');
  assert.equal(post.end.dateTime, '2027-01-05T11:30:00.000Z');
  const [event] = (await readState()).calendarEvents['2027-01-05'];
  assert.equal(post.extendedProperties.private.orbitEventId, event.id);
  assert.deepEqual({ ...event, id: 0 }, { id: 0, title: 'Toplantı', tone: 'violet', time: '14:00', duration: '30 dk', description: '', source: 'Orbit', googleEventId: 'g-new', htmlLink: 'https://calendar.google.com/x' });

  seen = fakeGoogle();
  assert.match((await call(token, 'takvim_sil', { id: event.id })).text, /Takvimden silindi: Toplantı/);
  assert.equal(seen[0].method, 'DELETE');
  assert.match(seen[0].url.pathname, /g-new$/);
  assert.deepEqual((await readState()).calendarEvents['2027-01-05'], []);
  assert.equal((await call(token, 'takvim_sil', { id: 'yok' })).isError, true);

  fakeGoogle([], true);
  assert.match((await call(token, 'takvim_listele', { baslangic: '2027-01-02' })).text, /Ortak[\s\S]*Google Takvim okunamadı/);
  assert.match((await call(token, 'takvim_ekle', { baslik: 'Tek', tarih: '2027-01-06' })).text, /kopyalanamadı/);
  assert.equal((await readState()).calendarEvents['2027-01-06'][0].time, 'Saat yok');
});

test('orbit_bildirimleri: reads and switches only settings.notifications', async () => {
  const { access_token: token } = await connect();
  await seedState({ settings: { notifications: true, sound: true } });
  assert.match((await call(token, 'orbit_bildirimleri')).text, /açık/);
  assert.equal((await stateRow()).revision, 5);
  assert.match((await call(token, 'orbit_bildirimleri', { acik: false })).text, /kapalı/);
  assert.deepEqual((await readState()).settings, { notifications: false, sound: true });
  assert.equal((await call(token, 'orbit_bildirimleri', { acik: 'evet' })).isError, true);
});

test('alınacak ödemeler: list, mark and add keep every other record and key', async () => {
  const before = [
    { id: 'rc-1', title: 'eski', amount: 100.5, received: true, createdAt: 1 },
    { id: 'rc-2', title: 'yemek', amount: 240, received: false, createdAt: 2, extra: 'kept' },
    { id: 'rc-3', title: 'dosyalar', amount: 255, received: false, createdAt: 3 },
  ];
  await seedState({ kibleteynReceivables: before, other: { x: 1 } });
  const { access_token: token } = await connect();
  const listed = (await call(token, 'kibleteyn_odemeleri_listele')).text;
  assert.match(listed, /2 açık, toplam 495 TL/);
  assert.ok(listed.indexOf('rc-3') < listed.indexOf('rc-2') && listed.indexOf('rc-2') < listed.indexOf('rc-1'));
  assert.match((await call(token, 'kibleteyn_odeme_isaretle', { id: 'rc-2' })).text, /^Alındı.*açık toplam 255 TL/);
  assert.match((await call(token, 'kibleteyn_odeme_isaretle', { id: 'rc-2' })).text, /Zaten alındı/);
  assert.equal((await call(token, 'kibleteyn_odeme_isaretle', { id: 'rc-9' })).isError, true);
  await call(token, 'kibleteyn_odeme_isaretle', { id: 'rc-2', alindi: false });
  assert.match((await call(token, 'kibleteyn_odemeleri_listele')).text, /2 açık/);
  for (const bad of [{ tutar: 0, ne_icin: 'x' }, { tutar: '90', ne_icin: 'x' }, { tutar: 90 }]) assert.equal((await call(token, 'kibleteyn_odeme_ekle', bad)).isError, true, JSON.stringify(bad));
  assert.match((await call(token, 'kibleteyn_odeme_ekle', { tutar: 90.456, ne_icin: 'kargo' })).text, /90,46 TL · kargo · rc-/);
  assert.match((await call(token, 'kibleteyn_odemeleri_listele')).text, /3 açık, toplam 585,46 TL/);
});

test('project seed is an exact copy of projectSeed in app/page.tsx', () => {
  const grab = (file, marker) => { const source = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r/g, ''); const from = source.indexOf('[\n', source.indexOf(marker)); return source.slice(from, source.indexOf('\n];', from)); };
  assert.equal(grab('../mcp/tools/projeler.ts', 'export const PROJECT_SEED'), grab('../app/page.tsx', 'const projectSeed'));
});

test('generic data tools: read, add, edit, delete without wiping sections', async () => {
  await seedState({ notes: [{ id: 'note-a', title: 'Eski', body: 'uzun içerik', kind: 'quick' }], mobileNav: ['home', 'notes'], custom: { keep: 1 } });
  const { access_token: token } = await connect();
  const write = (yol, islem, deger) => call(token, 'orbit_veri_yaz', { yol, islem, deger_json: JSON.stringify(deger) });
  assert.match((await call(token, 'orbit_veri_bolumleri')).text, /hubLinks/);
  assert.match((await call(token, 'orbit_veri_oku', { yol: ['notes', 'note-a'] })).text, /uzun içerik/);
  assert.ok(!(await write(['hubLinks'], 'ekle', { url: 'https://github.com/a/b', title: 'Depo' })).isError);
  assert.ok(!(await write(['notes', 'note-a'], 'birlestir', { title: 'Yeni' })).isError);
  assert.ok(!(await write(['dayRoute', 'days', '2026-01-02', 'prayers'], 'ekle', 'fajr')).isError);
  for (const [yol, islem, deger] of [[['notes'], 'ayarla', []], [['notes', 'note-a'], 'ayarla', {}], [['custom'], 'ayarla', 5], [['removedProgramIds'], 'ekle', 'p1'], [['customPersonal', 'todo'], 'ekle', 'x'], [['__proto__', 'x'], 'ayarla', 1]]) {
    assert.ok((await write(yol, islem, deger)).isError, yol.join('/'));
  }
  assert.ok((await call(token, 'orbit_veri_sil', { yol: ['notes'] })).isError);
  let state = await readState();
  assert.equal(state.notes[0].title, 'Yeni');
  assert.equal(state.notes[0].body, 'uzun içerik');
  assert.equal(state.hubLinks[0].platform, 'github');
  assert.deepEqual(state.dayRoute.days['2026-01-02'].prayers, ['fajr']);
  assert.ok(!(await call(token, 'orbit_veri_sil', { yol: ['notes', 'note-a'] })).isError);
  assert.ok(!(await call(token, 'orbit_veri_sil', { yol: ['tours', 'p1'] })).isError);
  assert.ok(!(await call(token, 'orbit_fitness_ozeti')).isError);
  state = await readState();
  assert.deepEqual(state.notes, []);
  assert.deepEqual(state.removedProgramIds, ['p1']);
  assert.deepEqual(state.custom, { keep: 1 });
});

test('task edit and delete keep done marks on the right task', async () => {
  await seedState({ completed: { 'dept-general-1': true, 'project-pos-1': true } });
  const { access_token: token } = await connect();
  assert.ok(!(await call(token, 'kibleteyn_gorev_duzenle', { id: 'dept-general-1', baslik: 'Yeni ad' })).isError);
  assert.ok(!(await call(token, 'kibleteyn_gorev_sil', { id: 'dept-general-0' })).isError);
  assert.match((await call(token, 'kibleteyn_listele', { departman: 'general' })).text, /\[x\] Yeni ad · dept-general-0/);
  assert.ok(!(await call(token, 'proje_gorev_ekle', { proje: 'pos', baslik: 'Ek iş' })).isError);
  assert.match((await call(token, 'proje_listele', { proje: 'pos' })).text, /\[x\] Home etkileşimleri · project-pos-2/);
  assert.ok(!(await call(token, 'proje_gorev_duzenle', { id: 'project-pos-0', baslik: 'Ek iş 2' })).isError);
  assert.ok(!(await call(token, 'proje_gorev_sil', { id: 'project-pos-0' })).isError);
  assert.match((await call(token, 'proje_listele', { proje: 'pos' })).text, /\[x\] Home etkileşimleri · project-pos-1/);
});
