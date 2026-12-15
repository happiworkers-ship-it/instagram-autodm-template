// Small helpers shared by every part of the app.
import crypto from 'node:crypto';

// ---------------------------------------------------------------------
//  Environment variables
// ---------------------------------------------------------------------

export function env(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

export function isDryRun() {
  return ['true', '1', 'yes', 'on'].includes(env('DRY_RUN').toLowerCase());
}

// Never let a secret reach a log, a page or an error message.
const SECRET_VARS = [
  'IG_ACCESS_TOKEN',
  'META_APP_SECRET',
  'CRON_SECRET',
  'WEBHOOK_VERIFY_TOKEN',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_TOKEN',
];

export function redact(value) {
  let s = typeof value === 'string' ? value : safeStringify(value);
  for (const name of SECRET_VARS) {
    const secret = env(name);
    if (secret && secret.length >= 6) s = s.split(secret).join('[hidden]');
  }
  return s
    .replace(/EAA[A-Za-z0-9]{20,}/g, 'EAA…[hidden]')
    .replace(/access_token=[^&\s"'<]+/gi, 'access_token=[hidden]')
    .replace(/appsecret_proof=[^&\s"'<]+/gi, 'appsecret_proof=[hidden]');
}

function safeStringify(value) {
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function errorText(e) {
  return redact(e?.message || String(e));
}

// ---------------------------------------------------------------------
//  Time
// ---------------------------------------------------------------------

// Turns Meta's many time formats into milliseconds since 1970.
// Handles "2026-12-10T12:00:00+0000", ISO strings, seconds and ms.
export function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  return Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
}

// ---------------------------------------------------------------------
//  Security helpers
// ---------------------------------------------------------------------

export function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Checks ?key=CRON_SECRET (or "Authorization: Bearer CRON_SECRET").
// Returns null when the key is right, otherwise a Response to send back.
export function checkKey(request) {
  const expected = env('CRON_SECRET');
  if (!expected) {
    return htmlResponse(
      page('Setup needed', `<h1>Setup needed</h1>
        <p>The <code>CRON_SECRET</code> environment variable isn't set in Vercel yet.</p>
        <p>Add it under <b>Settings → Environment Variables</b>, then redeploy.</p>`),
      500,
    );
  }
  const url = new URL(request.url);
  let given = url.searchParams.get('key') || '';
  const auth = request.headers.get('authorization') || '';
  if (!given && auth.startsWith('Bearer ')) given = auth.slice(7).trim();
  if (given && safeEqual(given, expected)) return null;
  return htmlResponse(
    page('Wrong key', `<h1>Wrong or missing key</h1>
      <p>Add <code>?key=</code> followed by your <code>CRON_SECRET</code> to the end of the address.</p>`),
    401,
  );
}

// ---------------------------------------------------------------------
//  Responses and simple HTML pages
// ---------------------------------------------------------------------

const NO_STORE = { 'cache-control': 'no-store' };

export function textResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...NO_STORE },
  });
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
  });
}

export function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...NO_STORE },
  });
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

// Shows a time; a tiny script turns it into the viewer's local time.
export function timeTag(value) {
  const ms = toMs(value);
  if (!Number.isFinite(ms)) return '<span class="muted">never</span>';
  const iso = new Date(ms).toISOString();
  return `<time datetime="${iso}">${iso.replace('T', ' ').slice(0, 19)} UTC</time>`;
}

export function page(title, body, { indexable = false } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${indexable ? '' : '<meta name="robots" content="noindex, nofollow">'}
<title>${esc(title)}</title>
<style>
  :root { --bg:#f7f7f8; --card:#fff; --text:#1d1d1f; --muted:#6e6e73; --line:#e3e3e8;
          --ok:#1a7f37; --okbg:#e6f4ea; --warn:#9a6700; --warnbg:#fff4d6;
          --err:#c62828; --errbg:#fde8e8; --dry:#5b4bb7; --drybg:#eeebff; --accent:#c13584; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#111113; --card:#1c1c1f; --text:#f2f2f4; --muted:#a1a1a8; --line:#2e2e33;
            --ok:#5ad27a; --okbg:#14301d; --warn:#f2c14e; --warnbg:#352b10;
            --err:#ff7b7b; --errbg:#3a1616; --dry:#b3a8ff; --drybg:#25204a; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  h2 { font-size: 18px; margin: 28px 0 10px; }
  a { color: var(--accent); }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  code { background: var(--line); padding: 1px 5px; border-radius: 4px; word-break: break-all; }
  pre { background: var(--card); border:1px solid var(--line); padding: 10px; border-radius: 8px;
        white-space: pre-wrap; word-break: break-word; margin: 6px 0 0; }
  .muted { color: var(--muted); }
  .card { background: var(--card); border:1px solid var(--line); border-radius: 12px; padding: 14px 16px; margin: 10px 0; }
  .row { display:flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
  .pill { display:inline-block; padding: 1px 9px; border-radius: 99px; font-size: 12px; font-weight: 600; white-space: nowrap; }
  .ok { color: var(--ok); background: var(--okbg); }
  .warn { color: var(--warn); background: var(--warnbg); }
  .error { color: var(--err); background: var(--errbg); }
  .dry { color: var(--dry); background: var(--drybg); }
  .skip { color: var(--muted); background: var(--line); }
  .table-wrap { overflow-x: auto; background: var(--card); border:1px solid var(--line); border-radius: 12px; }
  table { border-collapse: collapse; width: 100%; min-width: 720px; }
  th, td { text-align: left; vertical-align: top; padding: 9px 12px; border-bottom: 1px solid var(--line); }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  tr:last-child td { border-bottom: none; }
  td.said { max-width: 260px; word-break: break-word; }
  td.err { max-width: 260px; word-break: break-word; color: var(--err); font-size: 13px; }
  .btn { display:inline-block; padding: 7px 14px; border-radius: 8px; background: var(--accent);
         color: #fff; text-decoration: none; font-weight: 600; }
</style>
</head>
<body><main>
${body}
</main>
<script>
  document.querySelectorAll('time[datetime]').forEach(function (t) {
    var d = new Date(t.getAttribute('datetime'));
    if (!isNaN(d)) { t.title = t.textContent; t.textContent = d.toLocaleString(); }
  });
</script>
</body>
</html>`;
}
