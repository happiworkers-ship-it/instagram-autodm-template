// The brain of the app: decides what to send, sends it, and remembers
// what it did. Used by the webhook (instant) and the poll (backup check).
import {
  COMMENT_COOLDOWN_SECONDS,
  DM_COOLDOWN_SECONDS,
  MAX_COMMENT_AGE_DAYS,
  MAX_DM_AGE_HOURS,
  PRIVATE_REPLY_WINDOW_DAYS,
  MAX_TRIES,
  BUTTON_TEXT_MAX,
  TEXT_MAX,
  POLL_TIME_BUDGET_SECONDS,
  MAX_COMMENT_PAGES_PER_POST,
  RECENT_POSTS_EVERY_MINUTE,
  ALL_POSTS_EVERY_MINUTES,
  TRY_NEW_FLOW_ONLY_FOR,
  OPENER_VALID_DAYS,
  NO_THANKS,
} from '../config.js';
import { ig, isTemporary, describeError } from './instagram.js';
import {
  loadRules, findRule, fill, pick, usesFirstName, firstNameFrom, withoutGreeting, ruleById, normalize,
} from './rules.js';
import * as store from './store.js';
import { env, isDryRun, toMs, errorText } from './util.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MINUTE = 60 * 1000;

// Best effort: someone's first name (for {first_name}) and @username.
// Instagram doesn't share the name for everyone; then firstName is ''
// and "Hey {first_name}!" becomes "Hey!". Never stops a reply going out.
async function lookUpPerson(userId, knownUsername, wantName) {
  const out = { firstName: '', username: knownUsername || '' };
  if (!userId || (!wantName && out.username)) return out;
  try {
    const p = await ig.person(userId, wantName ? 'name,username' : 'username');
    if (wantName) out.firstName = firstNameFrom(p?.name);
    out.username = out.username || p?.username || '';
  } catch {
    if (wantName && !out.username) {
      try {
        out.username = (await ig.person(userId, 'username'))?.username || '';
      } catch {
        // Not important: the username is only used for the log and {username}.
      }
    }
  }
  return out;
}

// Added to the log line, so you can see whether the name was used.
function nameNote(wanted, firstName) {
  if (!wanted) return '';
  return firstName ? ` to ${firstName}` : " (Instagram didn't share a first name)";
}

// While testing, only the accounts in TRY_NEW_FLOW_ONLY_FOR (config.js) get
// the "Send it to me" tap and check-ins. An empty list means everyone.
function newFlowFor(username) {
  const list = (TRY_NEW_FLOW_ONLY_FOR || []).map((u) => String(u).toLowerCase().replace(/^@/, '').trim()).filter(Boolean);
  if (!list.length) return true;
  return Boolean(username) && list.includes(String(username).toLowerCase());
}

const NO_THANKS_SET = new Set((NO_THANKS || []).map((t) => normalize(t)));

// True if the text is a "Send it to me" button label (how a tap can look
// in the DM thread).
function isButtonText(ctx, text) {
  const n = normalize(text);
  return Boolean(n) && ctx.rules.some((r) => r.opener && normalize(r.opener_button) === n);
}
function isNoThanks(text) {
  return NO_THANKS_SET.has(normalize(text));
}

// ---------------------------------------------------------------------
//  Setup shared by webhook and poll
// ---------------------------------------------------------------------

async function buildContext(state) {
  const startedAt = await store.ensureStartedAt(state);
  const me = await getMe(state);
  const { rules, error } = loadRules();
  if (error && (await store.once('warned:rules', 3600))) {
    await store.addLog({ kind: 'system', status: 'error', result: 'rules.json has a problem, so nothing is being answered', error });
  }
  return { startedAt, me, rules: error ? [] : rules, dryRun: isDryRun() };
}

// My own account (id + username), cached for 6 hours.
async function getMe(state) {
  const myId = env('IG_USER_ID');
  const cached = store.parseValue(state?.me);
  if (cached && String(cached.id) === myId && Date.now() - Number(cached.at || 0) < 6 * HOUR) return cached;
  try {
    const account = await ig.account();
    const me = { id: String(account.id || myId), username: account.username || '', at: Date.now() };
    await store.writeState({ me });
    return me;
  } catch (e) {
    console.warn('Could not load your account info:', describeError(e));
    return cached && String(cached.id) === myId ? cached : { id: myId, username: '' };
  }
}

// During one backup check, each comment/message is attempted at most once
// (so a temporary error isn't retried twice in the same minute).
function triedThisRun(ctx, key) {
  if (!ctx.attempted) return false;
  if (ctx.attempted.has(key)) return true;
  ctx.attempted.add(key);
  return false;
}

function isMe(ctx, id, username) {
  if (id && (String(id) === String(ctx.me.id) || String(id) === env('IG_USER_ID'))) return true;
  if (username && ctx.me.username && String(username).toLowerCase() === ctx.me.username.toLowerCase()) return true;
  return false;
}

// Waiting "Send it to me" DMs and planned check-ins, loaded once per run.
// If the database can't be read, carries on without them.
async function getPending(ctx) {
  if (ctx.pending) return ctx.pending;
  try {
    ctx.pending = await store.readPending();
    return ctx.pending;
  } catch (e) {
    console.error('Could not read waiting taps/check-ins:', errorText(e));
    return {};
  }
}

// ---------------------------------------------------------------------
//  Sending helpers
// ---------------------------------------------------------------------

function clip(text, max) {
  const s = String(text || '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

// Plain text with the link on its own line, so the link is never lost.
function withLink(text, url) {
  if (!url || text.includes(url)) return clip(text, TEXT_MAX);
  return `${clip(text, TEXT_MAX - url.length - 2)}\n\n${url}`;
}

// Sends the message with a link button. If Instagram rejects the button
// (or the text is too long for one), sends plain text with the link.
// Throws the final error if nothing could be sent.
async function sendWithLink(recipient, text, button) {
  let buttonError = null;
  if (button && text.length <= BUTTON_TEXT_MAX) {
    try {
      await ig.send(recipient, {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'button',
            text,
            buttons: [{ type: 'web_url', url: button.url, title: button.title }],
          },
        },
      });
      return ' with button';
    } catch (e) {
      if (isTemporary(e)) throw e;
      buttonError = e;
    }
  }
  await ig.send(recipient, { text: withLink(text, button?.url) });
  if (!button) return '';
  return buttonError
    ? ` as plain text with link (button was rejected: ${describeError(buttonError)})`
    : ' as plain text with link (text too long for a button)';
}

// The first DM to a commenter: a question with a "Send it to me" button.
// Tapping it tells the bot (and Instagram) they want it, which is what
// lets the bot send the link and, later, the check-in.
async function sendOpener(recipient, text, rule) {
  await ig.send(recipient, {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'button',
        text,
        buttons: [{ type: 'postback', title: rule.opener_button, payload: `SEND:${rule.id}` }],
      },
    },
  });
}

// A temporary error: undo the claim so it can be tried again later
// (up to MAX_TRIES times in total).
async function temporaryFailure({ kind, id, cooldownKey, logBase, error, payload }) {
  const tries = await store.countTry(kind, id);
  if (tries >= MAX_TRIES) {
    await store.addLog({
      ...logBase,
      status: 'error',
      result: `Gave up after ${tries} tries (Instagram kept saying "temporary problem")`,
      error: describeError(error),
    });
    return { status: 'gave-up' };
  }
  await store.releaseClaim(kind, id);
  await store.deleteKey(cooldownKey);
  await store.queueRetry(kind, id, payload);
  await store.addLog({
    ...logBase,
    status: 'warn',
    result: `Temporary Instagram problem. Will try again on the next check (try ${tries} of ${MAX_TRIES})`,
    error: describeError(error),
  });
  return { status: 'retry' };
}

// ---------------------------------------------------------------------
//  Waiting taps and check-ins
// ---------------------------------------------------------------------

// Finds the waiting "Send it to me" DM for this person (by their id, or
// else by their @username). ruleId = only one for that rule.
async function findOpener(ctx, senderId, knownUsername, ruleId) {
  const pending = await getPending(ctx);
  const fits = (r) => r && typeof r === 'object' && (!ruleId || r.rule === ruleId);
  const byId = pending[`open:id:${senderId}`];
  if (fits(byId)) return { rec: byId, username: knownUsername || byId.username || '' };
  let username = knownUsername || '';
  if (!username && Object.keys(pending).some((k) => k.startsWith('open:u:'))) {
    username = (await lookUpPerson(senderId, '', false)).username;
  }
  const byName = username ? pending[`open:u:${username.toLowerCase()}`] : null;
  return fits(byName) ? { rec: byName, username } : { rec: null, username };
}

async function dropOpener(ctx, rec) {
  if (!rec) return;
  const pending = await getPending(ctx);
  const fields = [`open:id:${rec.fromId}`, rec.username ? `open:u:${String(rec.username).toLowerCase()}` : '']
    .filter((f) => f && pending[f]?.commentId === rec.commentId);
  if (!fields.length) return;
  try {
    await store.dropPending(...fields);
    fields.forEach((f) => delete pending[f]);
  } catch (e) {
    console.error('Could not clear a waiting tap:', errorText(e));
  }
}

// Plans the check-in message. Instagram only allows it within 24 hours of
// the person's last message or tap (userTs), so it is never planned later
// than 30 minutes before that window closes. Returns a note for the log.
async function planCheckIn(ctx, { rule, senderId, username, firstName, keyword, userTs, triggerId }) {
  if (!rule.check_in || ctx.dryRun) return '';
  const now = Date.now();
  const windowEnd = userTs + 24 * HOUR;
  const due = Math.min(now + rule.check_in_after_hours * HOUR, windowEnd - 30 * MINUTE);
  if (due <= now + 5 * MINUTE) return ". No check-in: Instagram's 24-hour window is nearly over";
  const field = `checkin:${senderId}:${rule.id}`;
  const rec = {
    rule: rule.id, senderId, username, firstName, keyword,
    linkAt: new Date(now).toISOString(), userTs, triggerId, due, windowEnd,
  };
  try {
    await store.setPending({ [field]: rec });
    (await getPending(ctx))[field] = rec;
  } catch (e) {
    return `. Couldn't plan the check-in (${errorText(e)})`;
  }
  const hours = Math.max(1, Math.round((due - now) / HOUR));
  return `. Check-in planned in about ${hours} hour${hours === 1 ? '' : 's'}`;
}

// Someone who got the link has messaged you since: you're already talking,
// so their planned check-in is cancelled. (The message or tap that asked
// for the link doesn't count.)
async function cancelCheckIns(ctx, senderId, ts, text, via, msgId) {
  const pending = await getPending(ctx);
  if (isButtonText(ctx, text)) return;
  const fields = Object.keys(pending).filter((f) => {
    if (!f.startsWith(`checkin:${senderId}:`)) return false;
    const rec = pending[f];
    const askedAt = Number(rec.userTs) || toMs(rec.linkAt);
    return ts > askedAt + 1000 && String(rec.triggerId || '') !== String(msgId);
  });
  if (!fields.length) return;
  await store.dropPending(...fields);
  for (const f of fields) {
    const rec = pending[f];
    delete pending[f];
    await store.addLog({
      kind: 'dm', via, user: rec.username || `id ${senderId}`, text, rule: ruleById(ctx.rules, rec.rule)?.name || rec.rule,
      status: 'skip', result: "Check-in cancelled: they messaged you after getting the link, so you're already talking",
    });
  }
}

// ---------------------------------------------------------------------
//  Comments
// ---------------------------------------------------------------------

// comment = { id, text, username, timestamp, from{id,username}, media{id,permalink} }
// options.parentId = if this comment is a reply, the comment it replies to
export async function handleComment(ctx, comment, { via, parentId } = {}) {
  const id = String(comment?.id || '');
  if (!id) return { status: 'skip', reason: 'no id' };

  const username = comment.username || comment.from?.username || '';
  const fromId = comment.from?.id ? String(comment.from.id) : '';
  if (isMe(ctx, fromId, username)) return { status: 'skip', reason: 'own comment' };

  const ts = toMs(comment.timestamp);
  if (!Number.isFinite(ts) || ts < ctx.startedAt) return { status: 'skip', reason: 'from before start' };
  if (Date.now() - ts > MAX_COMMENT_AGE_DAYS * DAY) return { status: 'skip', reason: 'too old' };

  const permalink = comment.media?.permalink || '';
  const found = findRule(ctx.rules, comment.text, { channel: 'comments', permalink });
  if (!found) return { status: 'skip', reason: 'no rule matched' };
  const { rule, keyword } = found;
  if (triedThisRun(ctx, `c:${id}`)) return { status: 'skip', reason: 'already tried in this check' };

  // Claim BEFORE sending, so nothing is ever sent twice.
  if (!(await store.claim('c', id))) return { status: 'skip', reason: 'already handled' };

  const logBase = { kind: 'comment', via, user: username, text: comment.text, rule: rule.name, post: permalink };

  const person = fromId || (username ? `u:${username.toLowerCase()}` : `c:${id}`);
  const cooldown = await store.takeCooldown('c', rule.name, person, COMMENT_COOLDOWN_SECONDS, ctx.dryRun);
  if (!cooldown.ok) {
    await store.addLog({ ...logBase, status: 'skip', result: 'Skipped: this person already got this rule from a comment in the last 24 hours' });
    return { status: 'skip', reason: 'cooldown' };
  }

  const wantName = usesFirstName(rule);
  const { firstName } = wantName ? await lookUpPerson(fromId, username, true) : { firstName: '' };
  const vars = { username, keyword, firstName };
  const replyTo = parentId ? String(parentId) : id; // Instagram only allows replies one level deep
  const tooOld = Date.now() - ts > PRIVATE_REPLY_WINDOW_DAYS * DAY;
  // Ask first ("Send it to me") or send the link straight away?
  const openerText = fill(rule.opener, vars);
  const askFirst = Boolean(openerText && fromId && newFlowFor(username) && openerText.length <= BUTTON_TEXT_MAX);
  // A private reply can only be ONE message, so message + follow_up are joined.
  const dmText = [fill(rule.message, vars), fill(rule.follow_up, vars)].filter(Boolean).join('\n\n');
  const successText = fill(pick(rule.success_replies), vars);
  const fallbackText = fill(pick(rule.fallback_replies), vars);
  const personInfo = { username, id: fromId, firstName, rule };

  if (ctx.dryRun) {
    const dm = askFirst
      ? `DM "${clip(openerText, 160)}" with a "${rule.opener_button}" button (the link comes after they tap)`
      : `DM${rule.button ? ` with a "${rule.button.title}" button` : ''}: "${clip(dmText, 160)}"`;
    const result = tooOld
      ? `DRY RUN: comment is over ${PRIVATE_REPLY_WINDOW_DAYS} days old, so would reply publicly: "${fallbackText || '(no fallback_replies set)'}"`
      : `DRY RUN: would ${dm}${successText ? `, then reply publicly: "${successText}"` : ''}`;
    await store.addLog({ ...logBase, status: 'dry', result });
    return { status: 'dry' };
  }

  const retryPayload = { kind: 'comment', id, parentId: parentId ? String(parentId) : undefined };
  let how = null;
  let dmError = null;
  let asked = false;
  let openerNote = '';

  // 1) Private reply (the DM)
  if (tooOld) {
    dmError = new Error(`The comment is over ${PRIVATE_REPLY_WINDOW_DAYS} days old, so Instagram doesn't allow a private reply`);
  } else {
    if (askFirst) {
      try {
        await sendOpener({ comment_id: id }, openerText, rule);
        asked = true;
        how = ` asking first ("${rule.opener_button}" button)`;
      } catch (e) {
        if (isTemporary(e)) {
          return temporaryFailure({ kind: 'c', id, cooldownKey: cooldown.key, logBase, error: e, payload: retryPayload });
        }
        // Button not accepted: send the link straight away instead.
        openerNote = ` (the "${rule.opener_button}" button was rejected, so the link was sent straight away: ${describeError(e)})`;
      }
    }
    if (!asked) {
      try {
        how = await sendWithLink({ comment_id: id }, dmText, rule.button);
      } catch (e) {
        if (isTemporary(e)) {
          return temporaryFailure({ kind: 'c', id, cooldownKey: cooldown.key, logBase, error: e, payload: retryPayload });
        }
        dmError = e;
      }
    }
  }

  // 2a) DM worked: remember it, then the public "Sent 📩" reply
  if (how !== null) {
    if (asked) {
      const rec = { rule: rule.id, keyword, at: new Date().toISOString(), commentId: id, fromId, username, firstName };
      const fields = { [`open:id:${fromId}`]: rec };
      if (username) fields[`open:u:${username.toLowerCase()}`] = rec;
      try {
        await store.setPending(fields);
        Object.assign(await getPending(ctx), fields);
      } catch (e) {
        openerNote += ` (couldn't save the waiting tap: ${errorText(e)})`;
      }
    }
    await store.recordPerson({ ...personInfo, stage: asked ? 'asked' : 'link' });
    const sent = `${asked ? 'Asked first: DM' : 'DM'} sent${how}${nameNote(wantName, firstName)}${openerNote}`;
    let note = '';
    if (successText) {
      try {
        await ig.reply(replyTo, successText);
        note = `, replied "${successText}"`;
      } catch (e) {
        await store.addLog({ ...logBase, status: 'warn', result: `${sent}, but the public reply failed`, error: describeError(e) });
        return { status: 'sent' };
      }
    }
    await store.addLog({ ...logBase, status: 'ok', result: `${sent}${note}` });
    return { status: 'sent' };
  }

  // 2b) Couldn't DM this person: public fallback reply
  await store.recordPerson({ ...personInfo, stage: 'no_dm' });
  if (!fallbackText) {
    await store.addLog({ ...logBase, status: 'warn', result: "Couldn't DM this person (no fallback_replies set, so nothing was posted)", error: describeError(dmError) });
    return { status: 'failed' };
  }
  try {
    await ig.reply(replyTo, fallbackText);
    await store.addLog({ ...logBase, status: 'warn', result: `Couldn't DM, so replied publicly: "${fallbackText}"`, error: describeError(dmError) });
    return { status: 'fallback' };
  } catch (e) {
    await store.addLog({
      ...logBase,
      status: 'error',
      result: "Couldn't DM, and the public fallback reply also failed",
      error: `DM: ${describeError(dmError)} | Reply: ${describeError(e)}`,
    });
    return { status: 'failed' };
  }
}

// ---------------------------------------------------------------------
//  DMs
// ---------------------------------------------------------------------

// msg = { id, text, senderId, username?, ts }
export async function handleDM(ctx, msg, { via } = {}) {
  const id = String(msg?.id || '');
  const senderId = msg?.senderId ? String(msg.senderId) : '';
  const text = typeof msg?.text === 'string' ? msg.text : '';
  if (!id || !senderId || !text) return { status: 'skip', reason: 'nothing to read' };
  if (isMe(ctx, senderId, msg.username)) return { status: 'skip', reason: 'own message' };

  const ts = toMs(msg.ts);
  if (!Number.isFinite(ts) || ts < ctx.startedAt) return { status: 'skip', reason: 'from before start' };
  if (Date.now() - ts > MAX_DM_AGE_HOURS * HOUR) return { status: 'skip', reason: 'too old' };

  await cancelCheckIns(ctx, senderId, ts, text, via, id);

  const found = findRule(ctx.rules, text, { channel: 'dms' });
  if (!found) return maybeTap(ctx, { ...msg, id, senderId, text }, ts, { via });
  const { rule, keyword } = found;
  if (triedThisRun(ctx, `m:${id}`)) return { status: 'skip', reason: 'already tried in this check' };

  if (!(await store.claim('m', id))) return { status: 'skip', reason: 'already handled' };

  const wantName = usesFirstName(rule);
  const { username, firstName } = await lookUpPerson(senderId, msg.username || '', wantName);
  const logBase = { kind: 'dm', via, user: username || `id ${senderId}`, text, rule: rule.name };

  const cooldown = await store.takeCooldown('m', rule.name, senderId, DM_COOLDOWN_SECONDS, ctx.dryRun);
  if (!cooldown.ok) {
    await store.addLog({ ...logBase, status: 'skip', result: 'Skipped: already answered this person for this rule in the last 10 minutes' });
    return { status: 'skip', reason: 'cooldown' };
  }

  const vars = { username, keyword, firstName };
  const first = fill(rule.message, vars);
  const second = fill(rule.follow_up, vars);

  if (ctx.dryRun) {
    await store.addLog({
      ...logBase,
      status: 'dry',
      result: `DRY RUN: would reply in DM${rule.button ? ` with a "${rule.button.title}" button` : ''}: "${clip(first, 160)}"${second ? `, then send: "${clip(second, 100)}"` : ''}`,
    });
    return { status: 'dry' };
  }

  // 1) The message (with button)
  let how;
  try {
    how = await sendWithLink({ id: senderId }, first, rule.button);
  } catch (e) {
    if (isTemporary(e)) {
      return temporaryFailure({
        kind: 'm', id, cooldownKey: cooldown.key, logBase, error: e,
        payload: { kind: 'dm', id, senderId, text, username, ts },
      });
    }
    await store.addLog({ ...logBase, status: 'error', result: "Couldn't send the DM reply", error: describeError(e) });
    return { status: 'failed' };
  }

  // 2) The follow-up, as a separate message
  let followUpError = null;
  if (second) {
    try {
      await ig.send({ id: senderId }, { text: clip(second, TEXT_MAX) });
    } catch (e) {
      followUpError = e;
    }
  }

  // 3) Plan the check-in, and tidy up a waiting "Send it to me" for the same offer
  const plan = newFlowFor(username) ? await planCheckIn(ctx, { rule, senderId, username, firstName, keyword, userTs: ts, triggerId: id }) : '';
  const { rec } = await findOpener(ctx, senderId, username, rule.id);
  await dropOpener(ctx, rec);
  await store.recordPerson({ username, id: senderId, firstName, rule, stage: 'link' });

  const sent = `Replied in DM${how}${nameNote(wantName, firstName)}`;
  if (followUpError) {
    await store.addLog({ ...logBase, status: 'warn', result: `${sent}, but the follow-up failed${plan}`, error: describeError(followUpError) });
  } else {
    await store.addLog({ ...logBase, status: 'ok', result: `${sent}${second ? ' + follow-up' : ''}${plan}` });
  }
  return { status: 'sent' };
}

// A DM that isn't a keyword. If this person has a waiting "Send it to me"
// DM, a reply counts as a tap (unless it's "no thanks").
async function maybeTap(ctx, msg, ts, { via }) {
  const pending = await getPending(ctx);
  const noOpener = async () => {
    // Lets you see that the backup check can also see taps (shown once a month).
    if (via === 'poll' && isButtonText(ctx, msg.text) && (await store.once('note:poll-sees-taps', 30 * 86400))) {
      await store.addLog({ kind: 'system', status: 'ok', result: 'The backup check can see "Send it to me" taps too, so a tap still works if Meta\'s instant notification is missed.' });
    }
    return { status: 'skip', reason: 'no rule matched' };
  };
  if (!Object.keys(pending).some((k) => k.startsWith('open:'))) return noOpener();

  const { rec, username } = await findOpener(ctx, msg.senderId, msg.username || '');
  if (!rec) return noOpener();
  const openedAt = toMs(rec.at);
  if (!(openedAt < ts)) return { status: 'skip', reason: 'message is older than the "Send it to me" DM' };
  if (Date.now() - openedAt > OPENER_VALID_DAYS * DAY) return { status: 'skip', reason: 'the "Send it to me" DM has expired' };

  if (isNoThanks(msg.text)) {
    if (triedThisRun(ctx, `m:${msg.id}`)) return { status: 'skip', reason: 'already tried in this check' };
    if (!(await store.claim('m', msg.id))) return { status: 'skip', reason: 'already handled' };
    await dropOpener(ctx, rec);
    const rule = ruleById(ctx.rules, rec.rule);
    if (rule) await store.recordPerson({ username: username || rec.username, id: msg.senderId, firstName: rec.firstName, rule, stage: 'no' });
    await store.addLog({
      kind: 'dm', via, user: username || rec.username || `id ${msg.senderId}`, text: msg.text, rule: rule?.name || rec.rule,
      status: 'skip', result: 'They said no thanks, so the link was not sent',
    });
    return { status: 'skip', reason: 'no thanks' };
  }

  return handleTap(ctx, {
    id: msg.id, senderId: msg.senderId, username: username || rec.username, text: msg.text, ts, ruleId: rec.rule, record: rec, typed: true,
  }, { via });
}

// Someone tapped "Send it to me" (or replied to that DM): send the link,
// then plan the check-in.
// tap = { id, senderId, username?, text, ts, ruleId, record?, typed? }
export async function handleTap(ctx, tap, { via } = {}) {
  const id = String(tap?.id || '');
  const senderId = tap?.senderId ? String(tap.senderId) : '';
  if (!id || !senderId) return { status: 'skip', reason: 'nothing to read' };
  if (isMe(ctx, senderId)) return { status: 'skip', reason: 'own message' };
  const ts = toMs(tap.ts);
  if (!Number.isFinite(ts) || ts < ctx.startedAt) return { status: 'skip', reason: 'from before start' };
  if (Date.now() - ts > MAX_DM_AGE_HOURS * HOUR) return { status: 'skip', reason: 'too old' };
  if (triedThisRun(ctx, `m:${id}`)) return { status: 'skip', reason: 'already tried in this check' };
  if (!(await store.claim('m', id))) return { status: 'skip', reason: 'already handled' };

  const shown = tap.typed ? tap.text : `[tapped "${tap.text || 'button'}"]`;
  const rule = ruleById(ctx.rules, tap.ruleId);
  if (!rule) {
    await store.addLog({
      kind: 'dm', via, user: tap.username || `id ${senderId}`, text: shown,
      status: 'skip', result: "Tapped a button for an offer that's no longer in rules.json, so nothing was sent",
    });
    return { status: 'skip', reason: 'unknown rule' };
  }

  const found = tap.record ? { rec: tap.record, username: tap.username } : await findOpener(ctx, senderId, tap.username || '', rule.id);
  const rec = found.rec;
  const wantName = usesFirstName(rule);
  let username = found.username || rec?.username || tap.username || '';
  let firstName = rec?.firstName || '';
  if ((wantName && !rec) || !username) {
    const p = await lookUpPerson(senderId, username, wantName && !rec);
    username = p.username;
    firstName = firstName || p.firstName;
  }
  const logBase = { kind: 'dm', via, user: username || `id ${senderId}`, text: shown, rule: rule.name };

  // Stops a second send if both the instant notification and the backup
  // check see the same tap.
  const cooldown = await store.takeCooldown('t', rule.name, senderId, DM_COOLDOWN_SECONDS, ctx.dryRun);
  if (!cooldown.ok) {
    await store.addLog({ ...logBase, status: 'skip', result: 'Skipped: already sent this person the link in the last 10 minutes' });
    return { status: 'skip', reason: 'cooldown' };
  }

  const keyword = rec?.keyword || rule.keywords[0]?.original || '';
  const vars = { username, keyword, firstName };
  const first = fill(withoutGreeting(rule.message), vars);
  const second = fill(rule.follow_up, vars);
  const what = tap.typed ? 'They replied' : `Tapped "${rule.opener_button}"`;

  if (ctx.dryRun) {
    await store.addLog({ ...logBase, status: 'dry', result: `DRY RUN: ${what}, so would send the link${rule.button ? ` with a "${rule.button.title}" button` : ''}: "${clip(first, 160)}"` });
    return { status: 'dry' };
  }

  let how;
  try {
    how = await sendWithLink({ id: senderId }, first, rule.button);
  } catch (e) {
    if (isTemporary(e)) {
      return temporaryFailure({
        kind: 'm', id, cooldownKey: cooldown.key, logBase, error: e,
        payload: { kind: 'tap', id, senderId, username, text: tap.text, ts: tap.ts, ruleId: rule.id, typed: Boolean(tap.typed) },
      });
    }
    await dropOpener(ctx, rec);
    await store.addLog({ ...logBase, status: 'error', result: `${what}, but the link couldn't be sent`, error: describeError(e) });
    return { status: 'failed' };
  }

  let followUpError = null;
  if (second) {
    try {
      await ig.send({ id: senderId }, { text: clip(second, TEXT_MAX) });
    } catch (e) {
      followUpError = e;
    }
  }

  await dropOpener(ctx, rec);
  const plan = await planCheckIn(ctx, { rule, senderId, username, firstName, keyword, userTs: ts, triggerId: id });
  await store.recordPerson({ username, id: senderId, firstName, rule, stage: 'link' });
  const sent = `${what}, so sent the link${how}${nameNote(wantName, firstName)}`;
  if (followUpError) {
    await store.addLog({ ...logBase, status: 'warn', result: `${sent}, but the follow-up failed${plan}`, error: describeError(followUpError) });
  } else {
    await store.addLog({ ...logBase, status: 'ok', result: `${sent}${second ? ' + follow-up' : ''}${plan}` });
  }
  return { status: 'sent' };
}

// ---------------------------------------------------------------------
//  Webhook (instant)
// ---------------------------------------------------------------------

export async function processWebhook(body) {
  const deadline = Date.now() + 25_000;
  const state = await store.readStateFields('started_at', 'me');
  const ctx = await buildContext(state);
  await store.writeState({ last_webhook: new Date().toISOString() });
  if (!ctx.rules.length) return;

  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      if (Date.now() > deadline) return; // the backup check will pick up the rest
      try {
        if (change?.field === 'comments') await webhookComment(ctx, change.value || {});
        else if (['messages', 'messaging_postbacks'].includes(change?.field) && change.value) await webhookMessage(ctx, change.value, entry.id);
      } catch (e) {
        await store.addLog({ kind: 'system', status: 'error', result: 'Error while handling a webhook event', error: errorText(e) });
      }
    }
    for (const event of entry?.messaging || []) {
      if (Date.now() > deadline) return;
      try {
        await webhookMessage(ctx, event, entry.id);
      } catch (e) {
        await store.addLog({ kind: 'system', status: 'error', result: 'Error while handling a webhook event', error: errorText(e) });
      }
    }
  }
}

async function webhookComment(ctx, value) {
  const id = value.id ? String(value.id) : '';
  if (!id) return;
  if (isMe(ctx, value.from?.id, value.from?.username)) return;
  // Quick check first, so we only call Meta for comments that might match.
  if (typeof value.text === 'string' && !findRule(ctx.rules, value.text, { channel: 'comments', ignorePosts: true })) return;

  let comment;
  try {
    comment = await ig.comment(id); // re-fetch before acting
  } catch (e) {
    const user = value.from?.username || '';
    if (isTemporary(e)) {
      await store.queueRetry('c', id, { kind: 'comment', id, parentId: value.parent_id ? String(value.parent_id) : undefined, fetchTries: 1 });
      await store.addLog({ kind: 'comment', via: 'webhook', user, text: value.text, status: 'warn', result: "Couldn't load the comment (temporary problem). Will try again on the next check", error: describeError(e) });
    } else {
      await store.addLog({ kind: 'comment', via: 'webhook', user, text: value.text, status: 'error', result: "Couldn't load the comment (it may have been deleted)", error: describeError(e) });
    }
    return;
  }
  await handleComment(ctx, comment, { via: 'webhook', parentId: value.parent_id });
}

async function webhookMessage(ctx, event, entryId) {
  const senderId = event?.sender?.id ? String(event.sender.id) : '';
  if (!senderId || senderId === String(entryId || '')) return;

  // A "Send it to me" tap
  const pb = event?.postback;
  if (pb) {
    const payload = String(pb.payload || '');
    if (!payload.startsWith('SEND:')) return;
    await handleTap(ctx, {
      id: pb.mid || `pb.${senderId}.${event.timestamp}`, senderId, text: pb.title || '', ts: event.timestamp, ruleId: payload.slice(5),
    }, { via: 'webhook' });
    return;
  }

  const m = event?.message;
  if (!m || m.is_echo || m.is_deleted || m.is_unsupported) return;
  if (typeof m.text !== 'string' || !m.text || !m.mid) return;
  await handleDM(ctx, { id: m.mid, text: m.text, senderId, ts: event.timestamp }, { via: 'webhook' });
}

// ---------------------------------------------------------------------
//  Poll (backup check, every minute)
// ---------------------------------------------------------------------

function record(summary, result) {
  if (result && ['sent', 'fallback', 'dry'].includes(result.status)) summary.answered++;
}

export async function runPoll() {
  const t0 = Date.now();
  const deadline = t0 + POLL_TIME_BUDGET_SECONDS * 1000;
  const left = () => deadline - Date.now();

  // Only one check at a time.
  const locked = await store.redis().set(store.KEYS.pollLock, String(t0), { nx: true, ex: 50 });
  if (locked !== 'OK') return { ok: true, skipped: 'The previous check is still running.' };

  const summary = {
    ok: true, dryRun: isDryRun(), posts: 0, postsScanned: 0, conversations: 0, retries: 0, answered: 0, checkIns: 0, errors: [],
  };
  const updates = {};
  try {
    const state = await store.readState();
    const ctx = await buildContext(state);
    ctx.attempted = new Set();
    if (!ctx.rules.length) {
      summary.errors.push('No usable rules in rules.json (open /api/check to see why).');
    } else {
      await pollRetries(ctx, state, left, summary);
      await pollCheckIns(ctx, left, summary);
      await pollPosts(ctx, state, left, summary, updates);
      await pollConversations(ctx, state, left, summary, updates);
    }
  } catch (e) {
    summary.errors.push(errorText(e));
  }
  summary.ok = summary.errors.length === 0;
  summary.seconds = Math.round((Date.now() - t0) / 100) / 10;
  updates.last_poll = { at: new Date().toISOString(), ...summary, errors: summary.errors.slice(0, 5) };
  await store.writeState(updates);
  return summary;
}

async function pollRetries(ctx, state, left, summary) {
  for (const [field, raw] of Object.entries(state)) {
    if (!field.startsWith('retry:')) continue;
    if (left() < 12_000) break;
    await store.deleteStateFields(field); // removed first; re-added if it fails again
    const p = store.parseValue(raw);
    if (!p || typeof p !== 'object' || !p.id) continue;
    summary.retries++;
    try {
      if (p.kind === 'comment') {
        let comment;
        try {
          comment = await ig.comment(p.id);
        } catch (e) {
          const fetchTries = Number(p.fetchTries || 0) + 1;
          if (isTemporary(e) && fetchTries < MAX_TRIES) {
            await store.queueRetry('c', p.id, { ...p, fetchTries });
          } else {
            await store.addLog({ kind: 'comment', via: 'retry', status: 'error', result: `Gave up loading comment ${p.id}`, error: describeError(e) });
          }
          continue;
        }
        record(summary, await handleComment(ctx, comment, { via: 'retry', parentId: p.parentId }));
      } else if (p.kind === 'dm') {
        record(summary, await handleDM(ctx, p, { via: 'retry' }));
      } else if (p.kind === 'tap') {
        record(summary, await handleTap(ctx, p, { via: 'retry' }));
      }
    } catch (e) {
      summary.errors.push(`Retry ${p.id}: ${errorText(e)}`);
    }
  }
}

// Sends check-ins that are due, and forgets "Send it to me" DMs that
// nobody tapped within OPENER_VALID_DAYS.
async function pollCheckIns(ctx, left, summary) {
  const pending = await getPending(ctx);
  const now = Date.now();

  const stale = Object.keys(pending)
    .filter((f) => f.startsWith('open:') && !(now - toMs(pending[f].at) <= OPENER_VALID_DAYS * DAY));
  if (stale.length) {
    await store.dropPending(...stale);
    stale.forEach((f) => delete pending[f]);
  }

  for (const field of Object.keys(pending)) {
    const rec = pending[field];
    if (!field.startsWith('checkin:') || !(Number(rec.due) <= now)) continue;
    if (left() < 10_000) break;
    await store.dropPending(field); // removed first; re-added on a temporary error
    delete pending[field];

    const rule = ruleById(ctx.rules, rec.rule);
    const logBase = { kind: 'dm', via: 'check-in', user: rec.username || `id ${rec.senderId}`, rule: rule?.name || rec.rule };
    if (!rule || !rule.check_in || rule.on === false) {
      await store.addLog({ ...logBase, status: 'skip', result: 'Check-in not sent: this rule was switched off, or its check_in message was removed' });
      continue;
    }
    if (now > Number(rec.windowEnd) - 5 * MINUTE) {
      await store.addLog({ ...logBase, status: 'skip', result: "Check-in not sent: Instagram's 24-hour window had closed" });
      continue;
    }
    const text = fill(rule.check_in, { username: rec.username, keyword: rec.keyword, firstName: rec.firstName });
    if (ctx.dryRun) {
      await store.addLog({ ...logBase, status: 'dry', result: `DRY RUN: would send the check-in: "${clip(text, 160)}"` });
      continue;
    }
    try {
      const how = await sendWithLink({ id: rec.senderId }, text, rule.button);
      summary.checkIns++;
      await store.recordPerson({ username: rec.username, id: rec.senderId, firstName: rec.firstName, rule, stage: 'checkin' });
      await store.addLog({ ...logBase, status: 'ok', result: `Check-in sent${how}${nameNote(rule.check_in.includes('{first_name}'), rec.firstName)}` });
    } catch (e) {
      const tries = Number(rec.tries || 0) + 1;
      if (isTemporary(e) && tries < MAX_TRIES && now + 5 * MINUTE < Number(rec.windowEnd) - 5 * MINUTE) {
        const again = { ...rec, tries, due: now + 5 * MINUTE };
        await store.setPending({ [field]: again });
        pending[field] = again;
        await store.addLog({ ...logBase, status: 'warn', result: `Check-in: temporary Instagram problem. Will try again in 5 minutes (try ${tries} of ${MAX_TRIES})`, error: describeError(e) });
      } else {
        await store.addLog({ ...logBase, status: 'warn', result: "Couldn't send the check-in", error: describeError(e) });
      }
    }
  }
}

async function pollPosts(ctx, state, left, summary, updates) {
  const now = Date.now();

  // 1) The newest posts every minute; every post every ALL_POSTS_EVERY_MINUTES.
  const lastAll = Number(store.parseValue(state.posts_all_at)) || 0;
  const wantAll = now - lastAll >= ALL_POSTS_EVERY_MINUTES * 60 * 1000;
  const posts = [];
  try {
    let page = await ig.media(RECENT_POSTS_EVERY_MINUTE);
    while (true) {
      posts.push(...(page.data || []));
      const next = page.paging?.next;
      if (!next) {
        if (wantAll) updates.posts_all_at = now; // reached the oldest post
        break;
      }
      if (!wantAll || left() < 10_000) break; // the rest waits for the next full pass
      page = await ig.next(next);
    }
  } catch (e) {
    summary.errors.push(`Loading posts: ${describeError(e)}`);
  }
  summary.posts = posts.length;
  summary.allPosts = wantAll;

  // 2) Posts whose comment count changed
  for (const post of posts) {
    if (!post?.id) continue;
    const field = `count:${post.id}`;
    const stored = store.parseValue(state[field]);
    const count = Number(post.comments_count ?? 0);

    let since;
    if (!stored || typeof stored !== 'object') {
      // First time we see this post. Only scan it if it was published
      // after the app was switched on; otherwise just remember the count.
      if (count > 0 && toMs(post.timestamp) >= ctx.startedAt) since = ctx.startedAt;
      else {
        updates[field] = { n: count, at: now };
        continue;
      }
    } else if (Number(stored.n) === count) {
      continue;
    } else {
      since = Math.max(ctx.startedAt, Number(stored.at || 0) - 10 * 60 * 1000);
    }
    since = Math.max(since, now - MAX_COMMENT_AGE_DAYS * DAY);

    if (left() < 8_000) break; // out of time; the rest is checked next minute
    const scanStarted = Date.now();
    summary.postsScanned++;
    const result = await scanPost(ctx, post, since, left, summary);
    if (result.complete) updates[field] = { n: count, at: scanStarted };
  }
}

async function scanPost(ctx, post, since, left, summary) {
  let pages = 0;
  try {
    let page = await ig.comments(post.id);
    while (true) {
      pages++;
      const items = page.data || [];
      for (const c of items) {
        if (left() < 5_000) return { complete: false };
        if (!(toMs(c.timestamp) >= since)) continue;
        c.media = { id: post.id, permalink: post.permalink };
        record(summary, await handleComment(ctx, c, { via: 'poll' }));
      }
      // If comments come newest-first, stop once we're past the new ones.
      if (items.length > 1) {
        const first = toMs(items[0].timestamp);
        const last = toMs(items[items.length - 1].timestamp);
        if (first >= last && last < since) return { complete: true };
      }
      const next = page.paging?.next;
      if (!next || pages >= MAX_COMMENT_PAGES_PER_POST) return { complete: true };
      if (left() < 6_000) return { complete: false };
      page = await ig.next(next);
    }
  } catch (e) {
    summary.errors.push(`Comments on ${post.permalink || post.id}: ${errorText(e)}`);
    return { complete: false };
  }
}

async function pollConversations(ctx, state, left, summary, updates) {
  const checkpoint = store.parseValue(state.conv_since);
  const sinceT = Number(checkpoint?.t) || ctx.startedAt;
  const doneAtSince = new Set(Array.isArray(checkpoint?.ids) ? checkpoint.ids : []);
  const messageCutoff = Math.max(ctx.startedAt, Date.now() - MAX_DM_AGE_HOURS * HOUR);

  let newestT = sinceT;
  let newestIds = new Set(doneAtSince);
  let complete = true;

  try {
    let page = await ig.conversations(25);
    while (true) {
      let anyNew = false;
      for (const conv of page.data || []) {
        const updated = toMs(conv.updated_time);
        if (!(updated >= sinceT)) continue;
        if (updated === sinceT && doneAtSince.has(conv.id)) continue;
        anyNew = true;
        if (left() < 5_000) {
          complete = false;
          break;
        }
        summary.conversations++;
        const data = await ig.conversation(conv.id);
        const messages = [...(data?.messages?.data || [])].sort((a, b) => toMs(a.created_time) - toMs(b.created_time));
        for (const m of messages) {
          if (!(toMs(m.created_time) >= messageCutoff)) continue;
          record(summary, await handleDM(ctx, {
            id: m.id, text: m.message, senderId: m.from?.id, username: m.from?.username, ts: m.created_time,
          }, { via: 'poll' }));
        }
        if (updated > newestT) {
          newestT = updated;
          newestIds = new Set([conv.id]);
        } else if (updated === newestT) {
          newestIds.add(conv.id);
        }
      }
      if (!complete) break;
      const next = page.paging?.next;
      if (!next || !anyNew) break;
      if (left() < 6_000) {
        complete = false;
        break;
      }
      page = await ig.next(next);
    }
  } catch (e) {
    complete = false;
    summary.errors.push(`Checking DMs: ${describeError(e)}`);
  }
  if (complete) updates.conv_since = { t: newestT, ids: [...newestIds].slice(-50) };
}
