import { readBounded } from '../auth/gate';
import { tools, toolByName } from './tools';
import { ToolError, type Json } from './tools/types';

// Streamable HTTP transport, stateless: every POST carries one JSON-RPC message and gets one JSON
// answer (no SSE stream, no session id). Notifications and client responses get 202 with no body.
export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST = SUPPORTED_VERSIONS[0];
const MAX_BODY = 256 * 1024;
const SERVER_INFO = { name: 'orbit', title: 'Orbit', version: '1.1.0' };
const INSTRUCTIONS = 'Orbit, kullanıcının kişisel işletim sistemi: yapılacaklar/alınacaklar/gezilecekler listeleri, notlar, Gün Rotası ve Temeller alışkanlıkları. Hub, projeler, turlar, program ve diğer tüm bölümler: orbit_veri_bolumleri, orbit_veri_oku, orbit_veri_yaz. Silme araçlarını kullanıcıya sormadan çağırma. Güne bakmak için orbit_bugun, takvim için takvim_listele ile başla. Yazan araçlar uygulamalarla aynı veriyi değiştirir; kullanıcı açıkça istemedikçe kayıt ekleme.';

type Id = string | number | null;
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (id: Id, result: unknown) => Response.json({ jsonrpc: '2.0', id, result }, { headers });
const fail = (id: Id, code: number, message: string, status = 200) => Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers });

export async function handleRpc(request: Request, db: D1Database, now = new Date()): Promise<Response> {
  const version = request.headers.get('mcp-protocol-version');
  if (version && !SUPPORTED_VERSIONS.includes(version)) return fail(null, -32600, `Desteklenmeyen MCP-Protocol-Version: ${version}`, 400);
  const text = await readBounded(request, 'application/json', MAX_BODY);
  if (text === null) return fail(null, -32700, 'application/json gövde gerekli (en fazla 256 KB).', 400);
  let message: unknown;
  try { message = JSON.parse(text); } catch { return fail(null, -32700, 'Geçersiz JSON.', 400); }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(null, -32600, 'Tek bir JSON-RPC mesajı gönder (toplu istek desteklenmiyor).', 400);
  const { jsonrpc, id, method, params } = message as Json;
  if (jsonrpc !== '2.0') return fail(null, -32600, 'jsonrpc "2.0" olmalı.', 400);
  const hasId = 'id' in (message as Json);
  // A client's answer to a server request, or a notification: accepted, nothing to say.
  if (method === undefined && hasId && ('result' in (message as Json) || 'error' in (message as Json))) return new Response(null, { status: 202, headers });
  if (typeof method !== 'string') return fail(hasId ? id as Id : null, -32600, 'method gerekli.', 400);
  if (!hasId) return new Response(null, { status: 202, headers });
  if (id === null || (typeof id !== 'string' && typeof id !== 'number')) return fail(null, -32600, 'id metin ya da sayı olmalı.', 400);
  const args = params && typeof params === 'object' && !Array.isArray(params) ? params as Json : {};

  switch (method) {
    case 'initialize': {
      const asked = typeof args.protocolVersion === 'string' ? args.protocolVersion : '';
      return reply(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : LATEST,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
    case 'tools/call': {
      const tool = typeof args.name === 'string' ? toolByName.get(args.name) : undefined;
      if (!tool) return fail(id, -32602, `Bilinmeyen araç: ${typeof args.name === 'string' ? args.name : '(yok)'}`);
      const input = args.arguments === undefined ? {} : args.arguments;
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(id, -32602, 'arguments bir nesne olmalı.');
      // Schemas say additionalProperties: false; an unknown field is refused (a typo would otherwise be silently ignored).
      const unknown = Object.keys(input).filter(key => !(key in tool.inputSchema.properties));
      if (unknown.length) return reply(id, { content: [{ type: 'text', text: `Bilinmeyen alan: ${unknown.join(', ')}. Geçerli alanlar: ${Object.keys(tool.inputSchema.properties).join(', ') || '(yok)'}.` }], isError: true });
      try {
        const output = await tool.run(input as Json, { db, now });
        return reply(id, { content: [{ type: 'text', text: output }], isError: false });
      } catch (error) {
        if (error instanceof ToolError) return reply(id, { content: [{ type: 'text', text: error.message }], isError: true });
        console.error('MCP tool failed', tool.name, error instanceof Error ? error.message : 'unknown error');
        return reply(id, { content: [{ type: 'text', text: 'Orbit verisine şu anda ulaşılamıyor; biraz sonra tekrar dene.' }], isError: true });
      }
    }
    default:
      return fail(id, -32601, `Desteklenmeyen yöntem: ${method}`);
  }
}
