# Instagram Auto-DM

Your own free "comment a keyword, get a DM" bot for Instagram. It runs on your own free accounts, so there's no monthly fee and nobody else holds your Instagram access.

## What it does

- **Someone comments your keyword** (like `GUIDE`) on any of your posts, old ones too → they get a short DM with a button to your link, and a quick public reply under their comment, like "Check your DMs 👀".
- **Someone DMs you the keyword** → they get the link too.
- **Optional "Send it to me" tap:** commenters first get a short question with a **Send it to me** button, and the link when they tap.
- **Optional check-in** (new): about 20 hours after someone gets the link, a short "Did you get a chance to look?" message.
- It **never** answers your own comments, and never answers anything from before it was switched on.

## How to set it up

Use the **Instagram Auto-DM Kit** skill in Claude. Say "set up my Instagram auto-DM" and it walks you through every click, one small step at a time. It takes about 2 hours in total, and you can split it over several days.

You'll need:
- An Instagram **Business** or **Creator** account
- Free accounts on **GitHub**, **Vercel** and **cron-job.org** (the skill shows you how)
- A Meta app with **API setup with Unified login**, and a system-user token that starts with `EAA` and never expires (the skill shows you how)
- A second Instagram account, or a friend, for testing

## Your files

| File | What it is | Will you edit it? |
|---|---|---|
| `rules.json` | Your keywords and messages | **Yes.** The skill writes it for you; you paste it in on GitHub. |
| `config.js` | Your details for the privacy page (at the top), and rarely-changed settings | Once, at the start |
| `api/`, `lib/`, `public/` | The bot itself | No |
| `package.json`, `vercel.json` | Settings for Vercel | No |

To edit a file: open it on GitHub, click the **pencil** icon, make your change, and click **Commit changes**. Vercel updates your bot by itself in about a minute.

## Your pages

Replace `<address>` with your Vercel address and `<CRON_SECRET>` with your own key.

| Page | What it's for |
|---|---|
| `<address>/api/check?key=<CRON_SECRET>` | Tests every setting and your Meta connection. Never sends anything. Look here first if something's wrong. |
| `<address>/api/log?key=<CRON_SECRET>` | What the bot did recently, and whether it's live or in test mode |
| `<address>/api/people?key=<CRON_SECRET>` | Everyone who asked for an offer, with a spreadsheet download |
| `<address>/privacy` | Your privacy policy, for Meta |

## Your settings in Vercel

Vercel → your project → **Settings → Environment Variables**. After changing any of them, **redeploy**.

| Name | What it is |
|---|---|
| `IG_ACCESS_TOKEN` | Your system-user token (starts with `EAA`) |
| `IG_USER_ID` | Your Instagram account ID (a long number) |
| `META_APP_SECRET` | Your Meta app secret |
| `WEBHOOK_VERIFY_TOKEN` | A password you make up, typed into Meta once |
| `CRON_SECRET` | A password you make up (letters and numbers only), the key to your pages |
| `DRY_RUN` | `true` = test mode, nothing is sent. `false` = live. |

The database settings are added for you when you connect Upstash from Vercel's **Storage** tab.

## How it keeps you safe

- **Test mode first:** with `DRY_RUN=true`, the log shows what *would* be sent, and nothing is.
- **Never twice:** every comment and message it handles is remembered, so nobody gets the same DM twice.
- **Cooldowns:** the same person gets the same offer at most once a day from comments.
- **Instagram's rules:** it only messages people within Instagram's 24-hour window.
- **Secrets stay secret:** your token and app secret are never shown on any page or written to any log, and fake webhooks are ignored.
- **Extra key lock:** every call to Meta proves it knows your app secret. Switch on **Require app secret** in your Meta app (App settings → Advanced) once the check page says the key lock is OK.

## Good to know

- Instagram allows **one** DM in reply to a comment. After that, the bot can only message someone within 24 hours of their last message or "Send it to me" tap.
- **The backup check:** a free cron-job.org job opens `<address>/api/poll?key=<CRON_SECRET>` every minute. It catches anything Meta's instant notifications miss, and sends "Send it to me" links and check-ins on time. The skill sets it up with you.
- **Vercel's free Hobby plan** is for personal, non-commercial use. If this is for a business, check Vercel's terms and whether you need their Pro plan.
