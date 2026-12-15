// /privacy: a short privacy policy (Meta asks for one before an app goes Live).
// Your name, Instagram and email come from "Your details" at the top of
// config.js. Edit the text below if you'd like; it's plain HTML.
import { htmlResponse, page, esc } from '../lib/util.js';
import { YOUR_NAME, YOUR_INSTAGRAM, YOUR_EMAIL, PRIVACY_UPDATED } from '../config.js';

export async function GET() {
  const name = esc(YOUR_NAME);
  const handle = esc(YOUR_INSTAGRAM);
  const email = esc(YOUR_EMAIL);
  const body = `<h1>Privacy Policy</h1>
<p class="muted">Last updated: ${esc(PRIVACY_UPDATED)}</p>

<div class="card">
<h2>Who runs this service</h2>
<p>This service is run by ${name} for the Instagram account ${handle}.
Questions about this policy or your data: <a href="mailto:${email}">${email}</a>.</p>

<h2>What this service is</h2>
<p>This is a small automation tool used by ${handle}.
When you comment a specific keyword on one of the account's posts, or send the account a keyword
in a direct message, it automatically sends you the information or link you asked for.</p>

<h2>What information is used</h2>
<ul>
  <li>Your Instagram username and the Instagram-provided ID linked to your comment or message.</li>
  <li>The text of comments you leave on the account's posts and of messages you send to the account.</li>
</ul>
<p>This information comes from Instagram (Meta) and is only used to check for keywords and reply to you.</p>

<h2>What is stored, and for how long</h2>
<ul>
  <li>The IDs of comments and messages that were answered, kept for up to 30 days so you are never sent the same reply twice.</li>
  <li>A short activity log (username, the keyword message, and whether the reply worked), limited to the most recent 500 events and used only to check that the tool works.</li>
  <li>Cooldown markers (kept for at most 24 hours) so you don't receive repeated messages.</li>
  <li>If you're sent a "Send it to me" message, a note that it is waiting for your tap, kept for up to 7 days.</li>
  <li>If you're sent a link, a planned check-in message, sent once within 24 hours of your last message or tap and cancelled if you message the account first.</li>
  <li>A list of who asked for what: your Instagram username, first name (if Instagram shares it), which offer you asked for and when. It is used only by the account owner to follow up with people who asked, and kept until you ask for it to be deleted.</li>
</ul>

<h2>What is NOT done</h2>
<ul>
  <li>Your information is never sold, rented or shared with anyone for marketing.</li>
  <li>No advertising or tracking cookies are used.</li>
  <li>Data is only used to reply to you.</li>
</ul>

<h2>Where data is processed</h2>
<p>The tool runs on Vercel (hosting) and Upstash (database), and uses the Instagram Platform from Meta.
Your use of Instagram is also covered by <a href="https://privacycenter.instagram.com/policy" target="_blank" rel="noopener">Instagram's own Privacy Policy</a>.</p>

<h2>Deleting your data</h2>
<p>To ask for your data to be deleted, send a direct message to ${handle} saying "delete my data",
or email <a href="mailto:${email}">${email}</a>. It will be removed within 30 days.
Most other data is deleted automatically within 30 days.</p>

<h2>Changes</h2>
<p>If this policy changes, the updated version will be posted on this page.</p>
</div>`;
  return htmlResponse(page('Privacy Policy', body, { indexable: true }));
}
