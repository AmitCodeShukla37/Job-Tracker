// Runs ReferBuddy on your computer.  npm run dev  -> hot-reloading front end (Vite) on :5173
//                                     npm start    -> production build from dist/ on :3000
// (On Vercel, api/index.js is used instead.)
import http from 'node:http'
import path from 'node:path'
import {
  ROOT,
  appUrlFromEnv,
  dataDir,
  databaseConfig,
  envFile,
  loadEnv,
  mailConfigFromEnv,
  parseTrustProxy,
  readCronSecret,
  readPepper,
  readSetupToken,
} from './config.js'
import { openDatabase } from './db.js'
import { LOOPBACK_HOSTS, createApp, privateFileGuard, serveBuiltApp } from './app.js'
import { createLogMailer, createMailer } from './mail.js'

loadEnv()
const dev = process.argv.includes('--dev')
const port = Number(process.env.PORT) || (dev ? 5173 : 3000)
// By default listen on both loopback addresses: browsers may resolve "localhost" to either one.
const hosts = process.env.HOST ? [process.env.HOST] : ['127.0.0.1', '::1']

const database = databaseConfig()
const repo = openDatabase(database)
try {
  await repo.init()
} catch (err) {
  console.error(`\n  Could not open the database (${database.label}): ${err.message}\n`)
  process.exit(1)
}
const hasAdmin = (await repo.countAdmins()) > 0
if (hasAdmin && !readPepper()) {
  console.error(
    '\n  Accounts exist but the password pepper (JOB_TRACKER_PEPPER) is missing from .env.\n' +
      '  Restore your .env from your backup.\n',
  )
  process.exit(1)
}

const extraHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean)
// Email: through SMTP when it is set up in .env. Without it, "npm run dev" prints emails in this terminal
// (so confirming an address and the away-email can be tried out), and "npm start" sends none.
const mailConfig = mailConfigFromEnv()
const mailer = mailConfig ? createMailer(mailConfig) : dev ? createLogMailer() : null
const app = createApp({
  repo,
  getPepper: readPepper,
  secureCookies: process.env.COOKIE_SECURE === 'true',
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  allowedHosts: [...LOOPBACK_HOSTS, ...extraHosts],
  setupToken: readSetupToken(),
  csp: !dev, // Vite's dev client needs inline scripts
  mailer,
  appUrl: appUrlFromEnv(process.env, `http://localhost:${port}`),
  cronSecret: readCronSecret(),
})
// Away-emails are due 15 minutes after someone leaves, whether or not anyone is using the site: check every minute.
if (mailer) {
  setInterval(() => app.locals.checkAwayEmails().catch((err) => console.error('Checking for away-emails failed:', err)), 60_000).unref()
}
const servers = hosts.map(() => http.createServer(app))
const [primary] = servers
// Vite's hot-reload websocket lives on the first server; hand upgrades from the others to it.
for (const s of servers.slice(1)) s.on('upgrade', (req, socket, head) => primary.emit('upgrade', req, socket, head))

if (dev) {
  const privatePaths = [dataDir(), envFile(), path.join(ROOT, 'server'), path.join(ROOT, 'api')]
  app.use(privateFileGuard({ root: ROOT, privatePaths }))
  const { createServer } = await import('vite')
  const vite = await createServer({
    root: ROOT,
    appType: 'spa',
    server: {
      middlewareMode: true,
      hmr: { server: primary },
      allowedHosts: extraHosts,
      // Second layer behind privateFileGuard (Vite's defaults plus the database and server code).
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/*.db', '**/*.db-*', '**/*.sqlite*', 'server/**', 'api/**', 'data/**'] },
    },
  })
  app.use(vite.middlewares)
} else {
  serveBuiltApp(app, path.join(ROOT, 'dist'))
}

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

const bound = []
for (const [i, host] of hosts.entries()) {
  try {
    await listen(servers[i], host)
    bound.push(host)
  } catch (err) {
    if (i === 0) {
      console.error(
        err.code === 'EADDRINUSE'
          ? `\n  Port ${port} is already in use on ${host}. Stop the program using it, or set PORT in .env.\n`
          : `\n  Could not listen on ${host}:${port}: ${err.message}\n`,
      )
      process.exit(1)
    }
    if (err.code === 'EADDRINUSE') {
      console.warn(
        `\n  Warning: another program is using port ${port} on ${host}. Browsers opening http://localhost:${port}` +
          ` may reach that program instead. Stop it, or open http://127.0.0.1:${port}.`,
      )
    }
    // EADDRNOTAVAIL / EAFNOSUPPORT: no IPv6 loopback on this machine; IPv4 is enough.
  }
}

const shown = (h) => (h === '0.0.0.0' || h === '::' ? 'localhost' : h.includes(':') ? `[${h}]` : h)
const url = !process.env.HOST && bound.length === hosts.length ? `http://localhost:${port}` : `http://${shown(bound[0])}:${port}`
console.log(`\n  ReferBuddy ${dev ? '(dev) ' : ''}running at ${url}`)
console.log(`  Database: ${database.label}`)
console.log(`  Email: ${mailConfig ? `sent from ${mailConfig.from}` : mailer ? 'printed in this terminal (no SMTP settings in .env)' : 'off (no SMTP settings in .env)'}`)
if (!hasAdmin) console.log('  No admin yet: run "npm run set-password" to create your admin login.')
console.log('')

function shutdown() {
  for (const s of servers) if (s.listening) s.close()
  repo.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
