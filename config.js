// =====================================================================
//  config.js: settings you might need to change one day.
//
//  Fill in "Your details" just below, once. After that you normally
//  don't need to touch this file.
//  Your secrets (token, app secret, etc.) are NOT in here. They live in
//  Vercel → your project → Settings → Environment Variables.
//
//  After changing anything here, commit on GitHub. Vercel redeploys
//  automatically in about a minute.
// =====================================================================

// ---------------------------------------------------------------------
//  Your details (shown on your privacy page, /privacy)
//  Keep the straight double quote marks "like this" and the ; at the end.
//  Change only the words inside the quote marks, and don't type a " in them.
// ---------------------------------------------------------------------

export const YOUR_NAME = "YOUR NAME OR BUSINESS NAME";
export const YOUR_INSTAGRAM = "@yourinstagram";
export const YOUR_EMAIL = "you@example.com";
export const PRIVACY_UPDATED = "MONTH YEAR"; // for example "January 2027"

// ---------------------------------------------------------------------
//  Meta API address
// ---------------------------------------------------------------------

// Where Meta's API lives. With "API setup with Unified login" and a
// system-user token (starts with EAA), this is graph.facebook.com.
export const API_HOST = 'https://graph.facebook.com';

// Which version of Meta's API to use. If Meta retires this version,
// change it to the newer one (for example 'v24.0').
export const API_VERSION = 'v23.0';

// The path used to send DMs and private replies to comments.
// {IG_USER_ID} is swapped for your Instagram account ID automatically.
export const SEND_PATH = '{IG_USER_ID}/messages';

// The path used to reply publicly under a comment.
// {COMMENT_ID} is swapped for the comment's ID automatically.
export const REPLY_PATH = '{COMMENT_ID}/replies';

// Which instant notifications (webhooks) your Instagram account sends to
// this app. Must match the fields ticked in Meta → your app → Use cases →
// API setup with Unified login → Configure webhooks.
// The check page has a button that switches these on for your account.
// messaging_postbacks = someone tapped a "Send it to me" button.
export const WEBHOOK_FIELDS = ['comments', 'messages', 'messaging_postbacks'];

// ---------------------------------------------------------------------
//  "Send it to me" tap and check-in messages
// ---------------------------------------------------------------------

// Optional. To try the "Send it to me" tap and the check-in message on a
// few accounts first, list their usernames here, like ['myfriend', 'my2ndaccount'].
// Only they get the tap and check-in; everyone else gets the link straight
// away. [] (empty) means everyone gets them.
export const TRY_NEW_FLOW_ONLY_FOR = [];

// The label on the button in the first DM (max 20 characters).
// A rule can use its own with "opener_button".
export const OPENER_BUTTON = 'Send it to me';

// How many hours after the link is sent the check-in goes out, unless a
// rule sets its own "check_in_after_hours". Instagram only allows messages
// within 24 hours of the person's last message or tap, so the bot never
// waits longer than 23 hours.
export const CHECK_IN_AFTER_HOURS = 20;

// How long a "Send it to me" button keeps working after it was sent.
export const OPENER_VALID_DAYS = 7;

// If someone replies to the "Send it to me" DM instead of tapping, they get
// the link too, unless their whole reply is one of these.
export const NO_THANKS = ['no', 'nope', 'nah', 'no thanks', 'no thank you', 'not now', 'stop', 'unsubscribe'];

// ---------------------------------------------------------------------
//  Safety limits
// ---------------------------------------------------------------------

// The same person can trigger the same rule at most once per this
// many seconds. Comments and DMs are counted separately.
export const COMMENT_COOLDOWN_SECONDS = 24 * 60 * 60; // 24 hours
export const DM_COOLDOWN_SECONDS = 10 * 60;           // 10 minutes

// How long a handled comment/message ID is remembered (so it is never
// answered twice).
export const HANDLED_MEMORY_DAYS = 30;

// Comments older than this are ignored. Keep it LOWER than
// HANDLED_MEMORY_DAYS so an old comment can never be answered twice.
export const MAX_COMMENT_AGE_DAYS = 25;

// DMs older than this are ignored (Instagram only lets you answer
// recent messages anyway).
export const MAX_DM_AGE_HOURS = 24;

// Instagram only allows a private reply to a comment up to 7 days old.
export const PRIVATE_REPLY_WINDOW_DAYS = 7;

// How many times to try when Instagram says "temporary problem".
export const MAX_TRIES = 3;

// Meta error codes that mean "temporary problem, try again later".
// Any other error when DMing someone means "can't DM this person".
export const TEMPORARY_ERROR_CODES = [1, 2, 4, 17, 32, 613];

// ---------------------------------------------------------------------
//  Instagram message limits
// ---------------------------------------------------------------------

export const BUTTON_TEXT_MAX = 640;  // max text length on a message with a button
export const BUTTON_TITLE_MAX = 20;  // max button label length
export const TEXT_MAX = 1000;        // max length of a plain text message

// ---------------------------------------------------------------------
//  Housekeeping
// ---------------------------------------------------------------------

export const LOG_MAX_ENTRIES = 500;           // activity log size
export const POLL_TIME_BUDGET_SECONDS = 25;   // the backup check stops early (cron-job.org waits ~30s; Vercel allows 60s)
export const REQUEST_TIMEOUT_SECONDS = 15;    // give up on a single Meta request after this long
export const MAX_COMMENT_PAGES_PER_POST = 20; // backup check reads at most 20 × 50 comments per post per run

// The backup check looks at your newest posts every minute, and at ALL your
// posts (for comments on old posts) only every this many minutes. This keeps
// it quick and well inside the free plans on accounts with lots of posts.
// Webhooks still catch comments on old posts instantly.
export const RECENT_POSTS_EVERY_MINUTE = 100;
export const ALL_POSTS_EVERY_MINUTES = 10;
export const REDIS_PREFIX = 'igdm:';          // prefix for everything saved in the database
