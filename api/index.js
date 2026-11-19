// Vercel Function: vercel.json routes every /api/* request here. Vercel serves the built
// front end (dist/) itself. The database is Turso (hosted SQLite), connected through the
// Vercel Marketplace integration, which sets TURSO_DATABASE_URL and TURSO_AUTH_TOKEN
// (or the same names with the custom prefix chosen when connecting it).
import { createApp, createMisconfiguredApp } from '../server/app.js'
import { databaseConfig, readPepper, readSetupToken } from '../server/config.js'
import { openDatabase } from '../server/db.js'

function build() {
  const database = databaseConfig()
  if (!database.remote) {
    return createMisconfiguredApp(
      'The database is not connected. In Vercel, connect a Turso database to this project (Storage tab), then redeploy.',
    )
  }
  return createApp({
    repo: openDatabase(database),
    getPepper: readPepper,
    secureCookies: true, // always HTTPS on Vercel
    trustProxy: true, // Vercel sets X-Forwarded-For to the real client address
    allowedHosts: null, // Vercel only routes requests for this project's domains
    hosted: true,
    setupToken: readSetupToken(), // lets you create the login in the browser, once
  })
}

export default build()
