import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { sanitizeJob, sanitizeStatus } from '../src/lib/jobs.js'
import { PASSWORD_MAX, hashPassword, needsRehash, passwordProblem, verifyPassword } from './password.js'

export const SESSION_COOKIE = 'jt_session'
export const SESSION_DAYS = 14
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000
const MAX_ITEMS_PER_WRITE = 5000
const MAX_STATUSES = 100
const MAX_CONCURRENT_HASHES = 4

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
}
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest()
const tokenHash = (token) => sha256(token).toString('hex')
const normalizeEmail = (email) => String(email).normalize('NFKC').trim().toLowerCase()
const sameEmail = (a, b) => timingSafeEqual(sha256(normalizeEmail(a)), sha256(normalizeEmail(b)))

function parseCookies(header = '') {
  const cookies = {}
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i < 1) continue
    const name = part.slice(0, i).trim()
    if (!(name in cookies)) cookies[name] = part.slice(i + 1).trim()
  }
  return cookies
}

function sessionCookie(value, maxAgeSeconds, secure) {
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
    secure ? 'Secure' : '',
  ].filter(Boolean).join('; ')
}

/** Host name from a Host header, without the port ("[::1]:5173" -> "[::1]"). */
function hostName(header = '') {
  const host = header.trim().toLowerCase()
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d*$/, '')
}

/** Reject cross-site and non-JSON writes (CSRF defence on top of SameSite=Strict cookies). */
function sameOriginJsonOnly(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next()
  const site = req.get('sec-fetch-site')
  if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site requests are not allowed.')
  const origin = req.get('origin')
  if (origin) {
    let host = null
    try {
      host = new URL(origin).host
    } catch {
      // malformed Origin: treated as cross-site
    }
    if (host !== req.get('host')) throw new HttpError(403, 'Cross-site requests are not allowed.')
  }
  if (!req.is('application/json')) throw new HttpError(415, 'Requests must be JSON.')
  next()
}

/** Validate a { upsert, remove, statuses } change set from the browser. */
function parseChanges(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request.')
  const { upsert = [], remove = [], statuses } = body
  if (!Array.isArray(upsert) || !Array.isArray(remove)) throw new HttpError(400, 'Invalid request.')
  if (upsert.length + remove.length > MAX_ITEMS_PER_WRITE) throw new HttpError(413, 'Too many changes in one request.')

  const jobs = upsert.map(sanitizeJob)
  if (jobs.some((job) => !job)) throw new HttpError(400, 'Each job needs a company, role, job ID or link.')
  if (remove.some((id) => typeof id !== 'string' || !id || id.length > 200)) throw new HttpError(400, 'Invalid job ID.')

  let cleanStatuses
  if (statuses !== undefined) {
    if (!Array.isArray(statuses) || !statuses.length || statuses.length > MAX_STATUSES) {
      throw new HttpError(400, 'Invalid status list.')
    }
    cleanStatuses = statuses.map(sanitizeStatus)
    if (cleanStatuses.some((s) => !s) || new Set(cleanStatuses.map((s) => s.id)).size !== cleanStatuses.length) {
      throw new HttpError(400, 'Invalid status list.')
    }
  }
  return { upsert: jobs, remove, statuses: cleanStatuses }
}

function apiErrorHandler(err, req, res, next) {
  if (res.headersSent) return next(err)
  const status = Number(err.status || err.statusCode) || 500
  if (status >= 500 && !(err instanceof HttpError)) console.error(err)
  let message = 'Something went wrong on the server.'
  if (err instanceof HttpError) message = err.message
  else if (status === 413) message = 'That is too much data for one request.'
  else if (status < 500) message = 'Invalid request.'
  res.status(status).json({ error: message })
}

/**
 * The API (mounted at /api) plus security headers. The caller adds the front end:
 * serveBuiltApp() in production, Vite's dev middleware in development, or nothing on Vercel
 * (Vercel serves dist/ itself and routes /api/* to this app).
 *
 * allowedHosts: host names to answer (blocks DNS rebinding against a server on this computer),
 * or null to skip the check (Vercel only routes requests for the project's own domains).
 */
export function createApp({
  repo,
  getPepper,
  secureCookies = false,
  trustProxy = false,
  csp = true,
  allowedHosts = LOOPBACK_HOSTS,
  hosted = false,
  setupToken = null,
  loginLimit = { windowMs: 15 * 60 * 1000, perIp: 5 },
  now = () => Date.now(),
}) {
  const app = express()
  app.disable('x-powered-by')
  if (trustProxy) app.set('trust proxy', trustProxy)

  if (allowedHosts) {
    const hosts = new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean))
    app.use((req, res, next) => {
      if (hosts.has(hostName(req.headers.host))) return next()
      res.status(403).type('text/plain').send('Unknown host. Add it to ALLOWED_HOSTS in .env to allow it.')
    })
  }

  app.use((req, res, next) => {
    res.set(SECURITY_HEADERS)
    if (csp) res.set('Content-Security-Policy', CSP)
    next()
  })

  const isSecure = (req) => secureCookies || req.secure
  const tokenOf = (req) => parseCookies(req.headers.cookie)[SESSION_COOKIE] || ''
  const signedIn = async (req) => {
    const token = tokenOf(req)
    return token.length >= 32 && token.length <= 128 && repo.sessionValid(tokenHash(token), now())
  }

  const api = express.Router()
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  api.use(sameOriginJsonOnly)
  api.use(express.json({ limit: '4mb' }))

  const webSetup = Boolean(setupToken)

  /** Start a session for the account; false if the password hash changed meanwhile. */
  async function startSession(req, res, account, checkedHash, t) {
    const token = randomBytes(32).toString('base64url')
    if (!(await repo.createSession(tokenHash(token), t, t + SESSION_MS, checkedHash))) return false
    const previous = tokenOf(req)
    if (previous) await repo.deleteSession(tokenHash(previous))
    res.set('Set-Cookie', sessionCookie(token, SESSION_DAYS * 24 * 60 * 60, isSecure(req)))
    return true
  }

  /** Count a sign-in (or setup) attempt for this address; throws 429 when over the limit. */
  async function limitAttempts(req, res, t) {
    const ip = req.ip || 'unknown'
    const gate = await repo.beginLoginAttempt(ip, t, loginLimit.windowMs, loginLimit.perIp)
    if (!gate.allowed) {
      const seconds = Math.ceil(gate.retryAfterMs / 1000)
      const minutes = Math.ceil(seconds / 60)
      res.set('Retry-After', String(seconds))
      throw new HttpError(429, `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
    }
    return ip
  }

  api.get('/session', async (req, res) => {
    const account = await repo.getAccount()
    if (!account) return res.json({ authenticated: false, setupRequired: true, hosted, webSetup })
    if (!(await signedIn(req))) return res.json({ authenticated: false })
    res.json({ authenticated: true, email: account.email, hosted })
  })

  let hashing = 0
  api.post('/login', async (req, res) => {
    const { email, password } = req.body ?? {}
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      throw new HttpError(400, 'Enter your email and password.')
    }
    const account = await repo.getAccount()
    if (!account) {
      return res.status(409).json({ error: 'No login has been created yet.', setupRequired: true, hosted, webSetup })
    }
    const pepper = getPepper()
    if (!pepper) {
      throw new HttpError(500, 'The password pepper (JOB_TRACKER_PEPPER) is not set on the server, so passwords cannot be checked.')
    }
    if (hashing >= MAX_CONCURRENT_HASHES) throw new HttpError(503, 'Busy. Try again in a moment.')

    // Count the attempt before checking the password, so parallel guesses can't exceed the limit.
    const t = now()
    const ip = await limitAttempts(req, res, t)

    hashing++
    let ok = false
    try {
      // The slow hash check always runs, so a wrong email costs the same time as a wrong password.
      const passwordOk = [...password].length <= PASSWORD_MAX && (await verifyPassword(account.passwordHash, password, pepper))
      ok = sameEmail(email.slice(0, 320), account.email) && passwordOk
    } finally {
      hashing--
    }
    if (!ok) throw new HttpError(401, 'Incorrect email or password.')

    let checkedHash = account.passwordHash
    if (needsRehash(checkedHash)) {
      const upgraded = await hashPassword(password, pepper)
      if ((await repo.upgradePasswordHash(checkedHash, upgraded)).rowsAffected === 1) checkedHash = upgraded
    }
    // Fails if the password was changed while this sign-in was being checked.
    if (!(await startSession(req, res, account, checkedHash, t))) throw new HttpError(401, 'Incorrect email or password.')
    await repo.clearLoginAttempts(ip)
    res.json({ authenticated: true, email: account.email, hosted })
  })

  /**
   * One-time setup in the browser: only while no login exists, and only with the secret
   * JOB_TRACKER_SETUP_TOKEN. Afterwards it is permanently off (409).
   */
  api.post('/setup', async (req, res) => {
    if (!webSetup) throw new HttpError(404, 'Setting up in the browser is not enabled. Use "npm run set-password".')
    if (await repo.getAccount()) throw new HttpError(409, 'A login already exists. Sign in instead.')
    const { email, password, token } = req.body ?? {}
    if (typeof email !== 'string' || typeof password !== 'string' || typeof token !== 'string') {
      throw new HttpError(400, 'Fill in every field.')
    }
    const pepper = getPepper()
    if (!pepper) throw new HttpError(500, 'The password pepper (JOB_TRACKER_PEPPER) is not set on the server.')
    if (hashing >= MAX_CONCURRENT_HASHES) throw new HttpError(503, 'Busy. Try again in a moment.')

    const t = now()
    const ip = await limitAttempts(req, res, t)
    if (!timingSafeEqual(sha256(token.trim()), sha256(setupToken))) throw new HttpError(403, 'That setup token is not right.')
    const cleanEmail = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 320) throw new HttpError(400, 'That does not look like an email address.')
    const problem = passwordProblem(password, cleanEmail)
    if (problem) throw new HttpError(400, problem)

    hashing++
    let passwordHash
    try {
      passwordHash = await hashPassword(password, pepper)
    } finally {
      hashing--
    }
    if (!(await repo.createAccountIfMissing(cleanEmail, passwordHash))) throw new HttpError(409, 'A login already exists. Sign in instead.')
    await repo.clearLoginAttempts(ip)
    const started = await startSession(req, res, null, passwordHash, t)
    res.json(started ? { authenticated: true, email: cleanEmail, hosted } : { authenticated: false })
  })

  api.post('/logout', async (req, res) => {
    const token = tokenOf(req)
    if (token) await repo.deleteSession(tokenHash(token))
    res.set('Set-Cookie', sessionCookie('', 0, isSecure(req)))
    res.status(204).end()
  })

  // Everything below requires a session.
  api.use(async (req, res, next) => {
    if (!(await signedIn(req))) throw new HttpError(401, 'Your session has ended. Sign in again.')
    next()
  })

  api.get('/data', async (req, res) => {
    res.json(await repo.readState())
  })

  api.post('/write', async (req, res) => {
    await repo.applyChanges(parseChanges(req.body))
    res.json(await repo.readState())
  })

  api.use(() => {
    throw new HttpError(404, 'Not found.')
  })
  api.use(apiErrorHandler)

  app.use('/api', api)
  return app
}

/** An app that answers every API request with one error (e.g. the database is not configured). */
export function createMisconfiguredApp(message) {
  const app = express()
  app.disable('x-powered-by')
  app.use((req, res) => res.status(503).json({ error: message }))
  return app
}

/**
 * Development only: Vite serves any file under the project folder, so refuse anything that
 * resolves into a private location (the database folder, .env, server code) or is a SQLite file,
 * however the path is spelled (case, percent-encoding, /@fs/ absolute paths, Windows' trailing
 * dots and spaces, NTFS stream names).
 */
export function privateFileGuard({ root, privatePaths }) {
  const fold = (p) => path.resolve(p).toLowerCase()
  const blocked = privatePaths.map(fold)
  return (req, res, next) => {
    let pathname
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    } catch {
      return res.status(400).end()
    }
    if (/^\/@(id|vite)\//.test(pathname) || pathname === '/@react-refresh') return next() // Vite virtual modules, not files
    let fsPath = path.join(root, pathname)
    if (pathname.startsWith('/@fs/')) {
      fsPath = pathname.slice('/@fs'.length)
      if (/^\/[a-z]:/i.test(fsPath)) fsPath = fsPath.slice(1) // "/C:/Users/..." on Windows
    }
    const segments = fsPath.split(/[\\/]+/).filter((s, i) => !(i === 0 && /^[a-z]:$/i.test(s)))
    // Windows ignores trailing dots/spaces in names and treats "name:stream" as the same file.
    const tricky = segments.some((s) => s !== '.' && s !== '..' && (/[. ]$/.test(s) || s.includes(':')))
    const onDisk = fold(fsPath)
    const isPrivate =
      tricky ||
      blocked.some((p) => onDisk === p || onDisk.startsWith(p + path.sep)) ||
      /\.(db|sqlite3?)(-wal|-shm|-journal)?$/.test(onDisk)
    if (isPrivate) return res.status(404).type('text/plain').send('Not found')
    next()
  }
}

/** Serve the production build from dist/ (hashed assets cached for a year, index.html never). */
export function serveBuiltApp(app, distDir) {
  const index = path.join(distDir, 'index.html')
  if (!existsSync(index)) throw new Error('No production build found. Run "npm run build" first, or use "npm run dev".')
  app.set('env', 'production')
  app.use(
    express.static(distDir, {
      index: false,
      setHeaders(res, file) {
        if (/[\\/]assets[\\/]/.test(file)) res.set('Cache-Control', 'public, max-age=31536000, immutable')
      },
    }),
  )
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api')) return next()
    res.set('Cache-Control', 'no-cache')
    res.sendFile(index)
  })
  // Never show stack traces or file paths in error pages.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err)
    res.status(err.status >= 400 && err.status < 500 ? err.status : 500).type('text/plain').send('Something went wrong.')
  })
}
