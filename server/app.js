import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { STATUS_LABEL_MAX, editJob, oversizedJobProblem, sanitizeJob, sanitizeStatus } from '../src/lib/jobs.js'
import {
  AVATAR_MAX,
  AVATAR_TYPES,
  USERNAME_CHANGES_PER_YEAR,
  detailProblem,
  nameProblem,
  normalizeDetail,
  normalizeName,
  normalizeUsername,
  usernameProblem,
} from '../src/lib/username.js'
import { SEEN_EVERY_MS, presenceAt } from '../src/lib/presence.js'
import {
  ATTACHMENT_PART,
  EDIT_WINDOW_MINUTES,
  EDIT_WINDOW_MS,
  MESSAGE_MAX,
  attachmentProblem,
  cleanFileName,
  cleanMessage,
  formatBytes,
  messageProblem,
  nameForType,
  sniffFileType,
} from '../src/lib/chat.js'
import { createUsernameIndex } from './bloom.js'
import { pepperFingerprint } from './config.js'
import { apiKeyHash, apiKeyHashKey, createMessageBox } from './crypto.js'
import {
  API_BATCH_MAX,
  API_KEYS_MAX,
  API_KEY_DAYS,
  API_KEY_FORMAT,
  API_KEY_NAME_MAX,
  API_KEY_PREFIX,
  ON_DUPLICATE,
  apiJob,
  findDuplicate,
  hasIdentity,
  newJobFrom,
  readJobFields,
  resolveStatus,
  similarJobs,
  unknownStatusProblem,
} from './jobs-api.js'
import { awayEmail, verifyEmail } from './mail.js'
import { PASSWORD_MAX, hashPassword, needsRehash, passwordProblem, temporaryPassword, verifyPassword } from './password.js'
import { pickSuggestions } from './suggest.js'

export const SESSION_COOKIE = 'jt_session'
export const SESSION_DAYS = 14
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000
const MAX_ITEMS_PER_WRITE = 5000
const MAX_STATUSES = 100
const MAX_CONCURRENT_HASHES = 4
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
/** Someone who hasn't been active for this long, with new unread messages, gets an email (once per time away). */
export const AWAY_MS = 15 * MINUTE
/** How often the away-emails are looked for, at most (whichever server instance gets there first). */
const AWAY_CHECK_EVERY_MS = MINUTE
const VERIFY_LINK_HOURS = 24
/** The bell shows an accepted follow request for this long. */
const ACCEPTED_SHOWN_DAYS = 14
/** How many suggestions one request returns: a few to show, the rest to fill in as people are followed or dismissed. */
const SUGGESTIONS_PER_REQUEST = 8
const iso = (ms) => new Date(ms).toISOString()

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
  "img-src 'self' data: blob:", // blob: chat images, put together in the browser from their pieces
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

class HttpError extends Error {
  /** extra: more fields for the JSON reply, e.g. { field: 'username', suggestions: [...] } */
  constructor(status, message, extra = null) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest()
const tokenHash = (token) => sha256(token).toString('hex')
/** Emails are compared and stored in one form: Unicode-normalised, trimmed, lower case. */
export const normalizeEmail = (email) => String(email ?? '').normalize('NFKC').trim().toLowerCase()
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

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
  return [`${SESSION_COOKIE}=${value}`, 'Path=/api', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`, secure ? 'Secure' : '']
    .filter(Boolean)
    .join('; ')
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
  // Anything with content must be JSON (HTML forms can't send that cross-site). A bare request with
  // no content at all, e.g. DELETE /api/admin/users/5, is fine. The one exception, the pieces of a chat
  // attachment, are raw bytes: a type that likewise can't be sent cross-site without the server's consent.
  const hasContent = Number(req.get('content-length') || 0) > 0 || req.get('transfer-encoding') || req.get('content-type')
  const rawPiece = req.method === 'PUT' && RAW_UPLOAD_PATH.test(req.path) && req.is('application/octet-stream')
  if (hasContent && !req.is('application/json') && !rawPiece) throw new HttpError(415, 'Requests must be JSON.')
  next()
}
const RAW_UPLOAD_PATH = new RegExp('^/chats/[0-9]+/attachments/[0-9]+/parts/[0-9]+$')

/** Validate a { upsert, remove, statuses } change set from the browser. */
function parseChanges(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request.')
  const { upsert = [], remove = [], statuses } = body
  if (!Array.isArray(upsert) || !Array.isArray(remove)) throw new HttpError(400, 'Invalid request.')
  if (upsert.length + remove.length > MAX_ITEMS_PER_WRITE) throw new HttpError(413, 'Too many changes in one request.')

  // Lengths first: nothing oversized ever reaches the link parsing or the database.
  for (const raw of upsert) {
    const problem = oversizedJobProblem(raw)
    if (problem) throw new HttpError(400, problem)
  }
  const jobs = upsert.map(sanitizeJob)
  if (jobs.some((job) => !job)) throw new HttpError(400, 'Each job needs a company, role, job ID or link.')
  if (remove.some((id) => typeof id !== 'string' || !id || id.length > 200)) throw new HttpError(400, 'Invalid job ID.')

  let cleanStatuses
  if (statuses !== undefined) {
    if (!Array.isArray(statuses) || !statuses.length || statuses.length > MAX_STATUSES) throw new HttpError(400, 'Invalid status list.')
    cleanStatuses = statuses.map(sanitizeStatus)
    const oversized = (s) => s.label.length > STATUS_LABEL_MAX || s.id.length > 200 || s.color.length > 40
    if (cleanStatuses.some((s) => !s || oversized(s)) || new Set(cleanStatuses.map((s) => s.id)).size !== cleanStatuses.length) {
      throw new HttpError(400, 'Invalid status list.')
    }
  }
  return { upsert: jobs, remove, statuses: cleanStatuses }
}

function readEmail(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Enter an email address.')
  const email = normalizeEmail(value)
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, 'That does not look like an email address.')
  return email
}

function readUserId(value) {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Invalid user.')
  return id
}

function readUsername(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Choose a username.', { field: 'username' })
  const username = normalizeUsername(value)
  const problem = usernameProblem(username)
  if (problem) throw new HttpError(400, problem, { field: 'username' })
  return username
}

function readName(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Enter your name.', { field: 'name' })
  const name = normalizeName(value)
  const problem = nameProblem(name)
  if (problem) throw new HttpError(400, problem, { field: 'name' })
  return name
}

/** A profile detail (company, jobTitle or college): undefined when not given (it stays as it is), '' to remove it. */
function readDetail(value, field) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new HttpError(400, 'Invalid request.', { field })
  const detail = normalizeDetail(value)
  const problem = detailProblem(detail)
  if (problem) throw new HttpError(400, problem, { field })
  return detail
}

/** { type, data: base64 } -> the photo; refused unless its bytes really are a JPG, PNG or WebP of at most 512 KB. */
function readAvatar(body) {
  const type = body?.type
  if (!AVATAR_TYPES.includes(type)) throw new HttpError(400, 'Choose a JPG, PNG or WebP image.')
  const data = typeof body?.data === 'string' ? body.data : ''
  // Strict base64: Node's decoder would silently skip anything else.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) throw new HttpError(400, "That image couldn't be read.")
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > AVATAR_MAX) throw new HttpError(413, `Photos can be at most ${formatBytes(AVATAR_MAX)}.`)
  if (sniffFileType(bytes.subarray(0, 1024)) !== type) throw new HttpError(400, "That file isn't a real JPG, PNG or WebP image.")
  return { type, bytes }
}

/** What everyone signed in sees of a person besides their name and username. */
const personDetails = (u) => ({ avatarVersion: u.avatarVersion, company: u.company, jobTitle: u.jobTitle, college: u.college })

function apiErrorHandler(err, req, res, next) {
  if (res.headersSent) return next(err)
  const status = Number(err.status || err.statusCode) || 500
  if (status >= 500 && !(err instanceof HttpError)) console.error(err)
  let message = 'Something went wrong on the server.'
  if (err instanceof HttpError) message = err.message
  else if (status === 413) message = 'That is too much data for one request.'
  else if (status < 500) message = 'Invalid request.'
  res.status(status).json({ error: message, ...(err instanceof HttpError && err.extra ? err.extra : {}) })
}

/**
 * The API (mounted at /api) plus security headers. The caller adds the front end:
 * serveBuiltApp() in production, Vite's dev middleware in development, or nothing on Vercel
 * (Vercel serves dist/ itself and routes /api/* to this app).
 *
 * allowedHosts: host names to answer (blocks DNS rebinding against a server on this computer),
 * or null to skip the check (Vercel only routes requests for the project's own domains).
 * setupToken: lets the first admin be created in the browser with a private link (#setup=...).
 * mailer: { send({ to, subject, text, html }) } (mail.js), or null when email isn't set up; appUrl: the site's
 * address, for links in emails. cronSecret: lets a scheduler call GET /api/cron/notifications.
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
  mailer = null,
  appUrl = null,
  cronSecret = null,
  limits = {},
  attachmentQuota = 100 * 1024 * 1024, // bytes of files one person may have sent in total
  now = () => Date.now(),
}) {
  const canEmail = Boolean(mailer && appUrl)
  const limit = {
    login: { windowMs: 15 * MINUTE, max: 5 }, // failed sign-ins per address
    signup: { windowMs: 60 * MINUTE, max: 5 }, // new accounts per address
    request: { windowMs: 60 * MINUTE, max: 30 }, // follow requests per user
    people: { windowMs: 10 * MINUTE, max: 300 }, // searches and profile views per user (and strangers' conversations)
    avatar: { windowMs: 10 * MINUTE, max: 600 }, // profile photos fetched per user (browsers keep each one for a year)
    chat: { windowMs: MINUTE, max: 30 }, // messages sent per user
    chatEdit: { windowMs: MINUTE, max: 60 }, // message edits and deletions per user
    attach: { windowMs: 60 * MINUTE, max: 40 }, // files attached per user
    password: { windowMs: 15 * MINUTE, max: 5 }, // wrong current passwords per user
    usernameCheck: { windowMs: 10 * MINUTE, max: 200 }, // username availability checks per address
    verifyEmail: { windowMs: 60 * MINUTE, max: 5 }, // confirmation emails asked for per user
    verifyLink: { windowMs: 10 * MINUTE, max: 30 }, // confirmation links tried per address
    api: { windowMs: MINUTE, max: 60 }, // requests per API key
    apiKey: { windowMs: 60 * MINUTE, max: 20 }, // API keys created per user
    ...limits,
  }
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
  const currentUser = async (req) => {
    const token = tokenOf(req)
    if (token.length < 32 || token.length > 128) return null
    const t = now()
    const user = await repo.sessionUser(tokenHash(token), t)
    if (user) await noteSeen(user, t)
    if (user && canEmail) inBackground(checkAwayIfDue) // any visit may send the away-emails that are due
    return user
  }
  /**
   * Online status: remember that this person is active. Written at most once per SEEN_EVERY_MS (the session
   * read just said when it last was), so the frequent requests of an open tab cost no extra writes.
   */
  async function noteSeen(user, t) {
    if (t - Date.parse(user.lastSeenAt) < SEEN_EVERY_MS) return // never seen: NaN, so it is recorded
    try {
      await repo.noteSeen(user.id, new Date(t).toISOString(), new Date(t - SEEN_EVERY_MS).toISOString())
    } catch (err) {
      console.error('Could not record when someone was last active:', err) // never fail the request for it
    }
  }
  /** other's online status for me: only between connected people who haven't blocked each other, and who both share theirs. */
  const presenceFor = (me, other, connectedUnblocked) =>
    connectedUnblocked && me.showPresence && other.showPresence ? presenceAt(other.lastSeenAt, now()) : null
  const signupsOpen = async () => (await repo.getSetting('signupsOpen', 'true')) === 'true'
  const publicUser = (u) => ({
    id: u.id, email: u.email, name: u.name, username: u.username, role: u.role, mustChangePassword: u.mustChangePassword, createdAt: u.createdAt,
    ...personDetails(u), showPresence: u.showPresence,
    notifyBell: u.notifyBell, notifyEmail: u.notifyEmail, emailVerified: u.emailVerified, suggestMe: u.suggestMe,
  })
  const usernames = createUsernameIndex(repo)
  /** 409 for a taken username, with free suggestions. */
  const usernameTaken = async (username) =>
    new HttpError(409, `@${username} is taken. Try another username.`, { field: 'username', suggestions: await usernames.suggest(username) })
  const signedInBody = async (u) => ({ authenticated: true, user: publicUser(u), hosted, signupsOpen: await signupsOpen(), canEmail })

  // ---------- work that goes on after the reply (sending email) ----------
  const background = new Set()
  /**
   * Run task() without holding up the reply. On Vercel the function is kept alive until it finishes (the
   * request context's waitUntil, which is what @vercel/functions' waitUntil calls); elsewhere the process
   * simply keeps running. A failure is logged, never thrown.
   */
  function inBackground(task) {
    const work = Promise.resolve()
      .then(task)
      .catch((err) => console.error('Background work failed:', err))
      .finally(() => background.delete(work))
    background.add(work)
    globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(work)
    return work
  }
  /** Resolves once nothing is running in the background (tests wait for it). */
  app.locals.idle = async () => {
    while (background.size) await Promise.allSettled([...background])
  }

  // ---------- notification emails for people who are away ----------
  const mailWarnings = new Set()
  const mailFailed = (what, err) => {
    const message = `Could not send ${what}: ${err?.message || err}`
    if (!mailWarnings.has(message)) console.error(message) // the same failure once, not every minute
    mailWarnings.add(message)
  }
  /**
   * Email everyone who is due one (only `userId`, when given): someone who hasn't been active for 15 minutes,
   * has unread messages that came after that, and hasn't been emailed since they were last active. Each
   * email is claimed in the database before it is sent, so two servers never send the same one; if sending
   * fails, the claim is undone and a later run tries again. Returns how many were sent.
   */
  async function sendAwayEmails(userId = null) {
    if (!canEmail) return 0
    const t = now()
    let sent = 0
    for (const person of await repo.awayEmailCandidates({ awayBefore: iso(t - AWAY_MS), userId })) {
      const at = iso(t)
      if (!(await repo.claimAwayEmail(person.id, at, person.lastSeenAt, person.awayEmailedAt))) continue
      try {
        const senders = await repo.unreadSendersSince(person.id, person.lastSeenAt)
        if (!senders.length) throw new Error('nothing unread any more') // read meanwhile: undo the claim
        await mailer.send({ to: person.email, ...awayEmail({ name: person.name, senders, appUrl }) })
        sent++
      } catch (err) {
        await repo.releaseAwayEmail(person.id, at, person.awayEmailedAt).catch(() => {})
        if (err?.message !== 'nothing unread any more') mailFailed('a notification email', err)
      }
    }
    return sent
  }
  let lastAwayCheck = 0
  /** sendAwayEmails() at most once a minute across all server instances (a lease in the database). */
  async function checkAwayIfDue() {
    const t = now()
    if (t - lastAwayCheck < AWAY_CHECK_EVERY_MS) return 0
    lastAwayCheck = t
    if (!(await repo.claimLease('awayEmails', iso(t), iso(t - AWAY_CHECK_EVERY_MS)))) return 0
    return sendAwayEmails()
  }
  // For the server on your computer (a timer) and for tests.
  app.locals.checkAwayEmails = checkAwayIfDue
  app.locals.sendAwayEmails = sendAwayEmails

  /** Email `user` a link that confirms their address (their older links stop working). */
  async function sendVerification(user) {
    const token = randomBytes(32).toString('base64url')
    const t = now()
    await repo.createEmailToken(tokenHash(token), user.id, user.email, iso(t), iso(t + VERIFY_LINK_HOURS * 60 * MINUTE))
    const link = `${appUrl}/#verify=${token}` // after "#": never sent to the server's logs
    await mailer.send({ to: user.email, ...verifyEmail({ name: user.name, link, hours: VERIFY_LINK_HOURS }) })
  }

  // ---------- the pepper ----------
  let verifiedFingerprint = null
  /** The pepper, refusing one that differs from the pepper this database's passwords were made with. */
  async function pepperForUse(cannot = 'passwords cannot be checked') {
    const pepper = getPepper()
    if (!pepper) throw new HttpError(500, `The password pepper (JOB_TRACKER_PEPPER) is not set on the server, so ${cannot}.`)
    const fingerprint = pepperFingerprint(pepper)
    if (fingerprint !== verifiedFingerprint) {
      const stored = await repo.getSetting('pepperFingerprint')
      if (stored && stored !== fingerprint) {
        throw new HttpError(500, 'The password pepper on the server is not the one the passwords were made with. Restore the original JOB_TRACKER_PEPPER.')
      }
      if (stored) verifiedFingerprint = fingerprint
    }
    return pepper
  }
  /**
   * Remember the pepper's fingerprint once it is proven right: an admin's password checked with it, or the
   * first admin created with it. (A sign-up proves nothing: it would hash with a wrong pepper just as well.)
   */
  async function confirmPepper(pepper) {
    const fingerprint = pepperFingerprint(pepper)
    if (verifiedFingerprint === fingerprint) return
    if (!(await repo.getSetting('pepperFingerprint'))) await repo.setSetting('pepperFingerprint', fingerprint)
    verifiedFingerprint = fingerprint
  }

  // ---------- encryption at rest (server/crypto.js): message texts and file pieces ----------
  let box = null
  let boxPepper = null
  /** The keys for this pepper (one box per pepper, so the database's view of the upgrade is kept with it). */
  const boxFor = (pepper) => {
    if (!boxPepper?.equals(pepper)) [box, boxPepper] = [createMessageBox(pepper), pepper]
    return box
  }
  const upgradeFailed = (err) => {
    console.error('Encrypting the messages stored before encryption failed; it is tried again at the next start.', err)
    return null
  }
  /**
   * The upgrade of a database from before encryption (db.js): its first step, `prepared` (quick: the signed
   * upgrade record), then `encrypted`, the old messages and files encrypted in the background. Only with a
   * pepper proven right (its fingerprint is in the database): a wrong one would lock those messages away for
   * good once the right one is back. Without one (`upgradeBox` null) only a database with nothing from before
   * encryption is settled.
   */
  function upgradeStoredData(upgradeBox) {
    const prepared = repo.prepareUpgrade(upgradeBox)
    const encrypted = prepared.then((state) => (upgradeBox && state.legacy ? repo.encryptStoredData(upgradeBox) : null))
    return { prepared, encrypted }
  }
  const startup = (async () => {
    const pepper = getPepper()
    const proven = Boolean(pepper) && (await repo.getSetting('pepperFingerprint')) === pepperFingerprint(pepper)
    return upgradeStoredData(proven ? boxFor(pepper) : null)
  })()
  const startupPrepared = startup.then((upgrade) => upgrade.prepared).catch(() => null)
  // In the background as the app starts (or later, see messageBox); app.locals lets tests wait for the latest run.
  app.locals.encryptStoredData = startup.then((upgrade) => upgrade.encrypted).catch(upgradeFailed)
  let lateUpgrade = null // started by a request, once the pepper was proven after the start

  /**
   * What encrypts and decrypts stored messages and files. Its key comes from the pepper, so without the
   * pepper, or with one this database wasn't made with, it fails the same clear way passwords do. Nothing is
   * read or written before the upgrade's first step has settled, so nothing is encrypted before the upgrade
   * record exists (db.js prepareUpgrade relies on that).
   */
  async function messageBox() {
    const pepper = await pepperForUse('messages cannot be read or sent')
    const current = boxFor(pepper)
    await startupPrepared
    if ((await repo.upgradeState(current)).waiting) {
      // Messages from before encryption, but the pepper wasn't proven right when the app started.
      if (verifiedFingerprint !== pepperFingerprint(pepper)) {
        throw new HttpError(503, "Messages are being upgraded. The site's admin needs to sign in once; then try again.")
      }
      if (!lateUpgrade) {
        lateUpgrade = upgradeStoredData(current)
        app.locals.encryptStoredData = lateUpgrade.encrypted.catch(upgradeFailed)
        lateUpgrade.prepared.catch(() => {
          lateUpgrade = null // tried again by the next request
        })
      }
      await lateUpgrade.prepared
    }
    return current
  }

  // Argon2id needs 64 MiB per hash: cap how many run at once. The slot is taken before any await.
  let hashing = 0
  async function withHashSlot(fn) {
    if (hashing >= MAX_CONCURRENT_HASHES) throw new HttpError(503, 'Busy. Try again in a moment.')
    hashing++
    try {
      return await fn()
    } finally {
      hashing--
    }
  }

  // An unknown email still costs one full hash check, so timing does not reveal which emails exist.
  let dummyHash = null
  const dummyHashFor = (pepper) => (dummyHash ??= hashPassword(randomBytes(16).toString('hex'), pepper))

  /** Count an attempt for `key`; throws 429 when over the limit. Returns the gate ({ allowed, id }). */
  async function countAttempt(res, key, { windowMs, max }, t) {
    const gate = await repo.beginAttempt(key, t, windowMs, max)
    if (gate.allowed) return gate
    const seconds = Math.ceil(gate.retryAfterMs / 1000)
    const minutes = Math.ceil(seconds / 60)
    res.set('Retry-After', String(seconds))
    throw new HttpError(429, `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
  }

  /** Start a session for the user; false if their password hash changed meanwhile. */
  async function startSession(req, res, user, checkedHash, t) {
    const token = randomBytes(32).toString('base64url')
    if (!(await repo.createSession(tokenHash(token), user.id, t, t + SESSION_MS, checkedHash))) return false
    const previous = tokenOf(req)
    if (previous) await repo.deleteSession(tokenHash(previous))
    await repo.touchLogin(user.id, new Date(t).toISOString())
    res.set('Set-Cookie', sessionCookie(token, SESSION_DAYS * 24 * 60 * 60, isSecure(req)))
    return true
  }

  function readNewPassword(password, email) {
    if (typeof password !== 'string') throw new HttpError(400, 'Choose a password.')
    const problem = passwordProblem(password, email)
    if (problem) throw new HttpError(400, problem)
    return password
  }

  const api = express.Router()
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  api.use(sameOriginJsonOnly)
  api.use(express.json({ limit: '4mb' }))

  // ---------- signed out ----------
  api.get('/session', async (req, res) => {
    const user = await currentUser(req)
    if (user) return res.json(await signedInBody(user))
    res.json({ authenticated: false, setupRequired: (await repo.countAdmins()) === 0, webSetup: Boolean(setupToken), hosted, signupsOpen: await signupsOpen() })
  })

  /** Is this username free? The Bloom filter answers most checks without touching the database. */
  api.get('/username', async (req, res) => {
    await countAttempt(res, `username:${req.ip || 'unknown'}`, limit.usernameCheck, now())
    const username = normalizeUsername(typeof req.query.name === 'string' ? req.query.name : '')
    const problem = usernameProblem(username)
    if (problem) return res.json({ username, available: false, problem })
    const me = await currentUser(req)
    if (me && me.username === username) return res.json({ username, available: true })
    if (await usernames.isTaken(username)) return res.json({ username, available: false, suggestions: await usernames.suggest(username) })
    res.json({ username, available: true })
  })

  api.post('/login', async (req, res) => {
    const { email, password } = req.body ?? {}
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      throw new HttpError(400, 'Enter your email and password.')
    }
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      const t = now()
      // Counted before the password check, so parallel guesses can't exceed the limit.
      const key = `login:${req.ip || 'unknown'}`
      const gate = await countAttempt(res, key, limit.login, t)
      const user = await repo.getUserByEmail(normalizeEmail(email).slice(0, 254))
      const passwordOk = [...password].length <= PASSWORD_MAX && (await verifyPassword(user ? user.passwordHash : await dummyHashFor(pepper), password, pepper))
      if (!user || !passwordOk) throw new HttpError(401, 'Incorrect email or password.')
      // Only an admin's password vouches for the pepper: admin passwords come from set-password (which
      // records the fingerprint itself) or the setup link, never from a sign-up under a wrong pepper.
      if (user.role === 'admin') await confirmPepper(pepper)

      let checkedHash = user.passwordHash
      if (needsRehash(checkedHash)) {
        const upgraded = await hashPassword(password, pepper)
        if ((await repo.upgradePasswordHash(user.id, checkedHash, upgraded)).rowsAffected === 1) checkedHash = upgraded
      }
      // Fails if the password was changed while this sign-in was being checked.
      if (!(await startSession(req, res, user, checkedHash, t))) throw new HttpError(401, 'Incorrect email or password.')
      // Forget only this attempt: failed guesses at other accounts from this address keep counting.
      if (gate.id != null) await repo.forgetAttempt(gate.id)
      res.json(await signedInBody(user))
    })
  })

  /** Why creating this account failed: email or username taken (the database's UNIQUE index decided). */
  async function accountConflict(email, username) {
    if (await repo.getUserByEmail(email)) return new HttpError(409, 'An account with this email already exists. Sign in instead.', { field: 'email' })
    return usernameTaken(username)
  }

  api.post('/signup', async (req, res) => {
    if (!(await signupsOpen())) throw new HttpError(403, 'Sign-ups are closed. Ask the site owner for an account.')
    const name = readName(req.body?.name)
    const username = readUsername(req.body?.username)
    const email = readEmail(req.body?.email)
    const password = readNewPassword(req.body?.password, email)
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      const t = now()
      await countAttempt(res, `signup:${req.ip || 'unknown'}`, limit.signup, t)
      if (await usernames.isTaken(username)) throw await usernameTaken(username)
      const passwordHash = await hashPassword(password, pepper)
      const user = await repo.createUser({ email, name, username, passwordHash })
      if (!user) throw await accountConflict(email, username)
      await repo.recordFirstFingerprint(pepperFingerprint(pepper))
      if (!(await startSession(req, res, user, passwordHash, t))) return res.json({ authenticated: false })
      // Nothing is emailed to an address until its owner confirms it: send the link now.
      if (canEmail) inBackground(() => sendVerification(user).catch((err) => mailFailed('a confirmation email', err)))
      res.json(await signedInBody(user))
    })
  })

  /** First admin, from the private setup link: only with the setup token, only while no admin exists. */
  api.post('/setup', async (req, res) => {
    if (!setupToken) throw new HttpError(404, 'Setting up in the browser is not enabled. Use "npm run set-password".')
    if ((await repo.countAdmins()) > 0) throw new HttpError(409, 'This site is already set up. Sign in instead.')
    const token = req.body?.token
    if (typeof token !== 'string') throw new HttpError(400, 'Invalid request.')
    const name = readName(req.body?.name)
    const username = readUsername(req.body?.username)
    const email = readEmail(req.body?.email)
    const password = readNewPassword(req.body?.password, email)
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      const t = now()
      const key = `setup:${req.ip || 'unknown'}`
      await countAttempt(res, key, limit.login, t)
      if (!sha256(token.trim()).equals(sha256(setupToken))) throw new HttpError(403, 'This setup link is not valid.')
      if (await usernames.isTaken(username)) throw await usernameTaken(username)
      const passwordHash = await hashPassword(password, pepper)
      const user = await repo.createFirstAdmin({ email, name, username, passwordHash })
      if (!user) {
        if ((await repo.countAdmins()) > 0) throw new HttpError(409, 'This site is already set up. Sign in instead.')
        throw await accountConflict(email, username)
      }
      await confirmPepper(pepper)
      await repo.clearAttempts(key)
      if (!(await startSession(req, res, user, passwordHash, t))) return res.json({ authenticated: false })
      res.json(await signedInBody(user))
    })
  })

  api.post('/logout', async (req, res) => {
    const token = tokenOf(req)
    if (token) await repo.deleteSession(tokenHash(token))
    res.set('Set-Cookie', sessionCookie('', 0, isSecure(req)))
    res.status(204).end()
  })

  /** A link from a confirmation email (#verify=<token>): signed in or not, the token alone proves the address. */
  api.post('/verify-email', async (req, res) => {
    const token = req.body?.token
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw new HttpError(400, 'This confirmation link is not valid.')
    await countAttempt(res, `verify-link:${req.ip || 'unknown'}`, limit.verifyLink, now())
    const email = await repo.useEmailToken(tokenHash(token.trim()), iso(now()))
    if (!email) {
      throw new HttpError(400, 'This confirmation link has expired or was already used. Ask for a new one in Account → Notifications.')
    }
    res.json({ ok: true, email })
  })

  /**
   * For a scheduler (Vercel Cron, or a free one like cron-job.org) every few minutes, so away-emails go out
   * even while nobody is using the site: needs "Authorization: Bearer <CRON_SECRET>".
   */
  api.get('/cron/notifications', async (req, res) => {
    if (!cronSecret) throw new HttpError(404, 'Not found.')
    const given = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1] ?? ''
    if (!sha256(given).equals(sha256(cronSecret))) throw new HttpError(401, 'Not allowed.')
    res.json({ emailed: await sendAwayEmails() })
  })

  // ---------- the API for your own scripts: /api/v1 with "Authorization: Bearer <API key>" ----------
  // Only your own jobs and statuses: list, check, add and update, never delete. A key is never a session and a
  // session cookie is never accepted here, so a key can't reach messages, people or account settings.
  let apiKeyKey = null
  let apiKeyPepper = null
  /** The fingerprint the database keeps for an API key (crypto.js apiKeyHash, keyed from the pepper). */
  async function fingerprintApiKey(apiKey) {
    const pepper = await pepperForUse('API keys cannot be checked')
    if (!apiKeyPepper?.equals(pepper)) [apiKeyKey, apiKeyPepper] = [apiKeyHashKey(pepper), pepper]
    return apiKeyHash(apiKeyKey, apiKey)
  }

  const v1 = express.Router()
  v1.use(async (req, res, next) => {
    const given = /^Bearer\s+(\S+)\s*$/i.exec(req.get('authorization') || '')?.[1] ?? ''
    if (!given) {
      throw new HttpError(401, 'Send your API key in the Authorization header: "Authorization: Bearer rb_...". Create one in Account → API keys.')
    }
    const t = now()
    const found = API_KEY_FORMAT.test(given) ? await repo.apiKeyUser(await fingerprintApiKey(given), iso(t)) : null
    if (!found) throw new HttpError(401, "This API key isn't valid: it may have expired or been deleted. Create a new one in Account → API keys.")
    if (found.user.mustChangePassword) {
      throw new HttpError(403, 'Sign in to ReferBuddy and choose a new password first. Your API keys work again after that.')
    }
    await countAttempt(res, `api:${found.key.id}`, limit.api, t)
    if (req.method !== 'GET' && req.method !== 'HEAD' && found.key.access !== 'write') {
      throw new HttpError(403, 'This API key is read-only. Create a "Read and write" key to add or update jobs.')
    }
    if (!(t - Date.parse(found.key.lastUsedAt) < MINUTE)) {
      // When it was last used, for Account → API keys: at most about once a minute, and never failing the request.
      await repo.touchApiKey(found.key.id, iso(t), iso(t - MINUTE)).catch((err) => console.error('Could not record when an API key was used:', err))
    }
    req.user = found.user
    next()
  })

  const myJobs = async (userId) => {
    const state = await repo.readState(userId)
    return { ...state, statusById: new Map(state.statuses.map((s) => [s.id, s])) }
  }
  const noJob = () => new HttpError(404, 'You have no job with this id.')

  v1.get('/statuses', async (req, res) => {
    res.json({ statuses: (await repo.readState(req.user.id)).statuses })
  })

  /** Your jobs, newest first; ?status=<label or id> for those in one status. */
  v1.get('/jobs', async (req, res) => {
    const { statuses, jobs, statusById } = await myJobs(req.user.id)
    let list = jobs
    const wanted = typeof req.query.status === 'string' ? req.query.status : ''
    if (wanted.trim()) {
      const status = resolveStatus(statuses, wanted)
      if (!status) throw new HttpError(400, unknownStatusProblem(wanted, statuses))
      list = list.filter((j) => j.status === status.id)
    }
    list = [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    res.json({ jobs: list.map((j) => apiJob(j, statusById)) })
  })

  /**
   * "Already applied?": ?link=, ?jobId=, or ?company=&role=. tracked: whether adding it would be skipped as a
   * duplicate; matches: every job that looks like it, strongest first.
   */
  v1.get('/jobs/check', async (req, res) => {
    const param = (k) => (typeof req.query[k] === 'string' ? req.query[k].trim().slice(0, 2048) : '')
    const query = { jobLink: param('link') || param('jobLink'), jobId: param('jobId'), company: param('company'), role: param('role') }
    if (!query.jobLink && !query.jobId && !(query.company && query.role)) {
      throw new HttpError(400, 'Give a link, a jobId, or a company and role, e.g. /api/v1/jobs/check?link=https://...')
    }
    const { jobs, statusById } = await myJobs(req.user.id)
    res.json({
      tracked: Boolean(findDuplicate(jobs, query)),
      matches: similarJobs(jobs, query).map(({ job, matchedBy }) => ({ job: apiJob(job, statusById), matchedBy })),
    })
  })

  v1.get('/jobs/:id', async (req, res) => {
    const { jobs, statusById } = await myJobs(req.user.id)
    const job = jobs.find((j) => j.id === req.params.id)
    if (!job) throw noJob()
    res.json({ job: apiJob(job, statusById) })
  })

  /**
   * Add a job ({ ...fields }) or several ({ jobs: [...] }), in one go: all or nothing. A job you already track
   * (findDuplicate) is skipped and returned, unless onDuplicate is "update" (the fields sent overwrite its own)
   * or "add" (added anyway). Each result: { result: 'created' | 'duplicate' | 'updated', job, matchedBy? }.
   */
  v1.post('/jobs', async (req, res) => {
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Send a job as a JSON object, or several as { "jobs": [ ... ] }.')
    }
    const { onDuplicate = 'skip', jobs: many, ...single } = body
    if (!ON_DUPLICATE.includes(onDuplicate)) throw new HttpError(400, '"onDuplicate" must be "skip", "update" or "add".')
    const batch = many !== undefined
    if (batch && (!Array.isArray(many) || Object.keys(single).length)) {
      throw new HttpError(400, 'Send either one job, or { "jobs": [ ... ] } with nothing else beside it but "onDuplicate".')
    }
    const inputs = batch ? many : [single]
    if (!inputs.length) throw new HttpError(400, 'There are no jobs in "jobs".')
    if (inputs.length > API_BATCH_MAX) throw new HttpError(413, `Send at most ${API_BATCH_MAX} jobs per request.`)

    const { statuses, jobs, statusById } = await myJobs(req.user.id)
    const at = iso(now())
    const which = (i) => (batch ? `Job ${i + 1}: ` : '')
    const sent = inputs.map((raw, i) => {
      const { fields, problem } = readJobFields(raw, statuses)
      if (problem) throw new HttpError(400, which(i) + problem)
      return fields
    })
    const known = [...jobs] // grows as this request adds and updates, so one batch can't add the same job twice
    const changed = new Map()
    const results = sent.map((fields, i) => {
      const job = newJobFrom(fields, statuses, statusById, at)
      const duplicate = onDuplicate === 'add' ? null : findDuplicate(known, job)
      if (!duplicate) {
        known.push(job)
        changed.set(job.id, job)
        return { result: 'created', job }
      }
      if (onDuplicate === 'skip') return { result: 'duplicate', job: duplicate.job, matchedBy: duplicate.matchedBy }
      const updated = editJob(duplicate.job, fields, statusById, at)
      const problem = oversizedJobProblem(updated)
      if (problem) throw new HttpError(400, which(i) + problem)
      known[known.indexOf(duplicate.job)] = updated
      changed.set(updated.id, updated)
      return { result: 'updated', job: updated, matchedBy: duplicate.matchedBy }
    })
    if (changed.size) await repo.applyChanges(req.user.id, { upsert: [...changed.values()] })

    const out = results.map((r) => ({ ...r, job: apiJob(r.job, statusById) }))
    const anyCreated = out.some((r) => r.result === 'created')
    res.status(anyCreated ? 201 : 200).json(batch ? { results: out } : out[0])
  })

  /** Change some of a job's fields; a new status is added to its history, as in the app. */
  v1.patch('/jobs/:id', async (req, res) => {
    const { statuses, jobs, statusById } = await myJobs(req.user.id)
    const job = jobs.find((j) => j.id === req.params.id)
    if (!job) throw noJob()
    const { fields, problem } = readJobFields(req.body, statuses, { partial: true })
    if (problem) throw new HttpError(400, problem)
    if (!Object.keys(fields).length) throw new HttpError(400, 'Send at least one field to change.')
    const updated = editJob(job, fields, statusById, iso(now()))
    if (!hasIdentity(updated)) throw new HttpError(400, 'A job needs a company, role, jobId or jobLink.')
    const tooLong = oversizedJobProblem(updated)
    if (tooLong) throw new HttpError(400, tooLong)
    await repo.applyChanges(req.user.id, { upsert: [updated] })
    res.json({ job: apiJob(updated, statusById) })
  })

  v1.delete('/jobs/:id', () => {
    throw new HttpError(405, "Jobs can't be deleted through the API. Delete them in ReferBuddy.")
  })
  v1.use(() => {
    throw new HttpError(404, 'No such API endpoint. See Account → API keys → "How to use the API" for the list.')
  })
  api.use('/v1', v1)

  // ---------- everything below requires a session ----------
  api.use(async (req, res, next) => {
    const user = await currentUser(req)
    if (!user) throw new HttpError(401, 'Your session has ended. Sign in again.')
    // Every tab shares the cookie: if this tab expects a different account (another tab signed in as
    // someone else since), refuse rather than read or change the wrong person's data.
    const expected = req.get('x-job-tracker-user')
    if (expected !== undefined && expected !== String(user.id)) {
      return res.status(409).json({ error: "You're signed in as someone else in another tab. Reload this page.", accountChanged: true })
    }
    req.user = user
    next()
  })

  api.post('/password', async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {}
    if (typeof currentPassword !== 'string' || !currentPassword) throw new HttpError(400, 'Enter your current password.')
    const user = req.user
    readNewPassword(newPassword, user.email)
    if (newPassword === currentPassword) throw new HttpError(400, 'Choose a password that is different from the current one.')
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      const t = now()
      const key = `password:${user.id}`
      await countAttempt(res, key, limit.password, t)
      if (!([...currentPassword].length <= PASSWORD_MAX && (await verifyPassword(user.passwordHash, currentPassword, pepper)))) {
        throw new HttpError(403, 'Your current password is not right.')
      }
      await repo.setPassword(user.id, await hashPassword(newPassword, pepper), { mustChangePassword: false, keepTokenHash: tokenHash(tokenOf(req)) })
      await repo.clearAttempts(key)
      res.json({ ok: true })
    })
  })

  const YEAR_MS = 365 * 24 * 60 * 60 * 1000
  /** { username, changesLeft, nextChangeAt }: changes left in the last 365 days, and when the next one frees up. */
  async function usernameStatus(userId, username) {
    const { count, oldest } = await repo.usernameChangeWindow(userId)
    const changesLeft = Math.max(0, USERNAME_CHANGES_PER_YEAR - count)
    const nextChangeAt = changesLeft === 0 && oldest ? new Date(Date.parse(oldest) + YEAR_MS).toISOString() : null
    return { username, changesLeft, nextChangeAt }
  }
  const changeLimitReached = (nextChangeAt) =>
    new HttpError(
      429,
      `You've changed your username ${USERNAME_CHANGES_PER_YEAR} times in the past year. You can change it again after ${nextChangeAt ? nextChangeAt.slice(0, 10) : 'a while'}.`,
      { nextChangeAt },
    )

  api.get('/account/username', async (req, res) => {
    res.json(await usernameStatus(req.user.id, req.user.username))
  })

  /** Choose your username, or change it: at most 5 changes in any 365 days (the database enforces it too). */
  api.post('/account/username', async (req, res) => {
    const username = readUsername(req.body?.username)
    const current = req.user.username
    if (username === current) return res.json(await usernameStatus(req.user.id, current))
    if (current) {
      const status = await usernameStatus(req.user.id, current)
      if (status.changesLeft === 0) throw changeLimitReached(status.nextChangeAt)
    }
    if (await usernames.isTaken(username)) throw await usernameTaken(username)
    const result = await repo.setUsername(req.user.id, username)
    if (result === 'taken') throw await usernameTaken(username)
    if (result === 'limit') throw changeLimitReached((await usernameStatus(req.user.id, current)).nextChangeAt)
    res.json(await usernameStatus(req.user.id, username))
  })

  api.post('/account/name', async (req, res) => {
    const name = readName(req.body?.name)
    await repo.setName(req.user.id, name)
    res.json({ name })
  })

  /** Show your online status to the people you're connected to (you see theirs only while you share yours). */
  api.post('/account/presence', async (req, res) => {
    if (typeof req.body?.show !== 'boolean') throw new HttpError(400, 'Invalid request.')
    await repo.setShowPresence(req.user.id, req.body.show)
    res.json({ showPresence: req.body.show })
  })

  /** The bell and the away-email: { bell?: boolean, email?: boolean }. */
  api.post('/account/notifications', async (req, res) => {
    const { bell, email } = req.body ?? {}
    const flag = (value) => value === undefined || typeof value === 'boolean'
    if (!flag(bell) || !flag(email) || (bell === undefined && email === undefined)) throw new HttpError(400, 'Invalid request.')
    res.json(await repo.setNotifySettings(req.user.id, { bell, email }))
  })

  /** Email a link that confirms your address (needed before any notification email is sent to it). */
  api.post('/account/email/verify', async (req, res) => {
    if (!canEmail) throw new HttpError(503, "This server isn't set up to send email yet, so your address can't be confirmed.")
    if (req.user.emailVerified) return res.json({ verified: true, email: req.user.email })
    await countAttempt(res, `verify-email:${req.user.id}`, limit.verifyEmail, now())
    try {
      await sendVerification(req.user)
    } catch (err) {
      mailFailed('a confirmation email', err)
      throw new HttpError(502, "The confirmation email couldn't be sent. Try again in a while.")
    }
    res.json({ sent: true, email: req.user.email })
  })

  /** Whether you may be suggested to other people ("Suggested for you"): { show: boolean }. */
  api.post('/account/suggest-me', async (req, res) => {
    if (typeof req.body?.show !== 'boolean') throw new HttpError(400, 'Invalid request.')
    await repo.setSuggestMe(req.user.id, req.body.show)
    res.json({ suggestMe: req.body.show })
  })

  // ---------- API keys, for your own scripts (/api/v1 above) ----------
  /** Your keys: names, last 4 characters and dates, never the keys themselves (the server doesn't keep them). */
  api.get('/account/api-keys', async (req, res) => {
    res.json({ keys: await repo.listApiKeys(req.user.id), max: API_KEYS_MAX })
  })

  /** Create a key: { name, access: 'read' | 'write', days: 30 | 90 | 365 | null (never expires) }. This reply is the only time it is shown. */
  api.post('/account/api-keys', async (req, res) => {
    const { name: rawName, access, days } = req.body ?? {}
    const name = typeof rawName === 'string' ? rawName.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim() : ''
    if (!name) throw new HttpError(400, 'Give the key a name, such as "Laptop script".', { field: 'name' })
    if ([...name].length > API_KEY_NAME_MAX) throw new HttpError(400, `Keep the name to ${API_KEY_NAME_MAX} characters.`, { field: 'name' })
    if ((access !== 'read' && access !== 'write') || !(days === null || API_KEY_DAYS.includes(days))) throw new HttpError(400, 'Invalid request.')
    const t = now()
    await countAttempt(res, `api-key:${req.user.id}`, limit.apiKey, t)
    const apiKey = API_KEY_PREFIX + randomBytes(32).toString('base64url')
    const created = await repo.createApiKey({
      userId: req.user.id,
      name,
      keyHash: await fingerprintApiKey(apiKey),
      hint: apiKey.slice(-4),
      access,
      createdAt: iso(t),
      expiresAt: days === null ? null : iso(t + days * DAY),
      max: API_KEYS_MAX,
    })
    if (!created) throw new HttpError(409, `You have ${API_KEYS_MAX} API keys, the most you can have. Delete one you no longer use first.`)
    res.status(201).json({ key: apiKey, apiKey: created })
  })

  /** Delete a key: scripts using it stop working at once. */
  api.delete('/account/api-keys/:id', async (req, res) => {
    const id = Number(req.params.id)
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Invalid request.')
    if (!(await repo.deleteApiKey(req.user.id, id))) throw new HttpError(404, 'You have no such API key.')
    res.json({ deleted: true })
  })

  // ---------- notifications (the bell) ----------
  /**
   * { enabled, items, unseen, unreadMessages, requests }. items, newest first: unread messages by sender
   * (who and how many, never what), follow requests waiting for you, and your requests accepted in the last
   * two weeks. unseen: how many came since you last opened the bell. unreadMessages and requests are
   * counted even with the bell off (for the navigation badges).
   */
  api.get('/notifications', async (req, res) => {
    const me = req.user
    const found = await repo.notifications(me.id, { acceptedSince: iso(now() - ACCEPTED_SHOWN_DAYS * DAY) })
    const items = !me.notifyBell
      ? []
      : [
          ...found.messages.map((n) => ({ id: `message:${n.person.userId}`, type: 'message', ...n })),
          ...found.requests.map((n) => ({ id: `request:${n.person.userId}`, type: 'request', ...n })),
          ...found.accepted.map((n) => ({ id: `accepted:${n.person.userId}`, type: 'accepted', ...n })),
        ]
          .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
          .slice(0, 30)
    const seenAt = me.notificationsSeenAt
    res.json({
      enabled: me.notifyBell,
      items,
      seenAt,
      unseen: items.filter((n) => !seenAt || n.at > seenAt).length,
      unreadMessages: found.unreadMessages,
      requests: found.requestCount,
    })
  })

  /** The bell was opened: everything in it until now counts as seen. */
  api.post('/notifications/seen', async (req, res) => {
    const at = iso(now())
    await repo.markNotificationsSeen(req.user.id, at)
    res.json({ seenAt: at })
  })

  /** Your company, role and college, all optional: { company, jobTitle, college }; '' removes one. */
  api.post('/account/profile', async (req, res) => {
    const fields = ['company', 'jobTitle', 'college']
    const details = Object.fromEntries(fields.map((field) => [field, readDetail(req.body?.[field], field)]))
    res.json(await repo.setProfileDetails(req.user.id, details))
  })

  /** Your photo: { type, data: base64 }. Replacing it gives it a new version, so nobody sees the old one cached. */
  api.put('/account/avatar', async (req, res) => {
    const { type, bytes } = readAvatar(req.body)
    res.json({ avatarVersion: await repo.setAvatar(req.user.id, type, bytes, new Date(now()).toISOString()) })
  })

  api.delete('/account/avatar', async (req, res) => {
    await repo.deleteAvatar(req.user.id)
    res.json({ avatarVersion: 0 })
  })

  /**
   * Someone's photo, for anyone signed in except people they've blocked. The browser keeps it for a year
   * under its version (/api/avatars/<id>?v=<avatarVersion>): a new photo always gets a new version. Asked for
   * under another version, the current photo is sent without being cached. Limited per person, so nobody can
   * collect everyone's photo by trying every id.
   */
  api.get('/avatars/:userId', async (req, res) => {
    const ownerId = readUserId(req.params.userId)
    await countAttempt(res, `avatar:${req.user.id}`, limit.avatar, now())
    const photo = await repo.readAvatar(req.user.id, ownerId)
    if (!photo) throw new HttpError(404, 'No photo.')
    if (req.query.v === String(photo.version)) res.set('Cache-Control', 'private, max-age=31536000, immutable')
    res.set({ 'Content-Type': photo.type, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' })
    res.send(photo.data)
  })

  // Your own jobs and statuses.
  api.get('/data', async (req, res) => {
    res.json(await repo.readState(req.user.id))
  })

  api.post('/write', async (req, res) => {
    await repo.applyChanges(req.user.id, parseChanges(req.body))
    res.json(await repo.readState(req.user.id))
  })

  // ---------- people: search, profiles, follows and blocks ----------
  // Follows and blocks are stored by user id, so a username change never affects them. Someone who
  // has blocked you doesn't exist for you: every lookup answers exactly as if there were no such person.
  const requireUsername = (req, res, next) => {
    if (!req.user.username) throw new HttpError(403, 'Choose your username first.', { needsUsername: true })
    next()
  }
  const noProfile = () => new HttpError(404, "This profile doesn't exist.")
  const noUsername = (raw) => new HttpError(404, `No one has the username @${normalizeUsername(raw).slice(0, 40)}.`)

  /** The person meant by { userId } or { username }; null if there is none, they have no username yet, or they blocked you. */
  async function findPerson(me, { userId, username } = {}) {
    let person = null
    if (typeof username === 'string') {
      const name = normalizeUsername(username)
      if (!usernameProblem(name)) person = await repo.getUserByUsername(name)
    } else if (userId !== undefined && userId !== null) {
      const id = Number(userId)
      if (Number.isSafeInteger(id) && id > 0) person = await repo.getUserById(id)
    }
    if (!person?.username) return null
    if (person.id !== me.id && (await repo.hasBlocked(person.id, me.id))) return null
    return person
  }

  /** findPerson, or the 404 that fits how they were named. */
  async function personOr404(me, body = {}) {
    const person = await findPerson(me, body)
    if (person) return person
    throw typeof body.username === 'string' ? noUsername(body.username) : noProfile()
  }

  /** The other person in an action on your own lists: { userId } as given (safe even after a rename), or { username } looked up now. */
  async function otherId(me, body) {
    if (body?.userId !== undefined) return readUserId(body.userId)
    if (typeof body?.username === 'string') return (await personOr404(me, body)).id
    throw new HttpError(400, 'Invalid request.')
  }

  const people = express.Router()
  people.use(requireUsername)

  /** Search by username (starts with) or name (contains). */
  people.get('/', async (req, res) => {
    await countAttempt(res, `people:${req.user.id}`, limit.people, now())
    const raw = typeof req.query.q === 'string' ? req.query.q : ''
    const text = [...raw.normalize('NFKC').trim().replace(/^@+/, '')].slice(0, 50).join('')
    if ([...text].length < 2) return res.json({ people: [] })
    res.json({ people: await repo.searchPeople(req.user.id, text) })
  })

  /**
   * A profile. Anyone can see the name, username, details and counts; applications only unlock for accepted
   * followers; online status only shows between connected people who both share it.
   */
  people.get('/:key', async (req, res) => {
    await countAttempt(res, `people:${req.user.id}`, limit.people, now())
    const key = req.params.key
    const person = await findPerson(req.user, /^\d+$/.test(key) ? { userId: key } : { username: key })
    if (!person) throw noProfile()
    const isYou = person.id === req.user.id
    const rel = isYou
      ? { following: 'no', followsYou: false, requestedYou: false, blocked: false, blockedYou: false }
      : await repo.relationship(req.user.id, person.id)
    if (rel.blockedYou) throw noProfile()
    const counts = await repo.followCounts(person.id)
    const connected = rel.following === 'yes' || rel.followsYou
    res.json({
      userId: person.id,
      username: person.username,
      name: person.name,
      ...personDetails(person),
      presence: presenceFor(req.user, person, connected && !rel.blocked),
      isYou,
      following: rel.following,
      followsYou: rel.followsYou,
      requestedYou: rel.requestedYou,
      blocked: rel.blocked,
      canView: isYou || rel.following === 'yes',
      followerCount: counts.followers,
      followingCount: counts.following,
    })
  })
  api.use('/people', people)

  // ---------- "Suggested for you" ----------
  // Shows what search shows (name, username, details, photo) and is limited the same way, so it can't be
  // used to collect everyone's details any faster.
  const suggestions = express.Router()
  suggestions.use(requireUsername)

  /** A fresh random pick each time: { people: [{ userId, username, name, details..., reason }] }. */
  suggestions.get('/', async (req, res) => {
    await countAttempt(res, `people:${req.user.id}`, limit.people, now())
    const candidates = await repo.suggestionCandidates(req.user.id)
    res.json({ people: pickSuggestions(candidates, { count: SUGGESTIONS_PER_REQUEST, now: now() }) })
  })

  /** "Not interested": never suggest this person to you again. Answers the same whoever the id belongs to. */
  suggestions.post('/dismiss', async (req, res) => {
    const id = readUserId(req.body?.userId)
    if (id !== req.user.id) await repo.dismissSuggestion(req.user.id, id, iso(now()))
    res.json({ ok: true })
  })
  api.use('/suggestions', suggestions)

  const friends = express.Router()
  friends.use(requireUsername)

  /** { followers, following, requests, requested, blocked } */
  friends.get('/', async (req, res) => {
    res.json(await repo.listConnections(req.user.id, now()))
  })

  /** Follow: ask to see someone's applications ({ username } or { userId }). */
  friends.post('/request', async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.username !== 'string' && body.userId === undefined) throw new HttpError(400, 'Enter their username.')
    await countAttempt(res, `request:${req.user.id}`, limit.request, now())
    const owner = await personOr404(req.user, body)
    if (owner.id === req.user.id) throw new HttpError(400, "That's you.")
    if (await repo.hasBlocked(req.user.id, owner.id)) throw new HttpError(409, `You've blocked @${owner.username}. Unblock them first.`)
    const state = await repo.requestAccess(req.user.id, owner.id, new Date(now()).toISOString())
    if (state === 'blocked') throw typeof body.username === 'string' ? noUsername(body.username) : noProfile()
    const at = `@${owner.username}`
    const message = {
      requested: `Follow request sent to ${at}. Once they accept, you'll see their applications.`,
      pending: `You've already asked ${at}. Waiting for them to accept.`,
      following: `You already follow ${at}.`,
    }[state]
    res.json({ ok: true, state, message })
  })

  /** Accept or decline someone's request to follow you. */
  friends.post('/respond', async (req, res) => {
    const ok = await repo.respondToRequest(req.user.id, await otherId(req.user, req.body), req.body?.accept === true, new Date(now()).toISOString())
    if (!ok) throw new HttpError(404, 'That request is no longer waiting for an answer.')
    res.json({ ok: true })
  })

  /** Withdraw a request you sent. */
  friends.post('/cancel', async (req, res) => {
    await repo.cancelRequest(req.user.id, await otherId(req.user, req.body))
    res.json({ ok: true })
  })

  /** Stop following someone (also withdraws a pending request). */
  friends.post('/unfollow', async (req, res) => {
    await repo.deleteConnection(req.user.id, await otherId(req.user, req.body))
    res.json({ ok: true })
  })

  /** Remove a follower: they can't see your applications any more. */
  friends.post('/remove', async (req, res) => {
    await repo.deleteConnection(await otherId(req.user, req.body), req.user.id)
    res.json({ ok: true })
  })

  /** Block: your profile stops existing for them, and any following between you ends. */
  friends.post('/block', async (req, res) => {
    const body = req.body ?? {}
    const person = await personOr404(req.user, body)
    if (person.id === req.user.id) throw new HttpError(400, "You can't block yourself.")
    // Refused if they blocked you meanwhile (from then on you don't exist for each other, and you never block each other both).
    if (!(await repo.block(req.user.id, person.id, new Date(now()).toISOString()))) {
      throw typeof body.username === 'string' ? noUsername(body.username) : noProfile()
    }
    res.json({ ok: true })
  })

  friends.post('/unblock', async (req, res) => {
    let id = null
    if (req.body?.userId !== undefined) id = readUserId(req.body.userId)
    else if (typeof req.body?.username === 'string') id = (await repo.getUserByUsername(normalizeUsername(req.body.username)))?.id ?? null
    if (!id || !(await repo.unblock(req.user.id, id))) throw new HttpError(404, "You haven't blocked this person.")
    res.json({ ok: true })
  })

  // Read-only, and checked against the database on every request, so unfollowing, removing a
  // follower or blocking takes effect at once.
  friends.get('/:userId/applications', async (req, res) => {
    const ownerId = readUserId(req.params.userId)
    if (ownerId === req.user.id) throw new HttpError(403, 'This is your own page.')
    const owner = await findPerson(req.user, { userId: ownerId })
    if (!owner) throw noProfile()
    if (!(await repo.canView(req.user.id, ownerId))) {
      throw new HttpError(403, `Follow @${owner.username} to see their applications.`, { locked: true })
    }
    res.json({
      owner: { userId: owner.id, username: owner.username, name: owner.name, ...personDetails(owner), followsYou: await repo.canView(ownerId, req.user.id) },
      ...(await repo.readShared(ownerId)),
    })
  })
  api.use('/friends', friends)

  // ---------- messages: between two people while one of them follows the other ----------
  // Stored by user id, so renames don't matter. A block hides the conversation from both sides
  // (for the blocked person it doesn't exist, like the profile); after an unfollow the history stays
  // readable but nobody can send until one of them follows the other again.
  const chats = express.Router()
  chats.use(requireUsername)

  /** Everyone you can message, plus anyone you have messages with, newest conversation first. */
  chats.get('/', async (req, res) => {
    const list = await repo.listChats(req.user.id, { box: await messageBox(), now: now() })
    res.json({ chats: list, unread: list.reduce((n, c) => n + c.unread, 0) })
  })

  /** Just the number of unread messages (for the navigation badge). */
  chats.get('/unread', async (req, res) => {
    res.json({ unread: await repo.unreadMessages(req.user.id) })
  })

  const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000 // unsent uploads expire after a day
  /** Uploads started before this (by the app's clock) have expired: they can't be continued or sent. */
  const staleBefore = (t = now()) => new Date(t - STALE_UPLOAD_MS).toISOString()
  const noUpload = () => new HttpError(404, 'That upload is not available any more. Attach the file again.')
  const notRealFile = () => new HttpError(400, "That file isn't a real PDF or image (PNG, JPG, GIF or WebP), so it can't be sent.")

  // ---------- files you've sent (above the "/:userId" routes, which would take "files" for a user id) ----------
  /** Every file you've sent that still exists, also in messages you hid or cleared; and how much of your quota is used. */
  chats.get('/files', async (req, res) => {
    const { files, used } = await repo.sentFiles(req.user.id, staleBefore())
    res.json({ files, used, quota: attachmentQuota })
  })

  /**
   * Delete a file you sent, for everyone: its message is erased for both of you. This works even where the
   * conversation no longer shows that message (you hid it, cleared the chat, or one of you blocked the
   * other), because files count against your quota until they are deleted, and freeing it is up to you.
   */
  chats.delete('/files/:attachmentId', async (req, res) => {
    const id = readMessageId(req.params.attachmentId)
    await countAttempt(res, `chat-edit:${req.user.id}`, limit.chatEdit, now())
    const messageId = await repo.deleteSentFile(req.user.id, id, new Date(now()).toISOString())
    if (messageId == null) throw new HttpError(404, "That isn't a file you sent, or it was already deleted.")
    res.json({ ok: true, messageId })
  })

  /** The other person in a conversation: 404 if there is none for you (or they blocked you), 403 if you blocked them. */
  async function chatPartner(req) {
    const other = await findPerson(req.user, { userId: req.params.userId })
    if (!other || other.id === req.user.id) throw noProfile()
    if (await repo.hasBlocked(req.user.id, other.id)) {
      throw new HttpError(403, `You've blocked @${other.username}. Unblock them to message each other.`, { blocked: true })
    }
    return other
  }
  const messageCursor = (value) => {
    if (value === undefined) return null
    const id = Number(value)
    if (!Number.isSafeInteger(id) || id < 0) throw new HttpError(400, 'Invalid request.')
    return id
  }

  /**
   * A conversation: the newest messages, older ones (?before=id), newer ones (?after=id), or what is new
   * or changed since a version (?since=version: new, edited and deleted messages in version order, at most
   * 200, with more: true when there are further ones; and `hidden`, the ids of messages you deleted for
   * yourself meanwhile, maybe in another tab). `version` is where the next ?since= poll starts. Marks
   * theirs as read. `person` comes with every reply, polls too, so their online status stays current.
   */
  chats.get('/:userId', async (req, res) => {
    const other = await chatPartner(req)
    const since = messageCursor(req.query.since)
    const after = since == null ? messageCursor(req.query.after) : null
    const before = since == null && after == null ? messageCursor(req.query.before) : null
    const box = await messageBox()
    const { history, ...conversation } = await repo.readConversation(req.user.id, other.id, { box, since, after, before, at: new Date(now()).toISOString() })
    // With someone you've never had a message with and aren't connected to, all this gives is their name and
    // details, so it counts like a profile view (nobody collects everyone's details by trying every id).
    if (!history && !conversation.canMessage) await countAttempt(res, `people:${req.user.id}`, limit.people, now())
    // canMessage: connected, and neither has blocked the other (the same rule online status needs).
    const presence = presenceFor(req.user, other, conversation.canMessage)
    res.json({ person: { userId: other.id, username: other.username, name: other.name, ...personDetails(other), presence }, ...conversation })
  })

  /** Send a message: { body } and/or { attachmentId } (a file uploaded below), with an optional caption as body. */
  chats.post('/:userId', async (req, res) => {
    const other = await chatPartner(req)
    const attachmentId = req.body?.attachmentId == null ? null : readMessageId(req.body.attachmentId)
    const box = await messageBox()
    let body
    if (attachmentId == null) {
      if (typeof req.body?.body !== 'string') throw new HttpError(400, 'Write a message first.')
      body = cleanMessage(req.body.body)
      const problem = messageProblem(body)
      if (problem) throw new HttpError(400, problem)
    } else {
      body = typeof req.body?.body === 'string' ? cleanMessage(req.body.body) : '' // the caption is optional
      if ([...body].length > MESSAGE_MAX) throw new HttpError(400, messageProblem(body))
      await checkUploaded(req.user.id, other.id, attachmentId, box)
    }
    await countAttempt(res, `chat:${req.user.id}`, limit.chat, now())
    const t = now()
    const attachment = attachmentId == null ? null : { id: attachmentId, staleBefore: staleBefore(t) }
    const message = await repo.sendMessage(req.user.id, other.id, body, new Date(t).toISOString(), { attachment, box })
    if (!message) {
      // Still allowed to message them, so the file changed since it was checked (sent from another tab,
      // thrown away, or expired): say which.
      if (attachment && (await repo.canMessage(req.user.id, other.id))) {
        await checkUploaded(req.user.id, other.id, attachmentId, box)
        throw noUpload()
      }
      throw new HttpError(403, `You can message @${other.username} when one of you follows the other.`, { canMessage: false })
    }
    // If they've been away for 15 minutes already, they get their email now rather than at the next check.
    if (canEmail) inBackground(() => sendAwayEmails(other.id))
    res.json({ message })
  })

  // ---------- attachments: PDFs and images up to 5 MB, sent and fetched in 1 MB pieces ----------
  /**
   * Refuses a file that isn't yours to send to this person, has expired, isn't complete, or isn't the type
   * it claims (its first piece is decrypted with `box` to check). A file of the wrong type, or whose first
   * piece fails verification, is thrown away, so it stops counting against your quota at once.
   */
  async function checkUploaded(me, otherId, attachmentId, box) {
    const upload = await repo.attachmentStatus(attachmentId, staleBefore(), box)
    if (!upload || upload.uploaderId !== me || upload.recipientId !== otherId) throw noUpload()
    if (upload.sentAt) throw new HttpError(409, 'That file was already sent.')
    if (upload.have !== upload.parts || upload.bytes !== upload.size) throw new HttpError(400, "That file hasn't finished uploading.")
    if (sniffFileType(upload.head) !== upload.type) {
      await repo.discardUpload(me, otherId, attachmentId)
      throw notRealFile()
    }
    return upload
  }

  /** Start sending a file: { name, type, size } -> { attachmentId, partSize, parts }. Then PUT each piece. */
  chats.post('/:userId/attachments', async (req, res) => {
    const other = await chatPartner(req)
    const type = typeof req.body?.type === 'string' ? req.body.type : ''
    const size = Number(req.body?.size)
    const problem = attachmentProblem({ type, size })
    if (problem) throw new HttpError(400, problem)
    const name = nameForType(cleanFileName(req.body?.name), type)
    await countAttempt(res, `attach:${req.user.id}`, limit.attach, now())
    const t = now()
    const parts = Math.ceil(size / ATTACHMENT_PART)
    const outcome = await repo.createAttachment({
      uploader: req.user.id,
      recipient: other.id,
      name,
      type,
      size,
      parts,
      at: new Date(t).toISOString(),
      staleBefore: staleBefore(t),
      quota: attachmentQuota,
    })
    if (outcome.result === 'quota') {
      const pending = outcome.pending ? ` (${formatBytes(outcome.pending)} of it by uploads that weren't sent, freed within a day)` : ''
      throw new HttpError(
        413,
        `Your files can take up ${formatBytes(attachmentQuota)} in all, and ${formatBytes(outcome.used)} is in use${pending}. Delete some files you've sent (for everyone) to make room.`,
        { used: outcome.used, quota: attachmentQuota },
      )
    }
    if (outcome.result !== 'ok') {
      throw new HttpError(403, `You can message @${other.username} when one of you follows the other.`, { canMessage: false })
    }
    res.json({ attachmentId: outcome.id, partSize: ATTACHMENT_PART, parts })
  })

  /**
   * One piece of a file being uploaded: raw bytes, exactly partSize long (the last one: whatever is left).
   * A stored piece never changes: sending it again is fine (200) but keeps the first copy, so the bytes
   * whose type was checked are the bytes that get sent.
   */
  chats.put(
    '/:userId/attachments/:attachmentId/parts/:part',
    express.raw({ type: 'application/octet-stream', limit: ATTACHMENT_PART + 1024 }),
    async (req, res) => {
      const other = await chatPartner(req)
      const id = readMessageId(req.params.attachmentId)
      const part = Number(req.params.part)
      const box = await messageBox()
      const expiry = staleBefore()
      const upload = await repo.attachmentStatus(id, expiry)
      if (!upload || upload.uploaderId !== req.user.id || upload.recipientId !== other.id) throw noUpload()
      if (upload.sentAt) throw new HttpError(409, 'That file was already sent.')
      if (!Number.isSafeInteger(part) || part < 0 || part >= upload.parts) throw new HttpError(400, 'Invalid piece.')
      const expected = part < upload.parts - 1 ? ATTACHMENT_PART : upload.size - ATTACHMENT_PART * (upload.parts - 1)
      if (!Buffer.isBuffer(req.body) || req.body.length !== expected) throw new HttpError(400, 'That piece of the file has the wrong size.')
      // The type is checked when the first piece arrives, so a wrong file fails before the rest is sent.
      if (part === 0 && sniffFileType(req.body.subarray(0, 1024)) !== upload.type) {
        await repo.discardUpload(req.user.id, other.id, id)
        throw notRealFile()
      }
      const stored = await repo.storeAttachmentPart({ uploader: req.user.id, recipient: other.id, id, part, data: req.body, staleBefore: expiry, box })
      if (stored === 'refused') throw noUpload()
      if (stored === 'conflict') throw new HttpError(409, 'That piece of the file was already uploaded with another size.')
      res.json({ ok: true })
    },
  )

  /**
   * Throw away your own upload that wasn't sent (the file was removed, or sending it failed for good), so
   * its space is free at once. No chatPartner check: it only ever touches your own unsent upload, which you
   * may want gone even if one of you has blocked the other since.
   */
  chats.delete('/:userId/attachments/:attachmentId', async (req, res) => {
    const otherId = readUserId(req.params.userId)
    const id = readMessageId(req.params.attachmentId)
    if (!(await repo.discardUpload(req.user.id, otherId, id))) throw new HttpError(404, "That upload doesn't exist, or it was already sent.")
    res.json({ ok: true })
  })

  /**
   * One piece of a file in a conversation you can see: raw bytes (the browser puts the pieces together).
   * 409 if it fails verification: the piece was changed or isn't this file's (or position's), or the message
   * holding the file isn't the one it was sent with. 404 if it isn't a file of this conversation's.
   */
  chats.get('/:userId/attachments/:attachmentId/parts/:part', async (req, res) => {
    const other = await chatPartner(req)
    const id = readMessageId(req.params.attachmentId)
    const part = Number(req.params.part)
    if (!Number.isSafeInteger(part) || part < 0 || part > 100) throw new HttpError(400, 'Invalid piece.')
    const piece = await repo.readAttachmentPart(req.user.id, other.id, id, part, await messageBox())
    if (!piece) throw new HttpError(404, 'That file is not available.')
    if (piece.unverified) throw new HttpError(409, "This file couldn't be verified.")
    res.set('Content-Type', 'application/octet-stream')
    res.set('Content-Disposition', 'attachment')
    res.send(piece.data)
  })

  const readMessageId = (value) => {
    const id = Number(value)
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Invalid message.')
    return id
  }
  const readMessageBody = (value) => {
    if (typeof value !== 'string') throw new HttpError(400, 'Write a message first.')
    const body = cleanMessage(value)
    const problem = messageProblem(body)
    if (problem) throw new HttpError(400, problem)
    return body
  }

  /** Edit your own message, within 10 minutes of sending it (while you can still message them). */
  chats.patch('/:userId/messages/:messageId', async (req, res) => {
    const other = await chatPartner(req)
    const id = readMessageId(req.params.messageId)
    const body = readMessageBody(req.body?.body)
    const box = await messageBox()
    await countAttempt(res, `chat-edit:${req.user.id}`, limit.chatEdit, now())
    const t = now()
    const outcome = await repo.editMessage(req.user.id, other.id, id, body, new Date(t).toISOString(), new Date(t - EDIT_WINDOW_MS).toISOString(), box)
    if (outcome.result === 'ok') return res.json({ message: outcome.message })
    if (outcome.result === 'missing') throw new HttpError(404, "That message isn't yours to edit, or it no longer exists.")
    if (outcome.result === 'deleted') throw new HttpError(409, 'That message was deleted.')
    if (outcome.result === 'late') {
      throw new HttpError(403, `Messages can only be edited for ${EDIT_WINDOW_MINUTES} minutes after sending.`, { editable: false })
    }
    throw new HttpError(403, `You can message @${other.username} when one of you follows the other.`, { canMessage: false })
  })

  /** Delete a message: ?for=everyone (your own; its text is erased for both) or ?for=me (any; hidden only for you). */
  chats.delete('/:userId/messages/:messageId', async (req, res) => {
    const other = await chatPartner(req)
    const id = readMessageId(req.params.messageId)
    const scope = req.query.for
    if (scope !== 'everyone' && scope !== 'me') throw new HttpError(400, 'Say who to delete it for.')
    await countAttempt(res, `chat-edit:${req.user.id}`, limit.chatEdit, now())
    const at = new Date(now()).toISOString()
    if (scope === 'me') {
      if (!(await repo.hideMessage(req.user.id, other.id, id, at))) throw new HttpError(404, 'That message no longer exists.')
      return res.json({ ok: true })
    }
    const outcome = await repo.deleteMessage(req.user.id, other.id, id, at)
    if (outcome.result === 'missing') throw new HttpError(404, 'That message no longer exists.')
    if (outcome.result === 'not-yours') throw new HttpError(403, 'You can only delete your own messages for everyone. Delete it for yourself instead.')
    res.json({ message: outcome.message })
  })

  /** Clear the conversation on your side only; the other person keeps their copy. */
  chats.post('/:userId/clear', async (req, res) => {
    const other = await chatPartner(req)
    res.json({ ok: true, clearedUpTo: await repo.clearChat(req.user.id, other.id, new Date(now()).toISOString()) })
  })
  api.use('/chats', chats)

  // ---------- admin ----------
  const admin = express.Router()
  admin.use((req, res, next) => {
    if (req.user.role !== 'admin') throw new HttpError(403, 'Only the admin can do that.')
    next()
  })

  admin.get('/users', async (req, res) => {
    res.json({ users: await repo.listUsers(), signupsOpen: await signupsOpen() })
  })

  admin.post('/users', async (req, res) => {
    const email = readEmail(req.body?.email)
    const given = req.body?.password
    const password = given === undefined || given === '' ? temporaryPassword() : readNewPassword(given, email)
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      // No name or username: the person chooses both when they first sign in.
      const user = await repo.createUser({ email, passwordHash: await hashPassword(password, pepper), mustChangePassword: true })
      if (!user) throw new HttpError(409, 'An account with this email already exists.', { field: 'email' })
      const listed = (await repo.listUsers()).find((u) => u.id === user.id)
      res.json({ user: listed, ...(given ? {} : { temporaryPassword: password }) })
    })
  })

  admin.delete('/users/:id', async (req, res) => {
    const id = readUserId(req.params.id)
    if (id === req.user.id) throw new HttpError(400, "You can't delete your own account.")
    const target = await repo.getUserById(id)
    if (!target) throw new HttpError(404, 'No such user.')
    if (target.role === 'admin') throw new HttpError(400, "Admin accounts can't be deleted here.")
    await repo.deleteUser(id)
    res.status(204).end()
  })

  admin.post('/users/:id/reset-password', async (req, res) => {
    const id = readUserId(req.params.id)
    if (id === req.user.id) throw new HttpError(400, 'Change your own password from your account menu.')
    const target = await repo.getUserById(id)
    if (!target) throw new HttpError(404, 'No such user.')
    if (target.role === 'admin') throw new HttpError(400, "Admin passwords can't be reset here.")
    const password = temporaryPassword()
    const pepper = await pepperForUse()
    await withHashSlot(async () => {
      await repo.setPassword(id, await hashPassword(password, pepper), { mustChangePassword: true })
      res.json({ temporaryPassword: password })
    })
  })

  admin.get('/settings', async (req, res) => {
    res.json({ signupsOpen: await signupsOpen() })
  })

  admin.post('/settings', async (req, res) => {
    if (typeof req.body?.signupsOpen !== 'boolean') throw new HttpError(400, 'Invalid request.')
    await repo.setSetting('signupsOpen', req.body.signupsOpen ? 'true' : 'false')
    res.json({ signupsOpen: req.body.signupsOpen })
  })

  api.use('/admin', admin)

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
