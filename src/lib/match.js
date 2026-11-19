// Duplicate detection: "have I already tracked / applied to this job?"
//
// Job links are noisy (tracking params, mobile hosts, /apply suffixes, different
// URLs for the same LinkedIn or Indeed posting), so links are normalised before
// comparing, and job IDs are also pulled out of links so an ID typed by hand can
// match a link saved earlier, and vice versa.

// Query params that never identify a job, only where the click came from.
const TRACKING_PARAMS = new Set([
  'ref', 'refid', 'ref_id', 'referer', 'referrer', 'refsource', 'src', 'source', 'sourcetype',
  'source_type', 'gh_src', 'fbclid', 'gclid', 'gclsrc', 'dclid', 'msclkid', 'yclid', 'igshid',
  'lipi', 'eid', 'origin', 'iis', 'iisn', 'ccuid', 'si', 'feature', 'alternatechannel',
  'originalsubdomain', 'recommendedflavor', 'ebp', 'position', 'pagenum', 'page', 'from', 'via',
  'clickid', 'click_id', '_ga', '_gl', 'hl', 'lang', 'locale', 'q', 'query', 'keywords',
  'location', 'distance', 'sort', 'xp', 'px',
])
const TRACKING_PREFIXES = ['utm_', 'trk', 'tracking', 'lever-', 'mc_', '_hs', 'share', 'campaign']

// Hosts whose job ID lives in the path, so every query param is noise.
const PATH_ID_HOSTS = [
  'linkedin.com', 'lever.co', 'naukri.com', 'myworkdayjobs.com', 'ashbyhq.com',
  'smartrecruiters.com', 'wellfound.com', 'angel.co', 'instahyre.com', 'workable.com',
  'foundit.in', 'iimjobs.com', 'hirist.tech', 'cutshort.io', 'unstop.com',
]

// Query params that carry a job ID.
const ID_PARAMS = [
  'gh_jid', 'currentjobid', 'jk', 'vjk', 'jobid', 'job_id', 'jid', 'reqid', 'req_id',
  'requisitionid', 'jobreqid', 'postingid', 'jobpostingid', 'career_job_req_id', 'jl', 'id',
]

const APPLY_SEGMENTS = new Set(['apply', 'application', 'applynow'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const hostIs = (host, domain) => host === domain || host.endsWith(`.${domain}`)

function parseUrl(raw) {
  let s = String(raw ?? '').trim()
  if (!s) return null
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`
  try {
    return new URL(s)
  } catch {
    return null
  }
}

function getParam(params, name) {
  for (const [k, v] of params) if (k.toLowerCase() === name) return v
  return null
}

function pathSegments(url) {
  return url.pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg).toLowerCase()
      } catch {
        return seg.toLowerCase()
      }
    })
}

function linkedInJobId(url) {
  const fromParam = getParam(url.searchParams, 'currentjobid')
  if (fromParam && /^\d+$/.test(fromParam)) return fromParam
  const segs = pathSegments(url)
  const i = segs.indexOf('view')
  if (i > 0 && segs[i - 1] === 'jobs' && segs[i + 1]) {
    const m = segs[i + 1].match(/(\d{6,})$/)
    if (m) return m[1]
  }
  return null
}

/** Canonical form of a job link, used for exact "same link" matching. */
export function normalizeUrl(raw) {
  const url = parseUrl(raw)
  if (!url) return String(raw ?? '').trim().toLowerCase().replace(/\/+$/, '')

  let host = url.hostname.toLowerCase().replace(/^(www|m|mobile)\./, '')
  const params = url.searchParams

  if (hostIs(host, 'linkedin.com')) {
    const id = linkedInJobId(url)
    if (id) return `linkedin.com/jobs/view/${id}`
  }
  if (/(^|\.)indeed\.[a-z.]+$/.test(host)) {
    const jk = getParam(params, 'jk') || getParam(params, 'vjk')
    if (jk) return `indeed.com/viewjob?jk=${jk.toLowerCase()}`
  }
  if (/(^|\.)glassdoor\.[a-z.]+$/.test(host)) {
    const jl = getParam(params, 'jl')
    if (jl) return `glassdoor.com/job-listing?jl=${jl}`
  }
  if (hostIs(host, 'greenhouse.io')) host = 'greenhouse.io' // boards. / job-boards. are the same board

  let segs = pathSegments(url)
  if (hostIs(host, 'myworkdayjobs.com') && /^[a-z]{2}[-_][a-z]{2}$/.test(segs[0] || '')) {
    segs = segs.slice(1) // locale prefix, e.g. /en-US/
  }
  // Drop a trailing ".../apply" or ".../apply/applyManually" step of an application flow.
  const applyAt = segs.findIndex((s) => APPLY_SEGMENTS.has(s))
  if (applyAt >= 2 && segs.length - applyAt <= 2 && !segs.slice(applyAt + 1).some((s) => /\d/.test(s))) {
    segs = segs.slice(0, applyAt)
  }

  let query = ''
  if (!PATH_ID_HOSTS.some((d) => hostIs(host, d))) {
    const kept = []
    for (const [k, v] of params) {
      const key = k.toLowerCase()
      if (TRACKING_PARAMS.has(key) || TRACKING_PREFIXES.some((p) => key.startsWith(p))) continue
      kept.push(`${key}=${v.toLowerCase()}`)
    }
    query = kept.sort().join('&')
  }

  const path = segs.length ? `/${segs.join('/')}` : ''
  return `${host}${path}${query ? `?${query}` : ''}`
}

/** Canonical form of a job ID: case, spaces and punctuation ignored ("R-12345" == "r12345"). */
export function normalizeId(raw) {
  return String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** IDs that appear inside a job link (query params, numeric path parts, Workday/Lever IDs). */
export function extractIdsFromUrl(raw) {
  const ids = new Set()
  const url = parseUrl(raw)
  if (!url || !url.hostname.includes('.')) return ids
  const add = (v) => {
    const id = normalizeId(v)
    if (id.length >= 5) ids.add(id)
  }

  for (const name of ID_PARAMS) {
    const v = getParam(url.searchParams, name)
    if (v) add(v)
  }
  const li = hostIs(url.hostname.toLowerCase(), 'linkedin.com') && linkedInJobId(url)
  if (li) add(li)

  for (const seg of pathSegments(url)) {
    if (/^\d{5,}$/.test(seg)) add(seg) // /jobs/4012345
    else if (UUID.test(seg)) add(seg) // Lever / Ashby
    else {
      const trailing = seg.match(/[-_](\d{6,})$/) // naukri: ...-191124001234
      if (trailing) add(trailing[1])
      const leading = seg.match(/^(\d{6,})-/) // google careers: 1234567-software-engineer
      if (leading) add(leading[1])
      const workday = seg.match(/_([a-z]{1,4}-?\d{3,}(?:-\d+)?)$/) // ..._R12345 / _JR-0012345
      if (workday) add(workday[1])
    }
  }
  return ids
}

export function normalizeText(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export const MATCH_REASONS = {
  link: 'Same job link',
  jobId: 'Same job ID',
  idInLink: 'Job ID found in link',
  companyRole: 'Same company & role',
}

/** True when the reasons point to the same posting, not just a similar one. */
export const isStrongMatch = (reasons) => reasons.some((r) => r !== 'companyRole')

/**
 * Jobs that look like the same posting as `query` ({ jobId, jobLink, company, role }).
 * Returns [{ job, reasons }] with the strongest matches first.
 */
export function findMatches(jobs, query, excludeId) {
  const qLink = query.jobLink ? normalizeUrl(query.jobLink) : ''
  const qId = normalizeId(query.jobId)
  const qLinkIds = extractIdsFromUrl(query.jobLink)
  const qCompany = normalizeText(query.company)
  const qRole = normalizeText(query.role)

  const results = []
  for (const job of jobs) {
    if (job.id === excludeId) continue
    const reasons = []
    const jLink = job.jobLink ? normalizeUrl(job.jobLink) : ''
    const jId = normalizeId(job.jobId)

    if (qLink && jLink && qLink === jLink) reasons.push('link')
    if (qId && jId && qId === jId) reasons.push('jobId')
    if (!reasons.length) {
      const jLinkIds = extractIdsFromUrl(job.jobLink)
      const crossHit =
        (qId.length >= 4 && jLinkIds.has(qId)) ||
        (jId.length >= 4 && qLinkIds.has(jId)) ||
        [...qLinkIds].some((id) => jLinkIds.has(id))
      if (crossHit) reasons.push('idInLink')
    }
    if (qCompany && qRole && normalizeText(job.company) === qCompany && normalizeText(job.role) === qRole) {
      reasons.push('companyRole')
    }
    if (reasons.length) results.push({ job, reasons })
  }

  const rank = ({ reasons }) => (reasons.includes('link') || reasons.includes('jobId') ? 0 : isStrongMatch(reasons) ? 1 : 2)
  return results.sort((a, b) => rank(a) - rank(b))
}

/** Decide whether quick-check input is a link or a job ID. */
export function parseLookup(input) {
  const s = String(input ?? '').trim()
  if (!s) return null
  const looksLikeUrl = /^https?:\/\//i.test(s) || /^www\./i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*$/i.test(s)
  return looksLikeUrl ? { jobLink: s } : { jobId: s }
}
