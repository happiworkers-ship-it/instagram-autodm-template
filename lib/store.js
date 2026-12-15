// Everything the app remembers lives in Upstash Redis (free).
//
// What is saved:
//   igdm:state          one "hash" with: started_at, last_poll, last_webhook,
//                       conv_since, me, count:<post id>, retry:<kind>:<id>
//   igdm:done:c:<id>    a comment that was handled (kept 30 days)
//   igdm:done:m:<id>    a DM that was handled (kept 30 days)
//   igdm:cool:...       cooldowns (24 hours for comments, 10 minutes for DMs)
//   igdm:tries:...      how many times a temporary error happened
//   igdm:log            the activity log (newest first, max 500)
//   igdm:pending        "Send it to me" DMs waiting for a tap (open:...) and
//                       planned check-in messages (checkin:...)
//   igdm:people         everyone who asked for an offer (for the People page)
import { Redis } from '@upstash/redis';
import { REDIS_PREFIX, LOG_MAX_ENTRIES, HANDLED_MEMORY_DAYS } from '../config.js';
import { env, redact, toMs } from './util.js';

let client = null;

function redisUrl() {
  return env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
}
function redisToken() {
  return env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
}

export function redisConfigured() {
  return Boolean(redisUrl() && redisToken());
}

export function redis() {
  if (!client) {
    if (!redisConfigured()) {
      throw new Error(
        'The database is not connected. In Vercel, open your project → Storage → add Upstash Redis (free) and connect it, then redeploy.',
      );
    }
    client = new Redis({ url: redisUrl(), token: redisToken() });
  }
  return client;
}

const key = (name) => REDIS_PREFIX + name;

export const KEYS = {
  state: key('state'),
  log: key('log'),
  pollLock: key('lock:poll'),
  pending: key('pending'),
  people: key('people'),
};

// The database client sometimes hands back text and sometimes already-
// parsed objects. These two helpers make both cases look the same.
export function parseValue(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function asObject(value) {
  if (!value) return {};
  if (Array.isArray(value)) {
    const obj = {};
    for (let i = 0; i + 1 < value.length; i += 2) obj[value[i]] = value[i + 1];
    return obj;
  }
  return value;
}

// ---------------------------------------------------------------------
//  The shared "state" hash
// ---------------------------------------------------------------------

export async function readState() {
  return asObject(await redis().hgetall(KEYS.state));
}

export async function readStateFields(...fields) {
  const result = await redis().hmget(KEYS.state, ...fields);
  if (Array.isArray(result)) {
    const obj = {};
    fields.forEach((f, i) => { obj[f] = result[i]; });
    return obj;
  }
  return result || {};
}

export async function writeState(fields) {
  const clean = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    clean[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  if (Object.keys(clean).length) await redis().hset(KEYS.state, clean);
}

export async function deleteStateFields(...fields) {
  if (fields.length) await redis().hdel(KEYS.state, ...fields);
}

// The moment the app was first switched on. Set once, never changed.
// Anything older than this is ignored.
export async function ensureStartedAt(state) {
  let value = state?.started_at;
  if (!value) {
    await redis().hsetnx(KEYS.state, 'started_at', new Date().toISOString());
    value = await redis().hget(KEYS.state, 'started_at');
  }
  return toMs(value);
}

// ---------------------------------------------------------------------
//  "Already handled" claims
// ---------------------------------------------------------------------

// kind is 'c' (comment) or 'm' (message). Returns true if WE got the
// claim, false if someone else already handled (or is handling) it.
export async function claim(kind, id) {
  const ok = await redis().set(key(`done:${kind}:${id}`), '1', {
    nx: true,
    ex: HANDLED_MEMORY_DAYS * 86400,
  });
  return ok === 'OK';
}

export async function releaseClaim(kind, id) {
  await redis().del(key(`done:${kind}:${id}`));
}

// ---------------------------------------------------------------------
//  Cooldowns
// ---------------------------------------------------------------------

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 60) || 'rule';
}

// Returns { ok: true, key } if the person is NOT in cooldown (and starts
// the cooldown now), or { ok: false } if they are.
// In DRY_RUN mode cooldowns are kept separately, so testing never blocks
// real sends later.
export async function takeCooldown(kind, ruleName, personId, seconds, dryRun) {
  const k = key(`${dryRun ? 'dry:' : ''}cool:${kind}:${slug(ruleName)}:${personId}`);
  const ok = await redis().set(k, '1', { nx: true, ex: seconds });
  return { ok: ok === 'OK', key: k };
}

export async function deleteKey(k) {
  if (k) await redis().del(k);
}

// Returns true at most once per `seconds` for a given name.
// Used so the same warning isn't logged over and over.
export async function once(name, seconds) {
  const ok = await redis().set(key(name), '1', { nx: true, ex: seconds });
  return ok === 'OK';
}

// ---------------------------------------------------------------------
//  Retries for temporary errors
// ---------------------------------------------------------------------

export async function countTry(kind, id) {
  const k = key(`tries:${kind}:${id}`);
  const n = Number(await redis().incr(k));
  if (n === 1) await redis().expire(k, 3 * 86400);
  return n;
}

export async function queueRetry(kind, id, payload) {
  await writeState({ [`retry:${kind}:${id}`]: payload });
}

// ---------------------------------------------------------------------
//  Waiting taps and planned check-ins
// ---------------------------------------------------------------------

// Returns { field: record } with every record already parsed.
export async function readPending() {
  const raw = asObject(await redis().hgetall(KEYS.pending));
  const out = {};
  for (const [field, value] of Object.entries(raw)) {
    const v = parseValue(value);
    if (v && typeof v === 'object') out[field] = v;
  }
  return out;
}

export async function setPending(fields) {
  const clean = {};
  for (const [k, v] of Object.entries(fields)) clean[k] = JSON.stringify(v);
  if (Object.keys(clean).length) await redis().hset(KEYS.pending, clean);
}

export async function dropPending(...fields) {
  if (fields.length) await redis().hdel(KEYS.pending, ...fields);
}

// ---------------------------------------------------------------------
//  People (who asked for what)
// ---------------------------------------------------------------------

// stage: 'asked'   = got the "Send it to me" DM
//        'link'    = got the link
//        'checkin' = got the check-in message
//        'no_dm'   = Instagram wouldn't let the bot DM them
//        'no'      = replied "no thanks"
// Never throws: the People page must never stop a message going out.
export async function recordPerson({ username, id, firstName, rule, stage, at }) {
  try {
    const k = username ? String(username).toLowerCase() : id ? `id:${id}` : '';
    if (!k || !rule) return;
    const when = at || new Date().toISOString();
    const p = parseValue(await redis().hget(KEYS.people, k));
    const person = p && typeof p === 'object' ? p : { first: when, offers: {} };
    person.u = username || person.u || '';
    person.id = person.id || (id ? String(id) : '');
    person.fn = firstName || person.fn || '';
    if (!person.last || when > person.last) person.last = when;
    const offer = person.offers?.[rule.id] || {};
    offer.name = rule.name;
    if (!offer[stage] || when > offer[stage]) offer[stage] = when;
    if (stage === 'link') offer.n = Number(offer.n || 0) + 1;
    person.offers = { ...(person.offers || {}), [rule.id]: offer };
    await redis().hset(KEYS.people, { [k]: JSON.stringify(person) });
  } catch (e) {
    console.error('Could not update the People list:', redact(e?.message || String(e)));
  }
}

export async function readPeople() {
  const raw = asObject(await redis().hgetall(KEYS.people));
  return Object.values(raw).map(parseValue).filter((x) => x && typeof x === 'object');
}

// ---------------------------------------------------------------------
//  Activity log
// ---------------------------------------------------------------------

export async function addLog(entry) {
  const clean = { t: new Date().toISOString() };
  for (const [k, v] of Object.entries(entry)) {
    if (v === undefined || v === null || v === '') continue;
    clean[k] = typeof v === 'string' ? redact(v).slice(0, 700) : v;
  }
  console.log('[activity]', JSON.stringify(clean));
  try {
    await redis().lpush(KEYS.log, JSON.stringify(clean));
    await redis().ltrim(KEYS.log, 0, LOG_MAX_ENTRIES - 1);
  } catch (e) {
    console.error('Could not save to the activity log:', redact(e?.message || String(e)));
  }
}

export async function readLog(count = 100) {
  const items = await redis().lrange(KEYS.log, 0, count - 1);
  return (items || []).map(parseValue).filter((x) => x && typeof x === 'object');
}
