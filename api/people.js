// /api/people?key=CRON_SECRET: everyone who asked for one of your offers,
// newest first, with a count per offer at the top.
// Add &format=csv to download it as a spreadsheet file.
import { checkKey, htmlResponse, page, esc, timeTag, errorText } from '../lib/util.js';
import { readPeople, readLog, recordPerson, once } from '../lib/store.js';
import { loadRules, slug } from '../lib/rules.js';

const STAGES = [
  ['asked', 'Sent "Send it to me"'],
  ['link', 'Got the link'],
  ['checkin', 'Got the check-in'],
  ['no', 'Said no thanks'],
  ['no_dm', "Couldn't be DMed"],
];

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;
  const url = new URL(request.url);

  let people = [];
  let dbError = '';
  try {
    people = await readPeople();
    if (!people.length && (await once('people:backfilled', 365 * 86400))) {
      await backfillFromLog();
      people = await readPeople();
    }
  } catch (e) {
    dbError = errorText(e);
  }
  people.sort((a, b) => String(b.last || '').localeCompare(String(a.last || '')));

  if (url.searchParams.get('format') === 'csv') return csv(people);

  // Counts per offer
  const totals = new Map();
  for (const p of people) {
    for (const [id, o] of Object.entries(p.offers || {})) {
      const t = totals.get(id) || { name: o.name || id, people: 0, asked: 0, link: 0, checkin: 0, no: 0, no_dm: 0 };
      t.name = o.name || t.name;
      t.people++;
      for (const [stage] of STAGES) if (o[stage]) t[stage]++;
      totals.set(id, t);
    }
  }
  const order = loadRules().rules.map((r) => r.id);
  const sorted = [...totals.entries()].sort(([a], [b]) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const totalRows = sorted.map(([, t]) => `<tr>
      <td><b>${esc(t.name)}</b></td>
      <td>${t.people}</td>
      <td>${t.asked || '<span class="muted">0</span>'}</td>
      <td>${t.link}</td>
      <td>${t.checkin || '<span class="muted">0</span>'}</td>
      <td>${t.no_dm || '<span class="muted">0</span>'}</td>
    </tr>`).join('');
  const totalsTable = sorted.length
    ? `<div class="table-wrap"><table>
        <tr><th>Offer</th><th>People</th><th>Sent "Send it to me"</th><th>Got the link</th><th>Got the check-in</th><th>Couldn't be DMed</th></tr>
        ${totalRows}
      </table></div>`
    : '<div class="card muted">Nobody yet. People appear here when the bot sends them something.</div>';

  // One row per person
  const rows = people.slice(0, 500).map((p) => {
    const who = p.u
      ? `<a href="https://www.instagram.com/${esc(encodeURIComponent(p.u))}/" target="_blank" rel="noopener">@${esc(p.u)}</a>`
      : `<span class="muted">id ${esc(p.id || '?')}</span>`;
    const offers = Object.values(p.offers || {}).map((o) => {
      const steps = STAGES.filter(([stage]) => o[stage]).map(([stage, label]) => `${esc(label)} ${timeTag(o[stage])}`);
      const times = Number(o.n) > 1 ? ` <span class="muted">(${esc(o.n)} times)</span>` : '';
      return `<div><b>${esc(o.name || '?')}</b>${times}<br><span class="muted">${steps.join(' · ')}</span></div>`;
    }).join('<div style="height:6px"></div>');
    return `<tr><td>${who}</td><td>${esc(p.fn || '')}</td><td>${offers}</td><td>${timeTag(p.last)}</td></tr>`;
  }).join('');
  const peopleTable = people.length
    ? `<div class="table-wrap"><table>
        <tr><th>Who</th><th>First name</th><th>What they asked for</th><th>Last activity</th></tr>
        ${rows}
      </table></div>`
    : '';

  const csvLink = `${url.pathname}?${new URLSearchParams({ key: url.searchParams.get('key') || '', format: 'csv' })}`;
  const body = `<div class="row" style="justify-content:space-between">
      <h1>People</h1>
      <span><a class="btn" href="${esc(csvLink)}">Download as spreadsheet</a> <a class="btn" href="">Refresh</a></span>
    </div>
    <p class="muted">Everyone the bot has sent something to, newest first. ${people.length} ${people.length === 1 ? 'person' : 'people'}.</p>
    ${dbError ? `<div class="card"><span class="pill error">Database problem</span><pre>${esc(dbError)}</pre></div>` : ''}
    <h2>Per offer</h2>${totalsTable}
    ${people.length ? `<h2>Everyone</h2>${peopleTable}` : ''}`;
  return htmlResponse(page('People', body));
}

function csv(people) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // stops spreadsheet apps treating it as a formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [['username', 'first_name', 'offer', 'sent_send_it_to_me', 'got_link', 'times', 'got_check_in', 'said_no_thanks', 'could_not_dm'].join(',')];
  for (const p of people) {
    for (const o of Object.values(p.offers || {})) {
      lines.push([p.u, p.fn, o.name, o.asked, o.link, o.n || (o.link ? 1 : 0), o.checkin, o.no, o.no_dm].map(cell).join(','));
    }
  }
  return new Response(`${lines.join('\n')}\n`, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="instagram-people.csv"',
      'cache-control': 'no-store',
    },
  });
}

// The first time the page opens, fill it from the activity log, so people
// who got a DM before this page existed are included.
async function backfillFromLog() {
  const entries = (await readLog(500)).reverse(); // oldest first
  for (const e of entries) {
    if (!e.rule || !e.user || e.user.startsWith('id ') || !['comment', 'dm'].includes(e.kind)) continue;
    const result = String(e.result || '');
    let stage = '';
    if (e.status === 'ok' && /^(DM sent|Replied in DM)/.test(result)) stage = 'link';
    else if (e.status === 'warn' && /^Couldn't DM/.test(result)) stage = 'no_dm';
    if (!stage) continue;
    const head = result.split(', replied')[0].replace(/ \+ follow-up.*$/, '');
    const m = stage === 'link' ? head.match(/ to ([\p{L}\p{M}'’-]+)$/u) : null;
    await recordPerson({ username: e.user, firstName: m ? m[1] : '', rule: { id: slug(e.rule), name: e.rule }, stage, at: e.t });
  }
}
