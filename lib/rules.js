// Reads rules.json, checks it for mistakes, and matches text to rules.
import fs from 'node:fs';
import path from 'node:path';
import { BUTTON_TEXT_MAX, BUTTON_TITLE_MAX, TEXT_MAX, OPENER_BUTTON, CHECK_IN_AFTER_HOURS } from '../config.js';

let cached = null;

function readRulesFile() {
  const places = [new URL('../rules.json', import.meta.url), path.join(process.cwd(), 'rules.json')];
  let lastError;
  for (const place of places) {
    try {
      return fs.readFileSync(place, 'utf8');
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`rules.json was not found (${lastError?.code || lastError?.message})`);
}

// Returns { rules, warnings, error }. "error" means nothing will work
// until rules.json is fixed. "warnings" are smaller problems.
export function loadRules() {
  if (cached) return cached;
  const result = { rules: [], warnings: [], error: null };

  let text;
  try {
    text = readRulesFile();
  } catch (e) {
    result.error = e.message;
    return (cached = result);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    result.error = `rules.json has a typo, so it can't be read: ${e.message}. Look for a missing comma, a missing quote, or an extra comma after the last item.`;
    return (cached = result);
  }

  const list = Array.isArray(data) ? data : Array.isArray(data?.rules) ? data.rules : null;
  if (!list) {
    result.error = 'rules.json must be a list of rules: it should start with [ and end with ].';
    return (cached = result);
  }

  const ids = new Set();
  list.forEach((raw, i) => {
    const rule = validateRule(raw, i, result.warnings);
    if (!rule) return;
    if (ids.has(rule.id)) {
      result.warnings.push(`Rule ${i + 1} ("${rule.name}") has the same name as an earlier rule. Give each rule its own name, or "Send it to me" taps and check-ins may use the wrong one.`);
    }
    ids.add(rule.id);
    result.rules.push(rule);
  });
  if (!result.rules.length) result.warnings.push('There are no usable rules, so nothing will be sent.');
  else if (!result.rules.some((r) => r.on)) result.warnings.push('Every rule is switched off ("on": false), so nothing will be sent.');
  return (cached = result);
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (['true', 'yes', '1', 'on'].includes(value.toLowerCase().trim())) return true;
    if (['false', 'no', '0', 'off'].includes(value.toLowerCase().trim())) return false;
  }
  return fallback;
}

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function validateRule(raw, i, warnings) {
  const label = `Rule ${i + 1}${raw?.name ? ` ("${raw.name}")` : ''}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${label} isn't written as { ... }, so it was skipped.`);
    return null;
  }

  const name = String(raw.name || `Rule ${i + 1}`).trim();

  const keywords = toList(raw.keywords)
    .map((k) => ({ original: k, compact: compact(k) }))
    .filter((k) => {
      if (!k.compact) warnings.push(`${label}: the keyword "${k.original}" has no letters or numbers, so it was ignored.`);
      return Boolean(k.compact);
    });
  if (!keywords.length) {
    warnings.push(`${label} has no keywords, so it was skipped.`);
    return null;
  }

  let match = String(raw.match || 'exact').toLowerCase().trim();
  if (!['exact', 'contains'].includes(match)) {
    warnings.push(`${label}: "match" must be "exact" or "contains". Using "exact".`);
    match = 'exact';
  }

  const message = String(raw.message || '').trim();
  if (!message) {
    warnings.push(`${label} has no "message", so it was skipped.`);
    return null;
  }
  const followUp = String(raw.follow_up || '').trim();

  // Link button (optional)
  let button = null;
  const title = String(raw.button_title || '').trim();
  const url = String(raw.button_url || '').trim();
  if (title || url) {
    if (!url) {
      warnings.push(`${label}: "button_title" is set but "button_url" is empty, so no button will be added.`);
    } else if (!/^https?:\/\/\S+$/i.test(url)) {
      warnings.push(`${label}: "button_url" must start with https:// (got "${url}"). No button or link will be sent.`);
    } else {
      let buttonTitle = title || 'Open link';
      if (buttonTitle.length > BUTTON_TITLE_MAX) {
        warnings.push(`${label}: "button_title" is longer than ${BUTTON_TITLE_MAX} characters, so it was shortened.`);
        buttonTitle = buttonTitle.slice(0, BUTTON_TITLE_MAX).trim();
      }
      button = { title: buttonTitle, url };
      if (toBool(raw.on, true) && /^https?:\/\/(www\.)?example\.com(\/|$)/i.test(url)) {
        warnings.push(`${label}: "button_url" is still the example link (${url}). Change it to your real link before you go live.`);
      }
    }
  }

  // Post filter (optional)
  let posts = null; // null = every post
  const postUrls = toList(raw.posts);
  if (postUrls.length) {
    posts = new Set();
    for (const u of postUrls) {
      const code = shortcode(u);
      if (code) posts.add(code);
      else warnings.push(`${label}: "${u}" doesn't look like an Instagram post link, so it was ignored.`);
    }
    if (!posts.size) warnings.push(`${label}: none of the "posts" links could be read, so this rule won't answer any comments.`);
  }

  // "Send it to me" first DM for comments (optional)
  const opener = String(raw.opener || '').trim();
  let openerButton = String(raw.opener_button || '').trim() || OPENER_BUTTON;
  if (openerButton.length > BUTTON_TITLE_MAX) {
    warnings.push(`${label}: "opener_button" is longer than ${BUTTON_TITLE_MAX} characters, so it was shortened.`);
    openerButton = openerButton.slice(0, BUTTON_TITLE_MAX).trim();
  }

  // Check-in message (optional)
  const checkIn = String(raw.check_in || '').trim();
  let checkInHours = Number(raw.check_in_after_hours ?? CHECK_IN_AFTER_HOURS);
  if (!Number.isFinite(checkInHours) || checkInHours <= 0) {
    warnings.push(`${label}: "check_in_after_hours" must be a number of hours, like 20. Using ${CHECK_IN_AFTER_HOURS}.`);
    checkInHours = CHECK_IN_AFTER_HOURS;
  }
  if (checkInHours > 23) {
    warnings.push(`${label}: "check_in_after_hours" is over 23. Instagram only allows messages within 24 hours, so 23 is used.`);
    checkInHours = 23;
  }

  const rule = {
    id: slug(name),
    name,
    on: toBool(raw.on, true),
    keywords,
    match,
    comments: toBool(raw.comments, true),
    dms: toBool(raw.dms, true),
    posts,
    postUrls,
    message,
    follow_up: followUp,
    button,
    opener,
    opener_button: openerButton,
    check_in: checkIn,
    check_in_after_hours: checkInHours,
    success_replies: toList(raw.success_replies),
    fallback_replies: toList(raw.fallback_replies),
  };

  if (!rule.comments && !rule.dms) warnings.push(`${label}: both "comments" and "dms" are false, so this rule never runs.`);
  if (opener && !rule.comments) warnings.push(`${label}: "opener" is only used for comments, but "comments" is false.`);
  if (opener && opener.length > BUTTON_TEXT_MAX) {
    warnings.push(`${label}: "opener" is over ${BUTTON_TEXT_MAX} characters, so the "Send it to me" button can't be added and people get the link straight away.`);
  }

  // Length checks
  if (button) {
    const commentText = followUp ? `${message}\n\n${followUp}` : message;
    if (rule.comments && commentText.length > BUTTON_TEXT_MAX) {
      warnings.push(`${label}: message + follow_up is over ${BUTTON_TEXT_MAX} characters, so comment DMs will be sent as plain text with the link on its own line (no button).`);
    }
    if (rule.dms && message.length > BUTTON_TEXT_MAX) {
      warnings.push(`${label}: "message" is over ${BUTTON_TEXT_MAX} characters, so DM replies will be sent as plain text with the link on its own line (no button).`);
    }
  }
  if (message.length + followUp.length > TEXT_MAX - 50) {
    warnings.push(`${label}: the message is very long. Instagram allows about ${TEXT_MAX} characters, so it may be shortened.`);
  }
  if (rule.comments && !rule.fallback_replies.length) {
    warnings.push(`${label}: no "fallback_replies", so nothing is posted when a DM can't be delivered.`);
  }
  if (rule.comments && rule.fallback_replies.length && !rule.dms) {
    warnings.push(`${label}: fallback replies ask people to DM you, but "dms" is false, so their DM won't be answered automatically.`);
  }
  return rule;
}

// ---------------------------------------------------------------------
//  Text matching
// ---------------------------------------------------------------------

// Lowercase; remove accents, @mentions, punctuation and emojis.
// "Guíde!!! 🙏 @friend" → "guide"
export function normalize(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')               // accents
    .replace(/@[\p{L}\p{N}._]+/gu, ' ')     // @mentions
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')       // punctuation, emojis, symbols
    .trim();
}

export function words(text) {
  const n = normalize(text);
  return n ? n.split(' ').slice(0, 300) : [];
}

export function compact(text) {
  return words(text).join('');
}

// exact:    the whole comment is the keyword ("AI SEO" = "aiseo" = "Ai-Seo!")
// contains: the keyword appears as whole word(s) ("I want the guide" ✓, "guides" ✗)
function keywordMatches(keyword, tokens, mode) {
  const target = keyword.compact;
  if (mode === 'exact') return tokens.join('') === target;
  for (let i = 0; i < tokens.length; i++) {
    let joined = '';
    for (let j = i; j < tokens.length; j++) {
      joined += tokens[j];
      if (joined === target) return true;
      if (joined.length >= target.length || !target.startsWith(joined)) break;
    }
  }
  return false;
}

// Finds the first rule (top to bottom) that matches.
//   channel:     'comments' or 'dms'
//   permalink:   the post's link (for rules limited to certain posts)
//   ignorePosts: true = don't check the post filter (quick pre-check)
// Returns { rule, keyword } or null.
export function findRule(rules, text, { channel, permalink = '', ignorePosts = false } = {}) {
  const tokens = words(text);
  if (!tokens.length) return null;
  const code = shortcode(permalink);
  for (const rule of rules || []) {
    if (rule.on === false) continue;
    if (channel === 'comments' && !rule.comments) continue;
    if (channel === 'dms' && !rule.dms) continue;
    if (channel === 'comments' && rule.posts && !ignorePosts) {
      if (!code || !rule.posts.has(code)) continue;
    }
    for (const keyword of rule.keywords) {
      if (keywordMatches(keyword, tokens, rule.match)) return { rule, keyword: keyword.original };
    }
  }
  return null;
}

// "https://www.instagram.com/reel/ABC123/?igsh=xyz" → "ABC123"
export function shortcode(url) {
  const m = String(url || '').match(/instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------
//  Message text helpers
// ---------------------------------------------------------------------

// Fills in {first_name}, {username} and {keyword}.
// - {first_name}: their first name. If Instagram doesn't share it, it is
//   left out together with the space before it, so "Hey {first_name}!"
//   becomes "Hey!".
// - {username}: their @username. If unknown, "{username}" (or
//   "@{username}") becomes "there".
export function fill(template, { username, keyword, firstName } = {}) {
  if (!template) return '';
  return String(template)
    .replace(/\s*\{first_name\}/g, (m) => (firstName ? m.replace('{first_name}', firstName) : ''))
    .replace(/@?\{username\}/g, (m) => (username ? (m.startsWith('@') ? `@${username}` : username) : 'there'))
    .replace(/\{keyword\}/g, keyword || '');
}

// True if any of the rule's messages or replies use {first_name}.
export function usesFirstName(rule) {
  return [rule.message, rule.follow_up, rule.opener, rule.check_in, ...(rule.success_replies || []), ...(rule.fallback_replies || [])]
    .some((t) => typeof t === 'string' && t.includes('{first_name}'));
}

// After "Hey Sam! Want the guide?" the next message shouldn't say
// "Hey Sam!" again, so a greeting at the very start is left out:
// "Hey {first_name}! Here's your…" -> "Here's your…"
export function withoutGreeting(template) {
  const t = String(template || '');
  const rest = t.replace(/^\s*(hey|hi|hiya|hello)\s*\{first_name\}\s*[!,.]?\s*/i, '');
  if (rest === t || !rest) return t;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

// A rule's short id, made from its name: "Free Guide ($0)" -> "free_guide_0".
export function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'rule';
}

export function ruleById(rules, id) {
  return (rules || []).find((r) => r.id === id) || null;
}

const TITLES = new Set(['dr', 'mr', 'mrs', 'ms', 'miss', 'prof', 'rev', 'pastor', 'coach']);
const NOT_NAMES = new Set(['the', 'a', 'an', 'my', 'i', 'official', 'team', 'real', 'its', "it's", 'mrs.', 'dr.']);

// "Sam Jones" -> "Sam". "Dr Jane Smith" -> "Jane". Returns '' when
// the name doesn't look like a first name (empty, emoji only, a business
// name starting with "The", very long), so the message just says "Hey!".
export function firstNameFrom(name) {
  if (typeof name !== 'string') return '';
  const clean = (w) => w.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}]+$/gu, '');
  let parts = name.trim().split(/\s+/).map(clean).filter(Boolean);
  if (parts.length > 1 && TITLES.has(parts[0].toLowerCase())) parts = parts.slice(1);
  const word = parts[0] || '';
  if (!word || word.length > 20 || NOT_NAMES.has(word.toLowerCase())) return '';
  if (!/^[\p{L}\p{M}'’-]+$/u.test(word)) return '';
  const oneCase = word === word.toLowerCase() || word === word.toUpperCase();
  return oneCase ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word;
}

export function pick(list) {
  if (!list || !list.length) return '';
  return list[Math.floor(Math.random() * list.length)];
}
