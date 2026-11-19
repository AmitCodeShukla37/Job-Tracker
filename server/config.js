import { createHmac, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const PEPPER_VAR = 'JOB_TRACKER_PEPPER'
const PEPPER_BYTES = 32

/** Which .env file to use: --env=<file>, else JOB_TRACKER_ENV_FILE, else .env in the project folder. */
export function envFile() {
  const arg = process.argv.find((a) => a.startsWith('--env='))
  return path.resolve(ROOT, arg ? arg.slice('--env='.length) : process.env.JOB_TRACKER_ENV_FILE || '.env')
}

/** Minimal .env reader: KEY=value lines, # comments (also after a value), optional quotes. */
export function readEnvFile(file = envFile()) {
  const vars = {}
  if (!existsSync(file)) return vars
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!m) continue
    const quoted = m[2].match(/^(["'])(.*?)\1(?:\s+#.*)?$/)
    vars[m[1]] = quoted ? quoted[2] : m[2].replace(/(^|\s+)#.*$/, '')
  }
  return vars
}

/** True when a settings file was chosen explicitly with --env=<file>. */
export const envFileChosen = () => process.argv.some((a) => a.startsWith('--env='))

/**
 * Copy settings from the .env file into process.env. Real environment variables win, except
 * for a file chosen explicitly with --env=<file>, which wins (e.g. the settings pulled from Vercel).
 * The pepper is left out on purpose: readPepper() re-reads it, so running
 * "npm run set-password" while the server is up takes effect without a restart.
 */
export function loadEnv(file = envFile(), { override = envFileChosen() } = {}) {
  for (const [key, value] of Object.entries(readEnvFile(file))) {
    if (key !== PEPPER_VAR && (override || process.env[key] === undefined)) process.env[key] = value
  }
}

export const isVercel = () => Boolean(process.env.VERCEL)
export const dataDir = () => path.resolve(ROOT, process.env.DATA_DIR || 'data')

/**
 * The Turso database from the environment: TURSO_DATABASE_URL + TURSO_AUTH_TOKEN (the integration's
 * default names), or the same with a custom prefix chosen in Vercel's "Connect" dialog
 * (e.g. STORAGE_URL + STORAGE_AUTH_TOKEN): any *_URL holding a libsql:// address.
 */
export function tursoFromEnv(env = process.env) {
  if (realValue(env.TURSO_DATABASE_URL)) return { url: env.TURSO_DATABASE_URL.trim(), authToken: realValue(env.TURSO_AUTH_TOKEN) || undefined }
  const urlKey = Object.keys(env)
    .sort()
    .find((k) => /_URL$/.test(k) && /^libsql:\/\//i.test(String(env[k] || '').trim()))
  if (!urlKey) return null
  const base = urlKey.slice(0, -'_URL'.length)
  const tokenKey = [`${base}_AUTH_TOKEN`, `${base}_TOKEN`, `${base.replace(/_DATABASE$/, '')}_AUTH_TOKEN`, 'TURSO_AUTH_TOKEN'].find((k) => realValue(env[k]))
  return { url: String(env[urlKey]).trim(), authToken: tokenKey ? env[tokenKey] : undefined }
}

/**
 * A setting's value, or '' when it is missing or is the placeholder "vercel env pull" writes for
 * Sensitive variables it cannot read back ("[SENSITIVE]").
 */
export function realValue(value) {
  const v = String(value ?? '').trim()
  return v === '[SENSITIVE]' ? '' : v
}

/**
 * Where the SQLite database lives: Turso (hosted SQLite) when its address is set, which is what
 * the Vercel deployment uses; otherwise a file in DATA_DIR on this computer.
 */
export function databaseConfig() {
  const turso = tursoFromEnv()
  if (turso) return { ...turso, label: turso.url.replace(/[?#].*$/, ''), remote: true }
  const file = path.join(dataDir(), 'job-tracker.db')
  return { url: pathToFileURL(file).href, file, label: path.relative(ROOT, file), remote: false }
}

/** "true"/"false", a hop count, or a list of trusted proxy addresses (Express "trust proxy"). */
export function parseTrustProxy(value) {
  const v = String(value ?? '').trim()
  if (!v || /^false$/i.test(v)) return false
  if (/^true$/i.test(v)) return true
  if (/^\d+$/.test(v)) return Number(v)
  return v
}

function decodePepper(value) {
  const text = String(value).trim()
  const pepper = Buffer.from(text, 'base64')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || pepper.length < PEPPER_BYTES) {
    throw new Error(`${PEPPER_VAR} must be at least ${PEPPER_BYTES} random bytes, base64-encoded (run "npm run pepper" to make one).`)
  }
  return pepper
}

/**
 * The pepper: a server-side secret mixed into every password hash. It lives in .env (or the
 * hosting provider's environment variables), never in the database, so a copy of the database
 * alone is not enough to start guessing passwords. Returns null when none is configured.
 */
export function readPepper(file = envFile()) {
  const fromFile = realValue(readEnvFile(file)[PEPPER_VAR])
  const fromEnv = realValue(process.env[PEPPER_VAR])
  const value = envFileChosen() ? fromFile || fromEnv : fromEnv || fromFile
  return value ? decodePepper(value) : null
}

export const newPepper = () => randomBytes(PEPPER_BYTES).toString('base64')

/**
 * A fingerprint of the pepper (HMAC, so it reveals nothing about it). Stored in the database once a
 * password has been verified with it, so tools can refuse to write hashes with a different pepper.
 */
export const pepperFingerprint = (pepper) => createHmac('sha256', pepper).update('job-tracker pepper fingerprint v1').digest('hex')

/**
 * Optional one-time setup token (JOB_TRACKER_SETUP_TOKEN). While no login exists, whoever knows it
 * can create the login in the browser (handy on Vercel). Too-short tokens are ignored.
 */
export function readSetupToken() {
  const token = String(process.env.JOB_TRACKER_SETUP_TOKEN || '').trim()
  if (!token) return null
  if (token.length < 16) {
    console.warn('JOB_TRACKER_SETUP_TOKEN is ignored: use at least 16 random characters (e.g. from "npm run pepper").')
    return null
  }
  return token
}

/** Generate a new random pepper and append it to the .env file. */
export function createPepper(file = envFile()) {
  const value = newPepper()
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lead = existing && !existing.endsWith('\n') ? '\n' : ''
  appendFileSync(
    file,
    `${lead}# Password pepper. Keep it secret, back it up separately from data/, never commit it.\n${PEPPER_VAR}=${value}\n`,
    { mode: 0o600 },
  )
  return Buffer.from(value, 'base64')
}
