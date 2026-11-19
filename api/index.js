// Vercel Function: vercel.json routes every /api/* request here. Vercel serves the built
// front end (dist/) itself. The database is Turso (hosted SQLite), connected through the
// Vercel Marketplace integration, which sets TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.
import { createApp, createMisconfiguredApp } from '../server/app.js'
import { databaseConfig, readPepper, readSetupToken } from '../server/config.js'
import { openDatabase } from '../server/db.js'

function build() {
  if (!process.env.TURSO_DATABASE_URL) {
    return createMisconfiguredApp(
      'The database is not connected. In Vercel, add the Turso integration (Storage) so TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are set, then redeploy.',
    )
  }
  return createApp({
    repo: openDatabase(databaseConfig()),
    getPepper: readPepper,
    secureCookies: true, // always HTTPS on Vercel
    trustProxy: true, // Vercel sets X-Forwarded-For to the real client address
    allowedHosts: null, // Vercel only routes requests for this project's domains
    hosted: true,
    setupToken: readSetupToken(), // lets you create the login in the browser, once
  })
}

export default build()
