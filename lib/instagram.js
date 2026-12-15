// Talks to Meta's API (Instagram API with Unified login, graph.facebook.com).
// The token is sent in the "Authorization: Bearer" header, never in a URL,
// and is never logged.
//
// Extra key lock: every call also sends "appsecret_proof", a code made from
// your token and META_APP_SECRET. Once "Require app secret" is switched on
// in Meta, a stolen token is useless without your app secret too.
import crypto from 'node:crypto';
import {
  API_HOST,
  API_VERSION,
  SEND_PATH,
  REPLY_PATH,
  TEMPORARY_ERROR_CODES,
  REQUEST_TIMEOUT_SECONDS,
} from '../config.js';
import { env, redact } from './util.js';
import { addLog, once } from './store.js';

export class MetaError extends Error {
  constructor(info) {
    super(info.message || 'Unknown error from Meta');
    this.name = 'MetaError';
    this.status = info.status;       // HTTP status, e.g. 400
    this.code = info.code;           // Meta error code, e.g. 10
    this.subcode = info.subcode;     // Meta error_subcode
    this.type = info.type;           // e.g. OAuthException
    this.fbtrace = info.fbtrace;     // Meta's trace id (useful for Meta support)
    this.network = Boolean(info.network);
    this.raw = info.raw;             // the full error object Meta sent back
  }
}

// "Temporary" errors: retry later instead of posting the fallback reply.
export function isTemporary(e) {
  if (!e) return false;
  if (e.network) return true;
  if (Number(e.status) >= 500) return true;
  return TEMPORARY_ERROR_CODES.includes(Number(e.code));
}

// One readable line, e.g. "(#10) User cannot be messaged (code 10/2534022, HTTP 400)"
export function describeError(e) {
  if (!e) return '';
  if (e instanceof MetaError) {
    const bits = [];
    if (e.code !== undefined) bits.push(`code ${e.code}${e.subcode ? '/' + e.subcode : ''}`);
    if (e.status) bits.push(`HTTP ${e.status}`);
    return redact(`${e.message}${bits.length ? ` (${bits.join(', ')})` : ''}`);
  }
  return redact(e.message || String(e));
}

function apiBase() {
  return `${API_HOST.replace(/\/+$/, '')}/${API_VERSION}`;
}

function myId() {
  return env('IG_USER_ID');
}

function idPath(id) {
  return encodeURIComponent(String(id));
}

// ---------------------------------------------------------------------
//  Extra key lock (appsecret_proof)
// ---------------------------------------------------------------------

// Set when Meta said our proof was wrong (META_APP_SECRET doesn't belong to
// the token's app). Calls then go without it, so nothing stops working.
let proofRejected = false;

export function keyLockStatus() {
  return { secretSet: Boolean(env('META_APP_SECRET')), rejected: proofRejected };
}

function proofFor(token) {
  const secret = env('META_APP_SECRET');
  return secret ? crypto.createHmac('sha256', secret).update(token).digest('hex') : '';
}

function isProofError(e) {
  return Number(e?.code) === 100 && /appsecret_proof/i.test(String(e?.message || ''));
}

async function call(method, pathOrUrl, options = {}) {
  try {
    return await callOnce(method, pathOrUrl, options);
  } catch (e) {
    if (options.noProof || proofRejected || !env('META_APP_SECRET') || !isProofError(e)) throw e;
    proofRejected = true;
    if (await once('warned:proof', 86400).catch(() => false)) {
      await addLog({
        kind: 'system',
        status: 'warn',
        result: "The extra key lock is off: Meta didn't accept the code made from META_APP_SECRET, so messages are sent without it. Check META_APP_SECRET is the App Secret of the same Meta app as your token.",
        error: describeError(e),
      });
    }
    return callOnce(method, pathOrUrl, { ...options, noProof: true });
  }
}

async function callOnce(method, pathOrUrl, { query, body, timeoutMs, noProof } = {}) {
  const token = env('IG_ACCESS_TOKEN');
  if (!token) throw new MetaError({ message: 'IG_ACCESS_TOKEN is not set in Vercel' });

  let url;
  if (/^https?:\/\//i.test(pathOrUrl)) {
    // A "next page" link from Meta. Only follow it to Meta's own server,
    // and strip any token from it (we send ours in the header).
    url = new URL(pathOrUrl);
    if (url.origin !== new URL(API_HOST).origin) {
      throw new MetaError({ message: 'Refused to follow a paging link to a different website' });
    }
    url.searchParams.delete('access_token');
  } else {
    url = new URL(`${apiBase()}/${String(pathOrUrl).replace(/^\/+/, '')}`);
  }
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const proof = noProof || proofRejected ? '' : proofFor(token);
  if (proof) url.searchParams.set('appsecret_proof', proof);
  else url.searchParams.delete('appsecret_proof');

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs || REQUEST_TIMEOUT_SECONDS * 1000),
    });
  } catch (e) {
    const why = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'request timed out' : (e?.message || String(e));
    throw new MetaError({ message: `Network problem talking to Meta: ${redact(why)}`, network: true });
  }

  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = null;
  }

  if (!res.ok || !data || data.error) {
    const err = data?.error || {};
    let message = err.message || `HTTP ${res.status} from Meta`;
    if (err.error_user_msg && !message.includes(err.error_user_msg)) message += ` ${err.error_user_msg}`;
    if (!data) message = `HTTP ${res.status}: Meta sent back something that isn't JSON`;
    throw new MetaError({
      status: res.status,
      code: err.code,
      subcode: err.error_subcode,
      type: err.type,
      fbtrace: err.fbtrace_id,
      message: redact(message),
      raw: data?.error ? JSON.parse(redact(JSON.stringify(data.error))) : undefined,
    });
  }
  return data;
}

// ---------------------------------------------------------------------
//  The calls this app uses
// ---------------------------------------------------------------------

export const ig = {
  // My Instagram account
  account: () =>
    call('GET', idPath(myId()), { query: { fields: 'id,username' } }),

  // My posts (follow paging.next with ig.next)
  media: (limit = 100) =>
    call('GET', `${idPath(myId())}/media`, {
      query: { fields: 'id,permalink,comments_count,timestamp', limit },
    }),

  // Comments on one post (follow paging.next with ig.next)
  comments: (mediaId) =>
    call('GET', `${idPath(mediaId)}/comments`, {
      query: { fields: 'id,text,username,timestamp,from', limit: 50 },
    }),

  // One comment, with the post it belongs to
  comment: (commentId) =>
    call('GET', idPath(commentId), {
      query: { fields: 'id,text,username,timestamp,from,media{id,permalink}' },
    }),

  // DM conversations, most recently updated first
  conversations: (limit = 25) =>
    call('GET', `${idPath(myId())}/conversations`, {
      query: { platform: 'instagram', fields: 'id,updated_time', limit },
    }),

  // The last 10 messages of one conversation
  conversation: (conversationId) =>
    call('GET', idPath(conversationId), {
      query: { fields: 'messages.limit(10){id,message,from,created_time}' },
    }),

  // Next page of any list
  next: (url) => call('GET', url),

  // Send a DM or private reply.
  //   recipient = { comment_id: '...' }  → private reply to a comment
  //   recipient = { id: '...' }          → DM to someone who messaged you
  send: (recipient, message) =>
    call('POST', SEND_PATH.replace('{IG_USER_ID}', idPath(myId())), {
      body: { recipient, message },
    }),

  // Public reply under a comment
  reply: (commentId, text) =>
    call('POST', REPLY_PATH.replace('{COMMENT_ID}', idPath(commentId)), {
      body: { message: text },
    }),

  // The name and/or @username of someone who DMed or commented (best effort,
  // short timeout). Instagram doesn't share the name for everyone.
  person: (userId, fields = 'name,username') =>
    call('GET', idPath(userId), { query: { fields }, timeoutMs: 4000 }),

  // Which apps receive instant notifications (webhooks) for your account,
  // and for which fields. Used by the check page.
  subscriptions: () =>
    call('GET', `${idPath(myId())}/subscribed_apps`),

  // Switch on instant notifications for your account (Unified login:
  // POST /{IG_USER_ID}/subscribed_apps with the system-user token).
  subscribe: (fields) =>
    call('POST', `${idPath(myId())}/subscribed_apps`, {
      query: { subscribed_fields: fields.join(',') },
    }),

  // Used only by the check page to help find your Instagram account ID
  linkedAccounts: () =>
    call('GET', 'me/accounts', {
      query: { fields: 'name,instagram_business_account{id,username}', limit: 50 },
    }),
};
