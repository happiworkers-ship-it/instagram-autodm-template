// /api/webhook: Meta calls this instantly when someone comments or DMs.
//
// GET  = Meta's one-time "is this really your server?" check.
// POST = a new comment or message. The signature is checked first so
//        nobody else can trigger sends.
import crypto from 'node:crypto';
import { env, safeEqual, textResponse, errorText } from '../lib/util.js';
import { processWebhook } from '../lib/engine.js';
import { addLog } from '../lib/store.js';

export async function GET(request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token') || '';
  const challenge = url.searchParams.get('hub.challenge') || '';
  const expected = env('WEBHOOK_VERIFY_TOKEN');

  if (mode === 'subscribe' && expected && token && safeEqual(token, expected)) {
    return textResponse(challenge, 200);
  }
  return textResponse('Forbidden', 403);
}

export async function POST(request) {
  const rawBody = await request.text();
  const secret = env('META_APP_SECRET');
  const signature = request.headers.get('x-hub-signature-256') || '';

  if (!secret || !signatureIsValid(rawBody, signature, secret)) {
    const why = !secret
      ? 'META_APP_SECRET is not set in Vercel'
      : signature
        ? 'Signature did not match. Check META_APP_SECRET is the App Secret of the same Meta app the webhook belongs to.'
        : 'No signature header (probably not from Meta)';
    console.warn(`Webhook ignored: ${why}`);
    // Only log to the activity page when it looks like Meta tried (so bots can't fill the log).
    if (signature || !secret) {
      await addLog({ kind: 'system', status: 'warn', result: 'Ignored a webhook: signature check failed', error: why });
    }
    return textResponse('OK', 200);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return textResponse('OK', 200);
  }

  try {
    await processWebhook(body);
  } catch (e) {
    console.error('Webhook processing failed:', errorText(e));
    await addLog({ kind: 'system', status: 'error', result: 'Webhook processing failed', error: errorText(e) });
  }
  // Always answer 200 so Meta keeps sending webhooks. Anything missed is
  // picked up by the backup check (/api/poll).
  return textResponse('OK', 200);
}

function signatureIsValid(rawBody, header, secret) {
  const match = /^sha256=([a-f0-9]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  const given = Buffer.from(match[1], 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
