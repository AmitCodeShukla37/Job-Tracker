// The API for your own scripts (/api/v1, with an API key): what a script may send for a job, how it names a
// status, and which job counts as one you already track. The routes are in app.js.
import { JOB_FIELDS, createJob, oversizedJobProblem } from '../src/lib/jobs.js'
import { MATCH_REASONS, findMatches, isStrongMatch } from '../src/lib/match.js'

export const API_KEY_PREFIX = 'rb_'
/** "rb_" and 32 random bytes in base64url. */
export const API_KEY_FORMAT = /^rb_[A-Za-z0-9_-]{43}$/
export const API_KEY_DAYS = [30, 90, 365] // or null: never expires
export const API_KEYS_MAX = 10 // per person, expired ones included until deleted
export const API_KEY_NAME_MAX = 60
export const API_BATCH_MAX = 50 // jobs added in one request
export const ON_DUPLICATE = ['skip', 'update', 'add']

const IDENTITY_FIELDS = ['company', 'role', 'jobId', 'jobLink']
const DATE = /^\d{4}-\d{2}-\d{2}$/
const fold = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase()

/** The status a script means, by its id or its label (any letter case): the status, or null. */
export function resolveStatus(statuses, value) {
  const wanted = String(value ?? '').trim()
  if (!wanted) return null
  return statuses.find((s) => s.id === wanted) || statuses.find((s) => fold(s.label) === fold(wanted)) || null
}

export const unknownStatusProblem = (value, statuses) =>
  `There's no status "${String(value).trim().slice(0, 100)}". Your statuses: ${statuses.map((s) => s.label).join(', ')}.`

const isRealDate = (s) => DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s

/**
 * The job fields a script sent, checked: { fields } (only the fields it sent, status as an id), or { problem }.
 * partial: an update, where any subset of fields may be sent; otherwise a new job, which needs a company, role,
 * job ID or link.
 */
export function readJobFields(raw, statuses, { partial = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problem: 'Send a job as a JSON object.' }
  const unknown = Object.keys(raw).filter((k) => !JOB_FIELDS.includes(k))
  if (unknown.length) {
    return { problem: `Unknown field "${unknown[0].slice(0, 50)}". A job's fields are: ${JOB_FIELDS.join(', ')}.` }
  }
  const fields = {}
  for (const k of JOB_FIELDS) {
    if (!(k in raw)) continue
    const v = raw[k]
    if (v === null) fields[k] = ''
    else if (typeof v === 'string') fields[k] = v
    else if (typeof v === 'number' && Number.isFinite(v)) fields[k] = String(v)
    else return { problem: `"${k}" must be text.` }
  }
  const tooLong = oversizedJobProblem(fields)
  if (tooLong) return { problem: tooLong }

  if ('appliedOn' in fields) {
    fields.appliedOn = fields.appliedOn.trim()
    if (fields.appliedOn && !isRealDate(fields.appliedOn)) return { problem: '"appliedOn" must be a date like 2026-12-17.' }
  }
  if ('status' in fields) {
    if (!fields.status.trim()) {
      if (partial) return { problem: '"status" can\'t be empty.' }
      delete fields.status // a new job gets your first status
    } else {
      const status = resolveStatus(statuses, fields.status)
      if (!status) return { problem: unknownStatusProblem(fields.status, statuses) }
      fields.status = status.id
    }
  }
  if (!partial && !IDENTITY_FIELDS.some((k) => String(fields[k] ?? '').trim())) {
    return { problem: 'A job needs a company, role, jobId or jobLink.' }
  }
  return { fields }
}

/** A new job from checked fields, with what the app's form fills in: your first status, applied today (UTC). */
export function newJobFrom(fields, statuses, statusById, at) {
  return createJob({ status: statuses[0]?.id || '', appliedOn: at.slice(0, 10), ...fields }, statusById, at)
}

const identified = (job) => Boolean(String(job.jobLink ?? '').trim() || String(job.jobId ?? '').trim())

/**
 * The job you already track that `job` repeats: { job, matchedBy: ['Same job link', ...] }, or null. The same
 * link or job ID (also a job ID found in a link) always counts; the same company and role only when one of the
 * two has no link or job ID that could tell them apart (two postings for the same role are two jobs).
 */
export function findDuplicate(jobs, job) {
  const hit = findMatches(jobs, job).find(({ job: other, reasons }) => isStrongMatch(reasons) || !identified(job) || !identified(other))
  return hit ? { job: hit.job, matchedBy: hit.reasons.map((r) => MATCH_REASONS[r]) } : null
}

/** Every job that looks like `query` ({ jobLink, jobId, company, role }), strongest first, for the "already applied?" check. */
export const similarJobs = (jobs, query) => findMatches(jobs, query).map(({ job, reasons }) => ({ job, matchedBy: reasons.map((r) => MATCH_REASONS[r]) }))

export const hasIdentity = (job) => IDENTITY_FIELDS.some((k) => String(job[k] ?? '').trim())

/** A job as the API returns it: every field, plus its status's label. */
export function apiJob(job, statusById) {
  const out = { id: job.id }
  for (const k of JOB_FIELDS) out[k] = job[k] ?? ''
  out.statusLabel = statusById.get(job.status)?.label ?? ''
  out.history = Array.isArray(job.history) ? job.history : []
  out.createdAt = job.createdAt
  out.updatedAt = job.updatedAt
  return out
}
