import { randomInt } from 'node:crypto'
import { Algorithm, Version, hash, verify } from '@node-rs/argon2'

// No look-alike characters (0/O, 1/l/I), so a temporary password is easy to read out or type.
const TEMP_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** A random temporary password for admin-created accounts and resets (about 107 bits). */
export function temporaryPassword(length = 18) {
  let out = ''
  for (let i = 0; i < length; i++) out += TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]
  return out
}

/**
 * Argon2id with RFC 9106's second recommended parameter set: 64 MiB of memory,
 * 3 passes, 4 lanes (well above OWASP's minimum of 19 MiB / 2 passes).
 *  - Salt: a fresh random 16-byte salt per hash, stored inside the PHC string.
 *  - Pepper: passed as Argon2's secret key input (RFC 9106 §3.1, "K"), so the
 *    stored hash is useless without the pepper, which is kept outside the database.
 */
export const ARGON2 = {
  algorithm: Algorithm.Argon2id,
  version: Version.V0x13,
  memoryCost: 64 * 1024, // KiB
  timeCost: 3,
  parallelism: 4,
  outputLen: 32,
}

export const PASSWORD_MIN = 12
export const PASSWORD_MAX = 256

// NIST SP 800-63B: normalise Unicode so the same password typed on different keyboards matches.
const normalize = (password) => password.normalize('NFKC')

// Very common passwords that are 12+ characters long (NIST SP 800-63B: reject known-breached values).
const COMMON = new Set([
  'password1234', 'password12345', 'password123456', 'password@123', 'password@1234', 'passw0rd1234', 'p@ssw0rd1234',
  '123456789012', '1234567890123', '12345678901234', '123456123456', '111111111111', '000000000000', '123123123123',
  'qwertyuiop12', 'qwerty123456', 'qwertyuiop123', '1q2w3e4r5t6y', '1qaz2wsx3edc', 'abcdefghijkl', 'abcd12345678',
  'iloveyou1234', 'welcome12345', 'letmein12345', 'administrator', 'changeme1234', 'zaq12wsxcde3', 'asdfghjkl123',
  'jobtracker123', 'jobtracker1234', 'referwise123', 'referwise1234', 'referbuddy123', 'referbuddy1234', 'qwertyuiopasdfghjkl', 'trustno1trustno1', 'superman1234', 'football1234',
])

/** Why a new password is not acceptable, or null when it is fine. */
export function passwordProblem(password, email = '') {
  if (typeof password !== 'string' || [...password].length < PASSWORD_MIN) {
    return `Use at least ${PASSWORD_MIN} characters.`
  }
  if ([...password].length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`
  if (new Set(password).size < 5) return 'That password is too repetitive.'
  const folded = normalize(password).toLowerCase()
  if (COMMON.has(folded)) return 'That is one of the most common passwords. Choose another.'
  if (email && folded === normalize(email).trim().toLowerCase()) return "Don't use your email address as the password."
  return null
}

export function hashPassword(password, pepper) {
  return hash(normalize(password), { ...ARGON2, secret: pepper })
}

export async function verifyPassword(stored, password, pepper) {
  try {
    return await verify(stored, normalize(password), { secret: pepper })
  } catch {
    return false
  }
}

const PHC = /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$/

/** True when a stored hash uses weaker settings than ARGON2 (it is upgraded at the next sign-in). */
export function needsRehash(stored) {
  const m = PHC.exec(String(stored))
  if (!m) return true
  const [version, memory, time, lanes] = m.slice(1).map(Number)
  return version !== 0x13 || memory < ARGON2.memoryCost || time < ARGON2.timeCost || lanes < ARGON2.parallelism
}
