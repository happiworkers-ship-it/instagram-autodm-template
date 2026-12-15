// /api/log?key=CRON_SECRET: the activity log (last 100 events) and status.
import { checkKey, htmlResponse, page, esc, isDryRun, timeTag, errorText } from '../lib/util.js';
import { readLog, readState, readPending, parseValue } from '../lib/store.js';

const STATUS = {
  ok: ['ok', 'Sent'],
  dry: ['dry', 'Dry run'],
  warn: ['warn', 'Note'],
  error: ['error', 'Error'],
  skip: ['skip', 'Skipped'],
};

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  let state = {};
  let entries = [];
  let pending = {};
  let dbError = '';
  try {
    [state, entries, pending] = await Promise.all([readState(), readLog(100), readPending()]);
  } catch (e) {
    dbError = errorText(e);
  }

  const lastPoll = parseValue(state.last_poll);
  const retries = Object.keys(state).filter((k) => k.startsWith('retry:')).length;
  const planned = Object.entries(pending).filter(([k]) => k.startsWith('checkin:')).map(([, v]) => Number(v.due)).filter(Number.isFinite);
  const checkIns = planned.length;
  const nextCheckIn = checkIns ? Math.min(...planned) : null;
  const dry = isDryRun();

  const pollLine = lastPoll?.at
    ? `${timeTag(lastPoll.at)} ${lastPoll.ok ? '<span class="pill ok">OK</span>' : '<span class="pill error">had problems</span>'}
       <span class="muted">(${lastPoll.allPosts === false ? 'newest ' : 'all '}${esc(lastPoll.posts ?? 0)} posts, ${esc(lastPoll.postsScanned ?? 0)} scanned, ${esc(lastPoll.conversations ?? 0)} conversations, ${esc(lastPoll.answered ?? 0)} answered, ${esc(lastPoll.seconds ?? '?')}s)</span>
       ${lastPoll.errors?.length ? `<pre>${esc(lastPoll.errors.join('\n'))}</pre>` : ''}`
    : '<span class="muted">never. Set up cron-job.org (see README)</span>';

  const status = `<div class="card">
    <div class="row"><b>Mode:</b> ${dry ? '<span class="pill dry">DRY RUN: nothing is really sent</span>' : '<span class="pill ok">LIVE: messages are sent</span>'}</div>
    <div class="row"><b>Switched on:</b> ${state.started_at ? timeTag(state.started_at) : '<span class="muted">not yet</span>'}
      <span class="muted">(anything before this is ignored)</span></div>
    <div class="row"><b>Last backup check:</b> ${pollLine}</div>
    <div class="row"><b>Last webhook from Meta:</b> ${state.last_webhook ? timeTag(state.last_webhook) : '<span class="muted">never</span>'}</div>
    ${retries ? `<div class="row"><b>Waiting to retry:</b> ${retries}</div>` : ''}
    ${checkIns ? `<div class="row"><b>Check-ins planned:</b> ${checkIns} <span class="muted">(next one ${timeTag(nextCheckIn)})</span></div>` : ''}
  </div>`;

  const rows = entries.map((e) => {
    const [cls, label] = STATUS[e.status] || ['skip', e.status || '?'];
    const who = e.kind === 'system' ? '<span class="muted">system</span>' : e.user ? esc(e.user.startsWith('id ') ? e.user : `@${e.user}`) : '<span class="muted">?</span>';
    const where = e.kind === 'comment' ? 'Comment' : e.kind === 'dm' ? 'DM' : '';
    const via = e.via ? ` <span class="muted">via ${esc(e.via)}</span>` : '';
    const post = e.post ? ` <a href="${esc(e.post)}" target="_blank" rel="noopener">post</a>` : '';
    return `<tr>
      <td>${timeTag(e.t)}</td>
      <td>${who}<br><span class="muted">${where}${via}${post}</span></td>
      <td class="said">${esc(e.text || '')}</td>
      <td>${esc(e.rule || '')}</td>
      <td><span class="pill ${cls}">${esc(label)}</span><br>${esc(e.result || '')}</td>
      <td class="err">${esc(e.error || '')}</td>
    </tr>`;
  }).join('');

  const table = entries.length
    ? `<div class="table-wrap"><table>
        <tr><th>Time</th><th>Who</th><th>What they said</th><th>Rule</th><th>Result</th><th>Error</th></tr>
        ${rows}
      </table></div>`
    : '<div class="card muted">Nothing yet. Only comments and DMs that match a rule show up here.</div>';

  const peopleHref = `/api/people${new URL(request.url).search}`;
  const body = `<div class="row" style="justify-content:space-between">
      <h1>Activity log</h1>
      <span><a class="btn" href="${esc(peopleHref)}">People</a> <a class="btn" href="">Refresh</a></span>
    </div>
    ${dbError ? `<div class="card"><span class="pill error">Database problem</span><pre>${esc(dbError)}</pre></div>` : ''}
    <h2>Status</h2>${status}
    <h2>Last 100 events <span class="muted" style="font-weight:normal">(newest first)</span></h2>
    ${table}`;
  return htmlResponse(page('Activity log', body));
}
