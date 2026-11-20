// Usernames, display names and the other details on a profile (company, role, college, photo): how people
// find each other. Shared by the server and the browser.
// A username is 3-20 characters: lowercase letters, digits, "_" and "."; starts with a letter; no trailing
// or double dot. Everyone chooses their own; it can be changed at most USERNAME_CHANGES_PER_YEAR times in
// any 365 days (choosing the first one doesn't count).

export const USERNAME_MIN = 3
export const USERNAME_MAX = 20

const RESERVED = new Set([
  'admin', 'administrator', 'root', 'support', 'help', 'system', 'jobtracker', 'referwise', 'referbuddy', 'api', 'null', 'undefined',
  'me', 'you', 'everyone', 'owner',
])

/** What the person typed, in canonical form: trimmed, lower case, without a leading "@". */
export const normalizeUsername = (raw) => String(raw ?? '').normalize('NFKC').trim().replace(/^@+/, '').toLowerCase()

/** Why a (normalized) username can't be used, or null when it is fine. */
export function usernameProblem(name) {
  if (name.length < USERNAME_MIN) return `Use at least ${USERNAME_MIN} characters.`
  if (name.length > USERNAME_MAX) return `Use at most ${USERNAME_MAX} characters.`
  if (!/^[a-z]/.test(name)) return 'Start with a letter.'
  if (!/^[a-z0-9_.]+$/.test(name)) return 'Use only lowercase letters, numbers, "_" and ".".'
  if (name.endsWith('.')) return "Don't end with a dot."
  if (name.includes('..')) return "Don't use two dots in a row."
  if (RESERVED.has(name)) return 'That username is reserved.'
  return null
}

/** A valid starting point for a username made from free text, e.g. the part of an email before "@". */
export function usernameBase(text) {
  let base = normalizeUsername(text)
    .replace(/[^a-z0-9_.]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^a-z]+/, '')
    .replace(/[._]+$/, '')
    .slice(0, USERNAME_MAX - 4) // room for a numeric suffix
    .replace(/[._]+$/, '')
  if (base.length < USERNAME_MIN) base = `user${base}`.slice(0, USERNAME_MAX - 4)
  if (RESERVED.has(base)) base = `${base}_me`
  return base
}

/** Candidate alternatives for a taken username (all valid; availability is checked by the caller). */
export function usernameCandidates(name, count = 12) {
  const base = usernameBase(name)
  const out = []
  for (let i = 0; out.length < count && i < count * 4; i++) {
    const n = i < 3 ? String(i + 1) : String(Math.floor(10 + Math.random() * (i < 8 ? 90 : 9990)))
    const candidate = `${base}${i % 2 ? '_' : ''}${n}`.slice(0, USERNAME_MAX)
    if (!usernameProblem(candidate) && !out.includes(candidate)) out.push(candidate)
  }
  return out
}

/** Username changes allowed in any 365 days. The database enforces it (see migration 5 in server/db.js). */
export const USERNAME_CHANGES_PER_YEAR = 5

// ---------- display names ----------
export const NAME_MAX = 50
// Control characters and text-direction overrides (which can disguise a name) are not allowed.
const NAME_FORBIDDEN = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

/** A display name in canonical form: NFKC, any run of whitespace as one space, trimmed. */
export const normalizeName = (raw) => String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()

// Any other invisible format character (zero-width space, word joiner, soft hyphen, tag characters...),
// except the zero-width (non-)joiners that Indic and Persian spelling and emoji sequences need.
const NAME_HIDDEN = /(?![\u200c\u200d])\p{Cf}/u
// Something visible must remain once ignorable characters (fillers, variation selectors), combining
// marks, spaces and the blank Braille pattern are set aside.
const NAME_VISIBLE = /[^\p{Default_Ignorable_Code_Point}\p{M}\s\u2800]/u

/** Why a (normalized) display name can't be used, or null when it is fine. */
export function nameProblem(name) {
  if (!name) return 'Enter your name.'
  if ([...name].length > NAME_MAX) return `Use at most ${NAME_MAX} characters.`
  if (NAME_FORBIDDEN.test(name) || NAME_HIDDEN.test(name)) return 'Remove the hidden control characters from your name.'
  if (!NAME_VISIBLE.test(name)) return 'Enter your name.'
  return null
}

// ---------- profile details: company, role (job title) and college, all optional ----------
export const DETAIL_MAX = 100

/** A profile detail in canonical form, cleaned like a display name (NFKC, whitespace collapsed, trimmed). */
export const normalizeDetail = normalizeName

/** Why a (normalized) profile detail can't be used, or null when it is fine. Empty is fine: they're optional. */
export function detailProblem(value) {
  if (!value) return null
  if ([...value].length > DETAIL_MAX) return `Use at most ${DETAIL_MAX} characters.`
  if (NAME_FORBIDDEN.test(value) || NAME_HIDDEN.test(value)) return 'Remove the hidden control characters.'
  if (!NAME_VISIBLE.test(value)) return 'Use visible characters, or leave it empty.'
  return null
}

// ---------- profile photos ----------
/** Photo types people can upload (checked against the file's first bytes, not just this label). */
export const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp']
/** The largest photo the server accepts, in bytes (shrink bigger ones in the browser first). */
export const AVATAR_MAX = 512 * 1024
