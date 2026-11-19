// Categorical palette (light/dark steps live in index.css as --c-<key>).
export const PALETTE = [
  { key: 'blue', name: 'Blue' },
  { key: 'orange', name: 'Orange' },
  { key: 'aqua', name: 'Aqua' },
  { key: 'yellow', name: 'Yellow' },
  { key: 'magenta', name: 'Magenta' },
  { key: 'green', name: 'Green' },
  { key: 'violet', name: 'Violet' },
  { key: 'red', name: 'Red' },
]

const PALETTE_KEYS = new Set(PALETTE.map((p) => p.key))

// Colours chosen so neighbours in the pipeline bar stay distinguishable for colour-blind
// viewers in both light and dark mode (checked with a CVD palette validator, in this order).
export const DEFAULT_STATUSES = [
  { id: 'directly-applied', label: 'Directly applied', color: 'blue' },
  { id: 'asked-referral', label: 'Asked for referral', color: 'orange' },
  { id: 'got-referral', label: 'Got referral', color: 'aqua' },
  { id: 'no-referral', label: 'Nobody gave referral', color: 'yellow' },
  { id: 'applied-referral', label: 'Applied with referral', color: 'magenta' },
  { id: 'accepted-oa', label: 'Accepted for OA', color: 'violet' },
  { id: 'rejected', label: 'Rejected', color: 'red' },
]

// Saved status lists carry this version. Bump it when DEFAULT_STATUSES gains a status,
// and teach upgradeStatuses() to add it to lists saved earlier.
export const STATUSES_VERSION = 2

const signature = (list) => list.map((s) => `${s.id}:${s.label}:${s.color}`).join('|')
const V1_DEFAULTS =
  'directly-applied:Directly applied:blue|asked-referral:Asked for referral:orange|got-referral:Got referral:aqua|' +
  'applied-referral:Applied with referral:yellow|accepted-oa:Accepted for OA:violet|rejected:Rejected:red'

/**
 * A saved status list, brought up to date with defaults added since it was saved.
 * Runs on every load until the list is saved again with the current version, so a
 * default the user deletes afterwards stays deleted.
 */
export function upgradeStatuses(saved, version) {
  if (!Array.isArray(saved) || !saved.length) return DEFAULT_STATUSES
  if ((Number(version) || 1) >= STATUSES_VERSION) return saved
  if (signature(saved) === V1_DEFAULTS) return DEFAULT_STATUSES // never customised

  // v1 -> v2: add "Nobody gave referral" after "Got referral", unless it is already there.
  const exists = saved.some((s) => s.id === 'no-referral' || s.label.trim().toLowerCase() === 'nobody gave referral')
  if (exists) return saved
  const used = new Set(saved.map((s) => s.color))
  const color = ['yellow', 'magenta'].find((c) => !used.has(c)) || nextColor(saved)
  const after = saved.findIndex((s) => s.id === 'got-referral')
  const at = after >= 0 ? after + 1 : saved.length
  return [...saved.slice(0, at), { id: 'no-referral', label: 'Nobody gave referral', color }, ...saved.slice(at)]
}

export const SOURCE_SUGGESTIONS = [
  'LinkedIn',
  'Company careers site',
  'Naukri',
  'Indeed',
  'Wellfound',
  'Instahyre',
  'Glassdoor',
  'Referral',
  'Recruiter reached out',
]

export function colorVar(color) {
  if (PALETTE_KEYS.has(color)) return `var(--c-${color})`
  if (typeof color === 'string' && /^#[0-9a-f]{3,8}$/i.test(color)) return color
  return 'var(--muted)'
}

/** First palette colour not used yet, so new statuses stay distinguishable. */
export function nextColor(statuses) {
  const used = new Set(statuses.map((s) => s.color))
  return (PALETTE.find((p) => !used.has(p.key)) || PALETTE[statuses.length % PALETTE.length]).key
}

export function newId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
