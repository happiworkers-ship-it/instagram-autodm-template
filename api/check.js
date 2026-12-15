// /api/check?key=CRON_SECRET: a test page.
// Checks your settings, the database, rules.json, and makes ONE call each
// to "my account", "posts" and "conversations" so you can see the token
// works before going live. It never sends any messages.
//
// Section 5 shows whether Meta sends instant notifications (webhooks) for
// your account. Its button (a POST to this page) switches them on. That is
// the only change this page can make.
import { checkKey, htmlResponse, page, esc, env, isDryRun, timeTag, errorText, redact } from '../lib/util.js';
import { ig, isTemporary, MetaError, keyLockStatus } from '../lib/instagram.js';
import { loadRules } from '../lib/rules.js';
import { redisConfigured, readStateFields, addLog } from '../lib/store.js';
import { API_HOST, API_VERSION, SEND_PATH, WEBHOOK_FIELDS, TRY_NEW_FLOW_ONLY_FOR, YOUR_NAME, YOUR_INSTAGRAM, YOUR_EMAIL, PRIVACY_UPDATED } from '../config.js';

const pill = (cls, text) => `<span class="pill ${cls}">${esc(text)}</span>`;
const OK = pill('ok', 'OK');
const FAIL = pill('error', 'Problem');

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  const origin = new URL(request.url).origin;
  const sections = [];

  // 1) Settings
  const vars = [
    ['IG_ACCESS_TOKEN', 'Your system-user token (starts with EAA)'],
    ['IG_USER_ID', 'Your Instagram account ID'],
    ['META_APP_SECRET', 'Meta app → App settings → Basic → App secret'],
    ['WEBHOOK_VERIFY_TOKEN', 'Any password you make up; type the same one in Meta'],
    ['CRON_SECRET', 'Any password you make up; used in ?key='],
    ['DRY_RUN', 'true = test mode (nothing is sent)'],
  ];
  const rows = vars.map(([name, help]) => {
    const value = env(name);
    let status;
    if (name === 'DRY_RUN') status = isDryRun() ? pill('dry', 'ON: test mode, nothing is sent') : pill('ok', 'OFF: live, messages are sent');
    else if (!value) status = pill('error', 'Missing');
    else if (name === 'IG_USER_ID') status = `${OK} <code>${esc(value)}</code>`;
    else if (name === 'IG_ACCESS_TOKEN' && !value.startsWith('EAA')) status = pill('warn', "Set, but doesn't start with EAA");
    else status = `${OK} <span class="muted">set (hidden)</span>`;
    return `<tr><td><code>${name}</code></td><td>${status}</td><td class="muted">${esc(help)}</td></tr>`;
  });
  rows.push(`<tr><td><code>Database</code></td><td>${redisConfigured() ? `${OK} <span class="muted">connected</span>` : pill('error', 'Not connected')}</td><td class="muted">Upstash Redis, added from Vercel's Storage tab</td></tr>`);
  const privacyTodo = [
    YOUR_NAME === 'YOUR NAME OR BUSINESS NAME' && 'YOUR_NAME',
    YOUR_INSTAGRAM === '@yourinstagram' && 'YOUR_INSTAGRAM',
    /@example\.com$/i.test(YOUR_EMAIL) && 'YOUR_EMAIL',
    PRIVACY_UPDATED === 'MONTH YEAR' && 'PRIVACY_UPDATED',
  ].filter(Boolean);
  rows.push(`<tr><td><code>Privacy page</code></td><td>${privacyTodo.length
    ? pill('warn', `Still the example: ${privacyTodo.join(', ')}`)
    : `${OK} <span class="muted">your details are filled in</span>`}</td><td class="muted">"Your details" at the top of config.js, shown on <a href="/privacy" target="_blank" rel="noopener">/privacy</a></td></tr>`);
  sections.push(`<h2>1. Settings</h2><div class="table-wrap"><table><tr><th>Name</th><th>Status</th><th>What it is</th></tr>${rows.join('')}</table></div>`);

  // 2) Database
  let dbHtml;
  try {
    const s = await readStateFields('started_at', 'last_poll', 'last_webhook');
    const lastPoll = typeof s.last_poll === 'string' ? safeParse(s.last_poll) : s.last_poll;
    dbHtml = `<div class="card"><div class="row">${OK}<b>Database works</b></div>
      <p class="muted">Switched on: ${s.started_at ? timeTag(s.started_at) : 'not yet (happens on the first webhook or backup check)'}<br>
      Last backup check: ${lastPoll?.at ? timeTag(lastPoll.at) : 'never'}<br>
      Last webhook from Meta: ${s.last_webhook ? timeTag(s.last_webhook) : 'never'}</p></div>`;
  } catch (e) {
    dbHtml = `<div class="card"><div class="row">${FAIL}<b>Database problem</b></div><pre>${esc(errorText(e))}</pre></div>`;
  }
  sections.push(`<h2>2. Database</h2>${dbHtml}`);

  // 3) rules.json
  const { rules, warnings, error } = loadRules();
  let rulesHtml;
  if (error) {
    rulesHtml = `<div class="card"><div class="row">${FAIL}<b>rules.json can't be used</b></div><pre>${esc(error)}</pre></div>`;
  } else {
    const ruleRows = rules.map((r) => `<tr>
      <td>${r.on ? pill('ok', 'On') : pill('skip', 'Off')}</td>
      <td><b>${esc(r.name)}</b></td>
      <td>${r.keywords.map((k) => `<code>${esc(k.original)}</code>`).join(' ')}</td>
      <td>${esc(r.match)}</td>
      <td>${r.comments ? 'yes' : 'no'}</td>
      <td>${r.dms ? 'yes' : 'no'}</td>
      <td>${r.posts ? `${r.posts.size} post(s)` : 'all posts'}</td>
      <td>${r.button ? `“${esc(r.button.title)}” → ${esc(r.button.url)}` : '<span class="muted">none</span>'}</td>
      <td>${r.opener && r.comments ? `“${esc(r.opener_button)}”` : '<span class="muted">no</span>'}</td>
      <td>${r.check_in ? `after ${esc(r.check_in_after_hours)}h` : '<span class="muted">no</span>'}</td>
    </tr>`).join('');
    const on = rules.filter((r) => r.on).length;
    const testers = (TRY_NEW_FLOW_ONLY_FOR || []).filter(Boolean);
    const flowNote = rules.some((r) => (r.opener && r.comments) || r.check_in)
      ? `<p class="muted"><b>"Send it to me" tap and check-ins:</b> ${testers.length
        ? `testing, so only for ${testers.map((u) => `@${esc(String(u).replace(/^@/, ''))}`).join(', ')}. Everyone else gets the link straight away. (Change <code>TRY_NEW_FLOW_ONLY_FOR</code> in config.js to <code>[]</code> to switch them on for everyone.)`
        : 'on for everyone.'}</p>`
      : '';
    rulesHtml = `<div class="card"><div class="row">${rules.length ? OK : FAIL}<b>${rules.length} rule(s) loaded, ${on} switched on</b></div>${flowNote}</div>
      <div class="table-wrap"><table><tr><th>On</th><th>Name</th><th>Keywords</th><th>Match</th><th>Comments</th><th>DMs</th><th>Posts</th><th>Button</th><th>Asks first</th><th>Check-in</th></tr>${ruleRows}</table></div>`;
  }
  if (warnings.length) {
    rulesHtml += `<div class="card">${pill('warn', 'Warnings')}<ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`;
  }
  sections.push(`<h2>3. rules.json</h2>${rulesHtml}`);

  // 4) Meta API: one call each
  const apiCards = [];
  let accountFailed = !env('IG_USER_ID');

  if (env('IG_USER_ID')) {
    apiCards.push(await test('My account', `GET /${env('IG_USER_ID')}?fields=id,username`, async () => {
      const a = await ig.account();
      return `Connected to <b>@${esc(a.username || '?')}</b> (id <code>${esc(a.id)}</code>)`;
    }, () => { accountFailed = true; }));

    apiCards.push(await test('Posts', `GET /${env('IG_USER_ID')}/media`, async () => {
      const r = await ig.media(5);
      const posts = r.data || [];
      if (!posts.length) return 'Works, but no posts were found.';
      const p = posts[0];
      return `Works. Newest post: <a href="${esc(p.permalink)}" target="_blank" rel="noopener">${esc(p.permalink)}</a> (${esc(p.comments_count ?? 0)} comments)`;
    }));

    apiCards.push(await test('Conversations (DMs)', `GET /${env('IG_USER_ID')}/conversations?platform=instagram`, async () => {
      const r = await ig.conversations(5);
      const n = (r.data || []).length;
      return n ? `Works. Found ${n} recent conversation(s) on the first page.` : 'Works, but no conversations were found yet.';
    }));
  } else {
    apiCards.push(`<div class="card"><div class="row">${FAIL}<b>IG_USER_ID is missing</b></div></div>`);
  }

  // If something's off with the account ID, list the Instagram accounts this token can see.
  if (accountFailed && env('IG_ACCESS_TOKEN')) {
    try {
      const r = await ig.linkedAccounts();
      const found = (r.data || []).filter((p) => p.instagram_business_account);
      apiCards.push(`<div class="card"><b>Instagram accounts this token can see</b>
        ${found.length
          ? `<ul>${found.map((p) => `<li>@${esc(p.instagram_business_account.username || '?')}: IG_USER_ID = <code>${esc(p.instagram_business_account.id)}</code> <span class="muted">(Page: ${esc(p.name)})</span></li>`).join('')}</ul>`
          : '<p class="muted">None found. Make sure the system user is assigned to your Facebook Page and Instagram account in Business settings.</p>'}
      </div>`);
    } catch {
      // Not every token can list Pages; ignore.
    }
  }
  // Extra key lock (appsecret_proof). Checked after the calls above.
  const lock = keyLockStatus();
  apiCards.push(`<div class="card"><div class="row">${!lock.secretSet
    ? `${pill('warn', 'Off')}<b>Extra key lock: META_APP_SECRET is missing</b>`
    : lock.rejected
      ? `${pill('warn', 'Off')}<b>Extra key lock: Meta didn't accept the code made from META_APP_SECRET</b>`
      : `${OK}<b>Extra key lock: every call proves it knows your app secret</b>`}</div>
    <p class="muted">${lock.rejected
      ? 'Calls still work, just without the lock. Check META_APP_SECRET is the App Secret of the same Meta app as your token.'
      : 'Last step, done once in Meta: your app → App settings → Advanced → <b>Require app secret</b> → Yes. After that, a stolen token is useless without your app secret.'}</p></div>`);
  sections.push(`<h2>4. Instagram connection</h2>
    <p class="muted">Using <code>${esc(API_HOST)}/${esc(API_VERSION)}</code>, sending through <code>${esc(SEND_PATH)}</code> (change these in config.js).</p>
    ${apiCards.join('')}`);

  // 5) Instant notifications (webhooks) for your account
  sections.push(`<h2>5. Instant notifications from Meta</h2>${await webhookSection()}`);

  // 6) Addresses to paste elsewhere
  sections.push(`<h2>6. Addresses to paste</h2>
    <div class="card">
      <p><b>Meta webhook Callback URL</b><br><code>${esc(origin)}/api/webhook</code></p>
      <p><b>cron-job.org URL</b> (every 1 minute)<br><code>${esc(origin)}/api/poll?key=YOUR_CRON_SECRET</code></p>
      <p><b>Privacy policy URL</b><br><code>${esc(origin)}/privacy</code></p>
      <p><b>Activity log</b><br><code>${esc(origin)}/api/log?key=YOUR_CRON_SECRET</code></p>
      <p><b>People</b> (everyone who asked for an offer)<br><code>${esc(origin)}/api/people?key=YOUR_CRON_SECRET</code></p>
      <p class="muted">Replace YOUR_CRON_SECRET with your real CRON_SECRET.</p>
    </div>`);

  const body = `<h1>Setup check</h1>
    <p class="muted">Nothing is sent from this page. Refresh it after changing settings (and redeploying).</p>
    ${sections.join('\n')}`;
  return htmlResponse(page('Setup check', body));
}

// POST /api/check?key=CRON_SECRET: switch on instant notifications for your
// Instagram account (the button in section 5).
export async function POST(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const back = `<p><a class="btn" href="${esc(url.pathname + url.search)}">Back to the setup check</a></p>`;
  const fields = WEBHOOK_FIELDS.join(', ');
  let result;
  try {
    const r = await ig.subscribe(WEBHOOK_FIELDS);
    if (r?.success) {
      await addLog({ kind: 'system', status: 'ok', result: `Switched on instant notifications from Meta for: ${fields}` });
      result = `<div class="card"><div class="row">${OK}<b>Done. Meta will now send instant notifications for: ${esc(fields)}</b></div>
        <p>Send a test comment or DM from another account, then check <b>Last webhook from Meta</b> on the setup check or activity log.</p></div>`;
    } else {
      result = `<div class="card"><div class="row">${pill('warn', 'Unexpected answer')}<b>Meta replied, but didn't say "success"</b></div><pre>${esc(redact(JSON.stringify(r, null, 2)))}</pre></div>`;
    }
  } catch (e) {
    await addLog({ kind: 'system', status: 'error', result: 'Could not switch on instant notifications from Meta', error: errorText(e) });
    result = errorCard('Switching on instant notifications', `POST /${env('IG_USER_ID')}/subscribed_apps`, e);
  }
  return htmlResponse(page('Instant notifications', `<h1>Instant notifications</h1>${result}${back}`));
}

async function webhookSection() {
  if (!env('IG_USER_ID') || !env('IG_ACCESS_TOKEN')) {
    return `<div class="card"><div class="row">${FAIL}<b>Set IG_USER_ID and IG_ACCESS_TOKEN first</b></div></div>`;
  }
  let last = 'never';
  try {
    const s = await readStateFields('last_webhook');
    if (s.last_webhook) last = timeTag(s.last_webhook);
  } catch {
    // The database section above already reports database problems.
  }
  const wanted = WEBHOOK_FIELDS.join(', ');
  const button = (label) => `<form method="post" style="margin-top:10px"><button class="btn" type="submit" style="border:0;cursor:pointer;font:inherit">${esc(label)}</button></form>`;
  const intro = `<p class="muted">Without these, the bot still works: the backup check finds new comments and DMs within about a minute.
    With them, Meta tells the bot instantly. Last webhook from Meta: ${last}</p>`;

  try {
    const r = await ig.subscriptions();
    const apps = Array.isArray(r?.data) ? r.data : [];
    const fieldsOf = (a) => (a.subscribed_fields || []).map((f) => (typeof f === 'string' ? f : f?.name)).filter(Boolean);
    const all = new Set(apps.flatMap(fieldsOf));
    const missing = WEBHOOK_FIELDS.filter((f) => !all.has(f));
    const list = apps.length
      ? `<ul>${apps.map((a) => `<li><b>${esc(a.name || a.id || 'App')}</b>: ${fieldsOf(a).length ? esc(fieldsOf(a).join(', ')) : '<span class="muted">no fields</span>'}</li>`).join('')}</ul>`
      : '<p>No apps are switched on for your account yet.</p>';
    const status = !apps.length || missing.length
      ? `${pill('warn', 'Not switched on')}<b>${missing.length ? `Missing: ${esc(missing.join(', '))}` : 'Off'}</b>`
      : `${OK}<b>Switched on for: ${esc(wanted)}</b>`;
    return `<div class="card"><div class="row">${status}</div>${intro}${list}
      ${!apps.length || missing.length ? button('Switch on instant notifications') : button('Switch on again')}</div>`;
  } catch (e) {
    return `${errorCard('Instant notifications', `GET /${env('IG_USER_ID')}/subscribed_apps`, e)}
      <div class="card">${intro}${button('Switch on instant notifications')}</div>`;
  }
}

function errorCard(title, what, e) {
  const details = e instanceof MetaError
    ? redact(JSON.stringify({ http_status: e.status, ...(e.raw || { message: e.message }) }, null, 2))
    : errorText(e);
  const tip = hintFor(e);
  return `<div class="card"><div class="row">${FAIL}<b>${esc(title)}</b><code>${esc(what)}</code></div>
    <p>Meta said:</p><pre>${esc(details)}</pre>${tip ? `<p><b>Tip:</b> ${esc(tip)}</p>` : ''}</div>`;
}

async function test(title, what, run, onFail) {
  try {
    const message = await run();
    return `<div class="card"><div class="row">${OK}<b>${esc(title)}</b><code>${esc(what)}</code></div><p>${message}</p></div>`;
  } catch (e) {
    if (onFail) onFail(e);
    return errorCard(title, what, e);
  }
}

function hintFor(e) {
  const code = Number(e?.code);
  const msg = String(e?.message || '');
  if (code === 190) return 'The access token is invalid or was revoked. Generate a new system-user token and update IG_ACCESS_TOKEN, then redeploy.';
  if (code === 100 && /does not exist|cannot be loaded|missing permissions|unsupported get request/i.test(msg)) {
    return "Meta can't find this ID with your token. Check IG_USER_ID is your Instagram account ID (not your Facebook Page ID), and that the system user has access to the Instagram account.";
  }
  if ([3, 10].includes(code) || (code >= 200 && code <= 299)) {
    return 'A permission is missing. The token needs permission to read your Instagram account, manage comments and manage messages, and the system user must be assigned to your Instagram account.';
  }
  if (isTemporary(e)) return 'Temporary problem at Meta. Try again in a minute.';
  return '';
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
