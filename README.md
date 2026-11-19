# Job Tracker

A personal job-application tracker with a private email + password login and a SQLite database. Run it on your own computer, or put it online for free with **Vercel + Turso** (hosted SQLite).

**What it does**

- **"Already applied?" check**: paste a job link or job ID to see if it's already tracked and what status it's in.
- **Duplicate warning** while adding a job: same link, same job ID, a job ID found inside a saved link, or the same company and role. Link matching ignores tracking parameters (`utm_*`, `trk`, `refId`, …) and knows the LinkedIn, Indeed, Greenhouse, Lever, Workday, Naukri and Glassdoor URL formats.
- **Statuses you control.** The defaults are *Directly applied, Asked for referral, Got referral, Nobody gave referral, Applied with referral, Accepted for OA, Rejected*. You can add, rename, recolour, reorder and delete them.
- **Referrals**: record who referred you and their LinkedIn profile. The jobs table shows a "Referred by" column linking to their profile, and names you've used before autocomplete along with their LinkedIn link.
- **Status history** per job, a pipeline bar, filters and search.
- **Backup**: export JSON or CSV, import or merge a JSON backup.

## Run it on your computer

Requires **Node.js 20.19 or newer**.

```bash
npm install
npm run set-password      # or: npm run set-password:show   to see the password as you type
npm run dev               # http://localhost:5173 (reloads as you change the code)
```

For everyday use, run `npm run build` once (and after each update), then `npm start` and open http://localhost:3000.

`set-password` asks for your email and a password (at least 12 characters). The first time, it also creates `.env` with your password **pepper**. Run it again any time to change your email or password; it signs out every open session.

**Back up** `data/job-tracker.db` (your jobs and the password hash) and `.env` (the pepper), keeping the two in separate places. If you lose `.env`, run `npm run set-password` to set a new password; your jobs are not affected. Or use **Data → Backup (.json)** in the app. Git ignores both `data/` and `.env`, so they never end up on GitHub.

## Put it online for free (Vercel + Turso)

Vercel can't keep a database file between requests, so the online version stores its SQLite database in **Turso**, a hosted SQLite service with a free plan that connects to Vercel in a few clicks.

1. **Push this repository to GitHub.** Your data and `.env` are not included.
2. **Create the Vercel project.** Go to [vercel.com](https://vercel.com), sign up with GitHub (the Hobby plan is free), then choose **Add New… → Project**, import **Job-Tracker** and click **Deploy**. The build settings come from `vercel.json`. At this point the site says "The database is not connected"; that's the next step.
3. **Connect the database.** In the project, open the **Storage** tab, create a **Turso** database (free plan) and connect it to the project for all environments. This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for you.
4. **Add two secrets.** On your computer, run `npm run pepper` twice and copy the two values. In Vercel, go to **Settings → Environment Variables** and add:
   - `JOB_TRACKER_PEPPER` set to the first value. Also save it in your password manager.
   - `JOB_TRACKER_SETUP_TOKEN` set to the second value.
5. **Redeploy.** Go to **Deployments**, open the **⋯** menu on the latest deployment and choose **Redeploy**. Settings only apply to new deployments.
6. **Create your login.** Open `https://<your-project>.vercel.app`, fill in your email, a password and the setup token, and you're in. This setup page only works while no login exists, so it is permanently off afterwards, and you can delete `JOB_TRACKER_SETUP_TOKEN`.

From then on, every push to GitHub redeploys automatically.

**To change the online password later**, run this from the project folder:

```bash
npx vercel login
npx vercel link
npx vercel env pull .env.production.local --environment=production
npm run set-password:vercel
```

If Vercel doesn't hand back the pepper (variables marked *Sensitive* stay hidden), the command asks you to paste it. `.env.production.local` contains secrets and is git-ignored.

Your computer and the online site are separate trackers with separate databases. To move jobs between them, use **Data → Backup (.json)** on one and **Data → Import → Merge** on the other.

## Security

- **Password hashing**: Argon2id with RFC 9106's recommended parameters (64 MiB memory, 3 passes, 4 lanes).
  - **Salt**: a fresh random 16-byte salt for every hash.
  - **Pepper**: a 256-bit secret used as Argon2's secret key input. It lives only in `.env` or the Vercel settings, never in the database, so a copy of the database alone can't be used to guess the password.
  - Passwords are Unicode-normalised (NFKC) before hashing, and very common passwords are refused.
  - Hashes made with weaker settings are upgraded automatically at sign-in.
- **Sign-in**:
  - A wrong email and a wrong password get the same error and take the same time.
  - Each address gets 5 attempts per 15 minutes. Attempts are counted in the database before the password is checked, so the limit holds even with parallel requests and across Vercel's serverless instances.
  - A sign-in that was being checked when the password changed can't complete.
- **Sessions**: a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie scoped to `/api` (and `Secure` online). Only its SHA-256 hash is stored, and it expires after 14 days.
- **Requests**:
  - Writes from other sites, and anything that isn't JSON, are refused.
  - On your computer, requests to unknown host names are refused, which blocks DNS-rebinding attacks.
  - A strict Content Security Policy and other security headers are set.
- **On your computer**:
  - The server listens on this computer only, on both `127.0.0.1` and `::1`.
  - The dev server never serves the database folder, `.env` or the server code.

## Settings

Put these in `.env` on your computer, or in the Vercel project settings for the online version.

| Variable | Where | Meaning |
|---|---|---|
| `JOB_TRACKER_PEPPER` | both | Password pepper (base64, 32+ bytes; `npm run pepper` makes one). Secret. |
| `JOB_TRACKER_SETUP_TOKEN` | optional | Lets you create the first login in the browser (16+ characters). Off once a login exists. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Vercel | Set by the Turso integration. If they're in `.env` on your computer, the local server uses Turso too. |
| `PORT` | computer | Defaults to 3000 for `npm start` and 5173 for `npm run dev`. |
| `HOST` | computer | Defaults to this computer only. `0.0.0.0` makes it reachable from other devices; only do that behind HTTPS. |
| `ALLOWED_HOSTS` | computer | Extra host names to accept besides localhost, comma-separated. |
| `DATA_DIR` | computer | Folder for `job-tracker.db` (default `data`). |
| `COOKIE_SECURE` | computer | `true` when you serve it over HTTPS yourself. |
| `TRUST_PROXY` | computer | `true`, a hop count, or proxy addresses when a reverse proxy forwards requests. |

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
  app.js           API: sign-in, setup, sessions, data; security headers and guards
  password.js      Argon2id hashing with salt + pepper
  db.js            SQLite (libSQL) schema, migrations, queries, sign-in limits
  set-password.js  "npm run set-password" / "set-password:vercel"
  config.js        settings, .env and pepper handling
src/
  lib/             shared logic (duplicate matching, referrers, statuses, jobs, import/export)
  backends/api.js  browser side of the API
  components/      Dashboard, QuickCheck, Pipeline, JobList, JobForm, StatusManager, DataPanel, SignIn
```
