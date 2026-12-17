# ReferBuddy

Track your job applications and referrals, together with the people you follow. Everyone has a private dashboard and profile. People find each other by username and can follow one another, Instagram-style: once you accept someone's follow request, they can see your applications, read-only. The site owner manages accounts in Admin mode. Runs on your own computer, or online for free with **Vercel + Turso** (hosted SQLite).

**What it does**

- **Your own private dashboard.** Sign up with your name, a username you choose, your email and a password. Nobody else can see or change your data unless you let them follow you.
- **"Already applied?" check**: paste a job link or job ID to see if it's already tracked and what status it's in.
- **Duplicate warning** while adding a job: same link, same job ID, a job ID found inside a saved link, or the same company and role. Link matching ignores tracking parameters and knows the LinkedIn, Indeed, Greenhouse, Lever, Workday, Naukri and Glassdoor URL formats.
- **Statuses you control.** The defaults are *Directly applied, Asked for referral, Got referral, Nobody gave referral, Applied with referral, Accepted for OA, Rejected*. Add, rename, recolour, reorder or delete them.
- **Referrals**: record who referred you and their LinkedIn profile, shown in a "Referred by" column.
- **Your profile**: your details, your progress (applications over time, by status), your referral contacts, the companies you've applied to, your previous applications, and how many people you follow and who follow you.
- **People** (see below): search by name, username, company or college, follow, see followers and following, and block.
- **Profile details and photo**: add your company, role and college, and a photo if you like.
- **Messages**: chat with anyone you follow or who follows you, and see whether they're **online**. Messages and files are stored encrypted.
- **Notifications**: a bell (top right) for new messages, follow requests and accepted requests, and an email when a message arrives while you're away.
- **Suggested for you**: a few people to follow on your Dashboard and the People page, so newcomers can find people without knowing their username.
- **API keys**: let your own scripts add and update your applications (`/api/v1`), from a terminal or a Python script, without opening ReferBuddy.
- **Light or dark**: choose Light, Dark or Automatic (follows your device) in the account menu or Account → Appearance. The choice is saved in this browser.
- **Admin mode** for the site owner: add and delete users, reset passwords, open or close sign-ups.
- **Backup**: export JSON or CSV, import or merge a JSON backup.

## Usernames, following and blocking

- **Usernames**:
  - Everyone **chooses their own**. Accounts made before usernames existed, or added by the admin, pick one at their next sign-in.
  - A username is 3–20 characters: lowercase letters, numbers, `_` and `.`, starting with a letter.
  - You can change it **at most 5 times in any 12 months**; choosing your first one doesn't count. The database itself enforces the limit.
  - A username you give up becomes free for others.
- **Search** anyone by name, username, company or college and open their profile. Before they accept you, a profile shows only their name, username, details (company, role, college, photo) and follower counts; their applications, job links and referral contacts stay **hidden**.
- **Follow** sends a request. Once they **accept**, their profile unlocks: their applications, job links and referral contacts, read-only.
  - It works one way at a time. If Alice follows Bob and Bob accepts, Alice sees Bob's applications. Bob sees Alice's only after he follows her and she accepts.
  - Nobody can add, edit or delete anything on a page they follow, and **notes always stay private**.
- **People** shows four separate lists: **Followers** (who can see your applications), **Following** (whose applications you can see), **Requests** (people asking to follow you) and **Sent** (your requests waiting for an answer).
  - **Unfollow** someone or **remove** a follower; either takes effect immediately.
  - Changing a username never affects these lists: they're stored by account, not by name.
- **Block** someone (from their profile):
  - Any following between you ends, in both directions.
  - For them, your profile **doesn't exist**: they can't find you in search, open your profile or send you a request, and they get exactly the same answers as for a username nobody has.
  - **Unblock** from the Blocked list or their profile. Old follows don't come back; they would have to follow you again.

## Messages

- You can message someone while either of you follows the other (the follow request has been accepted) and neither has blocked the other. Use **Message** on their profile or in your Followers / Following lists, or open **Messages**.
- **Messages** lists your conversations, newest first, with unread counts; the badge in the navigation shows how many are unread. An open conversation picks up new messages within a few seconds, and shows **Seen** once they've read your last message.
- Enter sends; Shift+Enter starts a new line. Messages can be up to 2,000 characters. The **emoji** button adds emoji (your recent ones come first); a message of just one to three emoji is shown large.
- **Attach** a PDF or an image (PNG, JPG, GIF, WebP) up to **5 MB** with the paperclip, by pasting, or by dropping it on the conversation, with an optional caption. Images show in the conversation (click for full size); PDFs show as a card with Download. Files travel in 1 MB pieces (Vercel limits each request to 4.5 MB), the server checks that a file really is the type it claims, and each person can have up to 100 MB of files sent.
- Each message has a **⋯** menu:
  - **Edit** your own message for **10 minutes** after sending it; both of you see it marked *edited*.
  - **Delete for everyone** (your own messages): its text and file are erased, and both of you see *This message was deleted*.
  - **Delete for me** (any message): it disappears for you only.
- **Clear chat** (the conversation's **⋯** menu) empties it for you only; the other person keeps their copy.
- Edits and deletions reach the other person's open conversation within a few seconds, like new messages.
- If neither of you follows the other any more, the conversation stays readable but nobody can send until one of you follows again. Blocking hides it from both of you. Deleting an account deletes its messages.
- Only the two of you can read a conversation in the app; the admin can't. Every message and file is stored encrypted and sealed (see [Security](#security)). One that was changed, made up or moved around in the database shows as *This message couldn't be verified* instead of its text, and such a file isn't handed out.

## Notifications

- The **bell** (top right) shows new messages (one line per person, with how many), follow requests waiting for you and requests that were accepted (for 14 days). The number on it counts what's new since you last opened it. It updates every 30 seconds while ReferBuddy is open, and the tab title shows the same number.
- **Away emails**: when someone messages you and you haven't had ReferBuddy open for **15 minutes**, you get **one** email saying who wrote and how many messages, never what they wrote. No more emails come until you open ReferBuddy again.
- Emails go only to a **confirmed** address: new accounts get a confirmation link (valid 24 hours); others use **Account → Notifications → Send confirmation link**. Changing your email needs a new confirmation.
- Both are yours to turn off in **Account → Notifications** (*Show notifications*, *Email me when I'm away*).
- Emails need the email settings (see [Settings](#settings)). Without them the email options are hidden and everything else works. On your computer, `npm run dev` prints emails in the terminal instead of sending them.

## Suggested for you

- Your Dashboard and the top of the People page suggest people you might want to follow, a few at a time. **Show others** brings a new set, and each visit picks again.
- The picks are random, but some people are more likely to come up: people who follow you, people followed by people you follow, people at your company or from your college, new members and people active this week.
- **Follow** or **Not interested** and that person isn't suggested to you again.
- Never suggested: you, people you already follow or have asked to follow, people asking to follow you, and anyone either of you has blocked.
- Suggestions show only what anyone could already find by searching (name, username, company, role, college, photo). Who follows whom stays private.
- **Account → Suggestions → Suggest me to others** (on to begin with): turn it off and you're never suggested to anyone. People can still find you by search.

## API keys and the API

- **Account → API keys** creates a key for your own scripts. Give it a name, choose **Read and write** (list, add and update jobs) or **Read only** (list and check), and when it expires: 30 days, 90 days, 1 year or never. Up to 10 keys each.
- The key is shown **once**, with **Copy** and **Download** (a text file with the key and ready-to-run examples). ReferBuddy keeps only a fingerprint of it, made with a key from the pepper, so a leaked database can't be used to call the API. The list shows each key's name, last 4 characters, and when it was made, last used and expires. **Delete** stops it at once.
- A key reaches **only your own jobs and statuses**: never messages, people, follows or account settings, and it can't delete jobs. It isn't a session, and a session cookie doesn't open the API. While an admin-reset password waits to be changed, your keys wait too.
- Send it with every request as `Authorization: Bearer <key>`, with JSON bodies (`Content-Type: application/json`):

  | Request | What it does |
  |---|---|
  | `GET /api/v1/jobs` | Your jobs, newest first. `?status=Rejected` for one status. |
  | `GET /api/v1/jobs/check?link=…` | "Already applied?" (also `?jobId=`, or `?company=&role=`): `tracked`, and the matching jobs. |
  | `GET /api/v1/jobs/{id}` | One job. |
  | `POST /api/v1/jobs` | Add a job, or up to 50 as `{ "jobs": [ … ] }` (all or nothing). |
  | `PATCH /api/v1/jobs/{id}` | Change some fields, e.g. `{ "status": "Got referral" }`. |
  | `GET /api/v1/statuses` | Your statuses. |

- A job's fields: `company`, `role`, `jobId`, `jobLink`, `location`, `source`, `referrer`, `referrerLinkedIn`, `notes`, `appliedOn` (`2026-12-17`; today if left out) and `status` (its name in any letter case, or its id; your first status if left out). A job needs a company, role, job ID or link. Unknown fields are refused, so a typo doesn't go unnoticed.
- **Duplicates**: a job you already track (the same link, ignoring tracking parameters, or job ID; or the same company and role when one of the two has no link or job ID) isn't added again. The reply is `"result": "duplicate"` with the job you have. Send `"onDuplicate": "update"` to update that job with the fields sent instead, or `"add"` to add it anyway.
- A new status from the API goes into the job's history, as in the app, and followers see API-added jobs like any other. An open ReferBuddy tab shows them when you switch back to it.
- 60 requests a minute per key (`429` with `Retry-After` beyond that). Errors come back as `{ "error": "…" }` with a status code.

```bash
curl -X POST https://<your-site>/api/v1/jobs \
  -H "Authorization: Bearer rb_..." -H "Content-Type: application/json" \
  -d '{"company": "Acme", "role": "Software Engineer", "jobLink": "https://acme.example/jobs/123", "status": "Directly applied"}'
```

## Online status

- Next to people you're connected with (either of you follows the other, request accepted) you see **Online** while they're using ReferBuddy, otherwise when they were **last seen**. Online means active in the last 2 minutes; the server notes your activity at most once a minute.
- It's shown in your Followers and Following lists, on their profile, in Messages and in the open conversation.
- **It's mutual and you choose**: *Show when I'm online* in your account (on to begin with). Turn it off and nobody sees yours, and you don't see anyone else's.
- Never shown to people you aren't connected with, to someone who has only asked to follow you, or between people where either has blocked the other.

## Profile details and photo

- Add your **company**, **role** and **college** (each optional, up to 100 characters) and a **photo** from your account: choose a JPG, PNG or WebP of up to 5 MB, and your browser cuts it to a 256×256 square (keeping nothing else from the file) before it's uploaded; the server stores at most 512 KB. Remove any of them whenever you like.
- Like your name and username, they're visible to everyone signed in, except people you've blocked, and they show wherever you appear: profile, search results, follow lists, Messages and the Admin list.
- Search also finds people by company or college.
- The server checks that a photo's first bytes really are the image type it claims, and only signed-in people can load photos.

## Admin mode

The site owner's account is the admin and sees an **Admin** button. Admin mode lists users (name, username, email, number of jobs, followers and following; never the jobs themselves) and lets you:

- **Add a user** by email. They get a temporary password, and at first sign-in they choose their own password, name and username.
- **Reset a password.** This signs the user out and gives them a new temporary password.
- **Delete a user** together with all their data, follows and blocks.
- **Open or close new sign-ups.**

## Run it on your computer

Requires **Node.js 20.19 or newer**.

```bash
npm install
npm run set-password      # creates YOUR admin login (or: npm run set-password:show to see what you type)
npm run dev               # http://localhost:5173 (reloads as you change the code)
```

For everyday use, run `npm run build` once (and after each update), then `npm start` and open http://localhost:3000. Other people create their accounts with **Create an account** on the sign-in page.

`set-password` also creates `.env` with the password **pepper** the first time. Run it again any time to change the admin password, or give a different email to move the admin login to it (it never creates a second admin). You choose your name and username in the browser when you first sign in.

**Back up** `data/job-tracker.db` (everyone's data and password hashes) and `.env` (the pepper), keeping the two in separate places. Git ignores both. Every password depends on the pepper, and so does every stored message and file (they're encrypted with a key made from it), so keep it safe: **without it the messages can't be read by anyone, ever**. The app refuses to run with a different pepper rather than lock everyone out.

## Put it online for free (Vercel + Turso)

1. **Push this repository to GitHub.**
2. **Create the Vercel project.** At [vercel.com](https://vercel.com), sign up with GitHub (the Hobby plan is free), choose **Add New… → Project**, import this repository (**Job-Tracker** on GitHub) and click **Deploy**.
3. **Connect the database.** In the project's **Storage** tab, create a **Turso** database (free plan) and connect it to the project. Leave "Create database branch" unticked and the prefix empty.
4. **Add two secrets.** On your computer, run `npm run pepper` twice. In Vercel, go to **Settings → Environment Variables** and add:
   - `JOB_TRACKER_PEPPER` set to the first value. Also save it in your password manager: passwords and stored messages depend on it.
   - `JOB_TRACKER_SETUP_TOKEN` set to the second value.
5. **Redeploy.** In **Deployments**, open the **⋯** menu on the latest one and choose **Redeploy**.
6. **Create your admin login.** Open `https://<your-project>.vercel.app/#setup=<the setup token>` once and choose your name, username, email and password. The token stays in your browser (the part after `#` is never sent to the server's logs), and the page clears it from the address bar. The link stops working once an admin exists.

7. **Emails (optional).** For confirmation and "you have messages" emails, add the email settings below (for example a Gmail address with an [app password](https://myaccount.google.com/apppasswords): `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`), then redeploy. Away emails are sent when a message arrives, and checked whenever someone uses the site. To also catch quiet times, set `CRON_SECRET` and have a free scheduler such as [cron-job.org](https://cron-job.org) call `https://<your-project>.vercel.app/api/cron/notifications` every 5 minutes with the header `Authorization: Bearer <CRON_SECRET>` (Vercel's own free cron runs only once a day).

**Before each deploy, back up the online database** (Turso keeps some point-in-time history too, but don't rely on it alone). Database upgrades only ever add things, so going back to the previous deployment (Vercel's **Instant Rollback**) keeps working.

Every push to GitHub redeploys automatically, and the database is upgraded on the first request after a deploy. Your computer and the online site are separate databases; move jobs with **Data → Backup / Import**.

**Changing the admin password online later:**

```bash
npx vercel login
npx vercel link
npx vercel env pull .env.production.local --environment=production
npm run set-password:vercel
```

If Vercel hides the pepper (variables marked *Sensitive* come down as `[SENSITIVE]`), the command asks you to paste the one from your password manager. It refuses to use a different pepper, so it can't lock you out. Anyone can also change their own password from the account menu.

## Security

- **Password hashing**: Argon2id with RFC 9106's recommended parameters (64 MiB memory, 3 passes, 4 lanes).
  - **Salt**: a fresh random 16-byte salt for every hash.
  - **Pepper**: a 256-bit secret used as Argon2's secret key input, kept only in `.env` or the Vercel settings, never in the database.
  - The database stores only a keyed fingerprint of the pepper, so tools refuse to work with a different one.
  - Passwords are Unicode-normalised (NFKC), and common passwords are refused.
- **Messages and files are encrypted at rest** with AES-256-GCM, under a key derived from the pepper (HKDF-SHA256), so the key never goes in the database either.
  - **What it protects against**: someone who can read *and change* the database but doesn't have the pepper (a leaked database token, a copied or edited `data/` folder or backup), even with an ordinary account of their own.
    - **They can't read what people wrote or sent** from the database itself: every message's text and every file's bytes are stored encrypted.
    - **They can't pass off a change as genuine.** Each message is sealed together with its own row, its sender and recipient, its time and its file (a file's empty caption too). Each 1 MB piece of a file is sealed together with that file, its sender and recipient, and its place in the file. So a message or piece that was changed, made up, swapped with another, copied into a new row, or moved to another conversation, time, file or place fails its check: the message shows as *This message couldn't be verified*, with no text and no file, and the file isn't handed out. Text or bytes stored unencrypted count for nothing, except old ones while the upgrade below is running.
    - **They can't get the server to decrypt someone else's file**: a file only comes out through the message, and so the conversation, it was sent with.
  - **Its limits**:
    - It isn't end-to-end encryption: the server holds the key while it runs, so whoever runs the server (or has both the database and the pepper) can read messages.
    - It protects what is stored, not the accounts: someone who can change the database can still change an account (for example give themselves a session as someone else) and then read and send that person's messages through the app, as that person could.
    - Going back isn't detected, since that would need something kept outside the database: an older genuine copy put back (from an old backup, or a message as it was before an edit) still verifies. Likewise, a database in which nothing is encrypted (a new one before its first message, or one whose encrypted messages and files were all deleted or marked unencrypted) can't be told apart from one from before encryption: whatever is in it then is taken for old messages, upgraded and sealed. Nor is deleting detected: someone who can change the database can still delete messages or files, or make them look deleted.
    - Not everything is encrypted or sealed: who talks to whom and when, when messages were read or edited, file names, types and sizes, profile details and photos. So, for example, a file could be renamed, or cut short at a 1 MB boundary.
    - **Losing the pepper loses the stored messages and files too**, not only the passwords.
  - **Messages from before encryption existed** are encrypted and sealed in place when this version first starts (only with the pepper the database knows: until the admin has signed in with it, messages wait). They had no protection until then, so they're vouched for as they were at that moment; from then on, unencrypted text or bytes are refused everywhere. The database records where the upgrade started in a note sealed with its own key from the pepper, so deleting or changing that note can't get the app to accept or seal a forgery. On your computer the database file is then compacted, so nothing stored or deleted before is left readable in it. Backups made before then, and the hosted database's own history (Turso keeps point-in-time copies for a while), still hold those older messages unencrypted until they're deleted or expire.
  - Don't go back to an older version of the app after upgrading: it can't read encrypted messages, and what it writes counts as unverified (as do messages sent through the old version while a deploy is switching over).
  - Without the pepper, messages can't be read or sent: the server answers with a clear error instead, as it does for sign-ins.
- **Accounts are isolated**: every query is scoped to the signed-in user, so even identical job IDs can't touch someone else's data.
- **Following and blocking**:
  - Access to someone's applications is checked against the database on every request, so unfollowing, removing a follower or blocking takes effect immediately.
  - Followers never see your notes or your status history, and nobody else ever sees your email.
  - Whether two people may message each other is checked in the same database statement that stores the message (or the edit).
  - Chat files are only ever sent to the two people in the conversation, and only while they can see the message; a file's first bytes must match its type (PDF or PNG/JPG/GIF/WebP; no SVG or anything that could run code). Profile photos get the same check (JPG, PNG or WebP only).
  - Online status is only shared between connected people who both share theirs, never across a block.
- **Usernames**:
  - Unique (enforced by the database).
  - Availability checks first go through a **Bloom filter**, so most "is this free?" questions need only a tiny version read instead of a username lookup. A "maybe taken" answer is always confirmed by the database, so the filter can't wrongly refuse or allow a name.
  - Every server instance rebuilds its filter when any username changes.
- **Sign-in**:
  - A wrong password and an unknown email get the same answer in the same time.
  - Sign-ins are limited to 5 per address per 15 minutes (a successful sign-in doesn't wipe earlier failed guesses), and new accounts to 5 per address per hour, counted in the database so the limits hold on Vercel too.
  - Searches, profile views, follow requests, messages and username checks are rate-limited too, and so are profile photos and looking at the conversation of someone you've never messaged and aren't connected to, so nobody can collect everyone's photo and details by trying every account in turn.
  - Temporary passwords must be changed at the first sign-in.
- **Sessions**: a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie scoped to `/api` (`Secure` online), stored only as a SHA-256 hash. It expires after 14 days. Changing your password signs out your other sessions.
- **Requests**:
  - Writes from other sites, and anything that isn't JSON, are refused.
  - On your computer, requests to unknown host names are refused, which blocks DNS rebinding.
  - A strict Content Security Policy and other security headers are set.
- **Not yet available: email verification.** The app can't send email, so sign-ups aren't verified. Before accepting a follow request, make sure you know who the username belongs to.
- **Limit of the "doesn't exist" illusion**: usernames are unique, so someone you've blocked could still notice that your username isn't available to register.

## Settings

Put these in `.env` on your computer, or in the Vercel project settings online.

| Variable | Where | Meaning |
|---|---|---|
| `JOB_TRACKER_PEPPER` | both | Password pepper (base64, 32+ bytes; `npm run pepper` makes one), also the source of the message encryption key. Secret; losing it loses passwords and stored messages. |
| `JOB_TRACKER_SETUP_TOKEN` | optional | Enables the one-time `#setup=` link for creating the first admin (16+ characters). |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Vercel | Set by the Turso integration. If they're in `.env` on your computer, the local server uses Turso too. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | optional | The mail server for confirmation and away emails. Port 465 uses TLS from the start; 587 (the default) upgrades with STARTTLS. Or give it all as one `SMTP_URL`, e.g. `smtps://user:pass@smtp.example.com`. |
| `MAIL_FROM` | with SMTP | Who emails come from, e.g. `ReferBuddy <you@example.com>`. Defaults to `SMTP_USER` when that's an address. |
| `APP_URL` | optional | The site's address for links in emails. Online it defaults to the Vercel production address; set it if you use your own domain. |
| `CRON_SECRET` | optional | 16+ random characters (`npm run pepper` makes one). Lets a scheduler call `/api/cron/notifications` to send away emails. |
| `PORT` | computer | Defaults to 3000 for `npm start` and 5173 for `npm run dev`. |
| `HOST` | computer | Defaults to this computer only. `0.0.0.0` makes it reachable from other devices; only do that behind HTTPS. |
| `ALLOWED_HOSTS` | computer | Extra host names to accept besides localhost, comma-separated. |
| `DATA_DIR` | computer | Folder for `job-tracker.db` (default `data`). |
| `COOKIE_SECURE` | computer | `true` when you serve it over HTTPS yourself. |
| `TRUST_PROXY` | computer | The number of proxies in front of the app (usually `1`), or their addresses, e.g. `loopback`. Don't use `true`: it lets visitors pick their own address and dodge the sign-in limit. |

## Tests

```bash
npm test
```

## Project layout

```
api/index.js       the Vercel Function (serves /api/* online)
vercel.json        Vercel build, routing and security headers
server/
  index.js         runs it on your computer (Vite middleware in dev, dist/ in production)
  app.js           API: accounts, sessions, data, people (search, profiles, photos, follows, blocks, suggestions), messages, notifications, online status, admin; security headers and guards
  db.js            SQLite (libSQL) schema, migrations and every query (all scoped by user)
  crypto.js        encryption at rest for messages and files (AES-256-GCM, key from the pepper); API key fingerprints
  bloom.js         the Bloom filter in front of username lookups
  password.js      Argon2id hashing with salt + pepper; temporary passwords
  set-password.js  "npm run set-password" / "set-password:vercel" (the admin login)
  config.js        settings, .env, pepper, Turso and email handling
  mail.js          sending email (SMTP), and the confirmation and away emails
  suggest.js       picking "Suggested for you"
  jobs-api.js      the API for scripts (/api/v1): checking what's sent, status names, duplicates
src/
  lib/             shared logic (usernames and names, duplicate matching, referrers, statuses, jobs, profile stats, import/export)
  backends/api.js  browser side of the API
  components/      Dashboard, Profile, People, Messages, Admin, sign-in/sign-up and the rest of the screens
```
