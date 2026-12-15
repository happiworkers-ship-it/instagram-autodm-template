// /api/poll?key=CRON_SECRET: the backup check.
// cron-job.org calls this every minute. It looks for new comments and DMs
// that the webhook might have missed, and retries temporary failures.
import { checkKey, jsonResponse, errorText } from '../lib/util.js';
import { runPoll } from '../lib/engine.js';

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;
  try {
    const summary = await runPoll();
    return jsonResponse(summary, 200);
  } catch (e) {
    // Usually means the database isn't connected.
    const error = errorText(e);
    console.error('Backup check failed:', error);
    return jsonResponse({ ok: false, error }, 500);
  }
}

export const POST = GET;
