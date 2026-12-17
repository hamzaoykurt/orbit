// The consent + sign-in page of /oauth/authorize. Everything user-controlled is escaped.
const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const style = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f2ee;color:#1d1b19;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(380px,calc(100vw - 32px));background:#fff;border:1px solid #e4e0d8;border-radius:14px;padding:26px}
h1{font-size:19px;margin:0 0 6px}p{margin:0 0 14px;color:#57524b}.host{font-weight:600;color:#1d1b19;word-break:break-all}
label{display:block;font-size:13px;margin:12px 0 4px;color:#57524b}input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #d6d1c7;border-radius:9px;font:inherit}
button{margin-top:18px;width:100%;padding:11px;border:0;border-radius:9px;background:#1d1b19;color:#fff;font:600 15px system-ui,sans-serif;cursor:pointer}
.error{background:#fbeaea;color:#8a1f1f;border-radius:9px;padding:9px 12px;margin:0 0 12px}.small{font-size:12px;margin-top:14px}`;

export function securityHeaders(formTarget?: string): HeadersInit {
  // A browser applies form-action to the redirect after the POST too, so the client's origin is allowed there.
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? ` ${formTarget}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    // Not no-referrer: with it, browsers send `Origin: null` on the form POST and the same-origin
    // check below would refuse the owner's own sign-in. same-origin never leaks the URL elsewhere.
    'Referrer-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}

const page = (body: string) => `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Orbit bağlantısı</title><style>${style}</style></head><body><main>${body}</main></body></html>`;

/** Shown when the request itself is unusable: nothing is redirected anywhere. */
export function errorPage(message: string, status = 400) {
  return new Response(page(`<h1>Bağlantı kurulamadı</h1><p>${escape(message)}</p><p class="small">Bu pencereyi kapatıp bağlantıyı uygulamadan yeniden başlat.</p>`), { status, headers: securityHeaders() });
}

export function authorizePage(options: { params: Record<string, string>; host: string; clientName?: string; formTarget: string; error?: string; status?: number; retryAfter?: number }) {
  const hidden = Object.entries(options.params).map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join('');
  const who = options.clientName ? `${escape(options.clientName)} (<span class="host">${escape(options.host)}</span>)` : `<span class="host">${escape(options.host)}</span>`;
  const body = `<h1>Orbit’e erişim izni</h1>
<p>${who} Orbit verilerini okumak ve yapılacak, not, alışkanlık eklemek istiyor. Onaylarsan <span class="host">${escape(options.host)}</span> adresine yönlendirileceksin.</p>
${options.error ? `<p class="error" role="alert">${escape(options.error)}</p>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<label for="username">Kullanıcı adı</label><input id="username" name="username" autocomplete="username" required maxlength="64" autofocus>
<label for="password">Parola</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256">
<button type="submit">İzin ver ve bağlan</button></form>
<p class="small">Tanımadığın bir adres görüyorsan bu pencereyi kapat.</p>`;
  const headers = new Headers(securityHeaders(options.formTarget));
  if (options.retryAfter) headers.set('Retry-After', String(options.retryAfter));
  return new Response(page(body), { status: options.status ?? 200, headers });
}
