// Vercel Function: vercel.json routes every /api/* request here. Vercel serves the built
// front end (dist/) itself. The database is Turso (hosted SQLite), connected through the
// Vercel Marketplace integration, which sets TURSO_DATABASE_URL and TURSO_AUTH_TOKEN
// (or the same names with the custom prefix chosen when connecting it).
import { createApp, createMisconfiguredApp } from '../server/app.js'
import { appUrlFromEnv, databaseConfig, mailConfigFromEnv, readCronSecret, readPepper, readSetupToken } from '../server/config.js'
import { openDatabase } from '../server/db.js'
import { createMailer } from '../server/mail.js'

function build() {
  const database = databaseConfig()
  if (!database.remote) {
    return createMisconfiguredApp(
      'The database is not connected. In Vercel, connect a Turso database to this project (Storage tab), then redeploy.',
    )
  }
  const mail = mailConfigFromEnv()
  return createApp({
    repo: openDatabase(database),
    getPepper: readPepper,
    secureCookies: true, // always HTTPS on Vercel
    trustProxy: true, // Vercel sets X-Forwarded-For to the real client address
    allowedHosts: null, // Vercel only routes requests for this project's domains
    hosted: true,
    setupToken: readSetupToken(), // lets you create the login in the browser, once
    // Email (SMTP_* settings): confirming addresses, and telling people who are away about new messages.
    mailer: mail ? createMailer(mail) : null,
    appUrl: appUrlFromEnv(), // APP_URL, or the production address Vercel provides
    cronSecret: readCronSecret(), // lets a scheduler send away-emails while nobody is using the site
  })
}

export default build()
