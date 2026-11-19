// Who referred you for a role: a name plus, optionally, a link to their LinkedIn profile.

// A bare LinkedIn handle, i.e. what follows linkedin.com/in/ (e.g. "priya-sharma-1a2b3c").
const HANDLE = /^[\p{L}\p{N}_%-]{2,100}$/u
const LINKEDIN_HOST = /(^|\.)linkedin\.com$/i

const invalid = (input) => ({ url: input, valid: false, isLinkedIn: false, isProfile: false })
const profile = (slug) => ({ url: `https://www.linkedin.com/in/${slug}`, valid: true, isLinkedIn: true, isProfile: true })

/**
 * Normalise what was typed into a "LinkedIn profile" box.
 *   "linkedin.com/in/priya-sharma/?utm_source=share" -> https://www.linkedin.com/in/priya-sharma
 *   "@priya-sharma", "priya-sharma", "in/priya-sharma" -> https://www.linkedin.com/in/priya-sharma
 * Other http(s) links stay valid (isLinkedIn: false); anything else is invalid.
 * Returns { url, valid, isLinkedIn, isProfile }; url is '' for empty input.
 */
export function normalizeLinkedInUrl(raw) {
  const input = String(raw ?? '').trim()
  if (!input) return { url: '', valid: true, isLinkedIn: false, isProfile: false }
  if (/\s/.test(input)) return invalid(input)

  const handle = input.replace(/^@/, '').replace(/^\/?in\//i, '').replace(/\/+$/, '')
  if (HANDLE.test(handle)) return profile(handle.includes('%') ? handle : encodeURIComponent(handle))

  let s = input
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    if (!/^[^/]+\.[^/]+/.test(s)) return invalid(input)
    s = `https://${s}`
  }
  let u
  try {
    u = new URL(s)
  } catch {
    return invalid(input)
  }
  // Real profile links never carry credentials; "name@company.com" lands here as user@host.
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || u.username || u.password) return invalid(input)

  const host = u.hostname.toLowerCase()
  if (LINKEDIN_HOST.test(host)) {
    const segs = u.pathname.split('/').filter(Boolean)
    const i = segs.findIndex((seg) => seg.toLowerCase() === 'in')
    if (i >= 0 && segs[i + 1]) return profile(segs[i + 1])
    const path = segs.length ? `/${segs.join('/')}` : ''
    return { url: `https://www.linkedin.com${path}`, valid: true, isLinkedIn: true, isProfile: segs[0]?.toLowerCase() === 'pub' }
  }
  if (host === 'lnkd.in') {
    return { url: `https://lnkd.in${u.pathname.replace(/\/+$/, '')}`, valid: true, isLinkedIn: true, isProfile: true }
  }
  return { url: u.href, valid: true, isLinkedIn: false, isProfile: false }
}

/** A readable name from a profile link: ".../in/priya-sharma-1a2b3c" -> "Priya Sharma". */
export function nameFromLinkedIn(url) {
  const { url: normalized, isLinkedIn } = normalizeLinkedInUrl(url)
  const m = isLinkedIn && normalized.match(/linkedin\.com\/(?:in|pub)\/([^/?#]+)/i)
  if (!m) return ''
  let slug = m[1]
  try {
    slug = decodeURIComponent(slug)
  } catch {
    // keep it encoded
  }
  const words = slug.split(/[-_.]+/).filter(Boolean)
  while (words.length > 1 && /\d/.test(words[words.length - 1])) words.pop() // LinkedIn's random suffix
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
}

/** Store LinkedIn links in canonical form; keep anything unparseable as typed (it is never rendered as a link). */
export function cleanLinkedIn(raw) {
  const { url, valid } = normalizeLinkedInUrl(raw)
  return valid ? url : String(raw ?? '').trim()
}

function describe(name, link) {
  const n = normalizeLinkedInUrl(link)
  return { name, url: n.valid ? n.url : link, isLinkedIn: n.isLinkedIn, isProfile: n.isProfile }
}

// A LinkedIn link inside free text (older entries kept name and link in one field).
const LINKEDIN_IN_TEXT = /(?:https?:\/\/)?(?:[\w-]+\.)*linkedin\.com\/[^\s,;|()<>"']+/i
const EDGE_PUNCTUATION = /^[\s,;:|()<>\-–—]+|[\s,;:|()<>\-–—]+$/gu

/** The referrer of a job as { name, url, isLinkedIn, isProfile }; name and url may be empty. */
export function getReferrer(job) {
  const name = String(job?.referrer ?? '').trim()
  const link = String(job?.referrerLinkedIn ?? '').trim()
  if (link || !name) return describe(name, link)

  const m = name.match(LINKEDIN_IN_TEXT)
  if (!m) return describe(name, '')
  const found = m[0].replace(/[.!?]+$/, '')
  const rest = `${name.slice(0, m.index)} ${name.slice(m.index + m[0].length)}`.replace(EDGE_PUNCTUATION, '').replace(/\s{2,}/g, ' ')
  return describe(rest, found)
}

/** What to show for a referrer: their name, else a name read from the profile link. */
export function referrerLabel(referrer) {
  if (referrer.name) return referrer.name
  if (!referrer.url) return ''
  return nameFromLinkedIn(referrer.url) || (referrer.isProfile ? 'LinkedIn profile' : referrer.isLinkedIn ? 'LinkedIn page' : referrer.url)
}

/** Stable key for "the same person" (case- and spacing-insensitive, any script). */
export const personKey = (name) => String(name ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
