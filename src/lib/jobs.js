import { newId } from './constants.js'
import { cleanLinkedIn, getReferrer } from './referrer.js'

export const JOB_FIELDS = [
  'company', 'role', 'jobId', 'jobLink', 'location', 'source', 'referrer', 'referrerLinkedIn', 'notes', 'appliedOn', 'status',
]

const EMPTY_JOB = {
  company: '', role: '', jobId: '', jobLink: '', location: '', source: '', referrer: '', referrerLinkedIn: '', notes: '', appliedOn: '',
}

const str = (v) => (v == null ? '' : String(v).trim())

// Longest text each job field may hold (characters). The server refuses longer values before doing
// anything else with them, so nothing oversized is stored or sent to followers' browsers; the job form
// stops at the same limits.
export const FIELD_MAX = {
  company: 300, role: 300, jobId: 300, location: 300, source: 300, referrer: 300, status: 200, appliedOn: 40,
  jobLink: 2048, referrerLinkedIn: 2048, notes: 20000,
}
export const HISTORY_MAX = 1000 // status changes kept per job
export const STATUS_LABEL_MAX = 100

const FIELD_NAMES = {
  company: 'company', role: 'role', jobId: 'job ID', jobLink: 'job link', location: 'location', source: 'source',
  referrer: '"Referred by" name', referrerLinkedIn: 'LinkedIn link', notes: 'notes', appliedOn: 'date applied',
  status: 'status', history: 'status history',
}

/** Why a job as received can't be stored because something in it is too long, or null. */
export function oversizedJobProblem(raw) {
  if (!raw || typeof raw !== 'object') return null
  for (const [field, max] of Object.entries(FIELD_MAX)) {
    if (String(raw[field] ?? '').length > max) return `A job's ${FIELD_NAMES[field]} is too long (at most ${max.toLocaleString('en')} characters).`
  }
  const history = Array.isArray(raw.history) ? raw.history : []
  const tooLongEntry = (h) => h && typeof h === 'object' && ['status', 'label', 'at'].some((k) => String(h[k] ?? '').length > 200)
  if (history.length > HISTORY_MAX || history.some(tooLongEntry)) return `A job's ${FIELD_NAMES.history} is too long.`
  return null
}

/** Add https:// to links pasted without a scheme ("linkedin.com/jobs/view/1"). */
export function cleanLink(raw) {
  const s = str(raw)
  if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s
  return /^[^\s/]+\.[^\s/]+/.test(s) ? `https://${s}` : s
}

/** Today as YYYY-MM-DD in the viewer's timezone. */
export function today() {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 10)
}

export function emptyForm(statuses) {
  return { ...EMPTY_JOB, appliedOn: today(), status: statuses[0]?.id || '' }
}

export function formFromJob(job) {
  const form = {}
  for (const k of JOB_FIELDS) form[k] = job[k] ?? ''
  // Older entries kept the referrer's name and LinkedIn link in one field; edit them as two.
  const { name, url } = getReferrer(job)
  form.referrer = name
  form.referrerLinkedIn = url
  return form
}

function cleanFields(fields) {
  const out = {}
  for (const k of JOB_FIELDS) if (k in fields) out[k] = k === 'notes' ? String(fields[k] ?? '') : str(fields[k])
  if ('jobLink' in out) out.jobLink = cleanLink(out.jobLink)
  if ('referrerLinkedIn' in out) out.referrerLinkedIn = cleanLinkedIn(out.referrerLinkedIn)
  return out
}

const historyEntry = (statusId, statusById, at) => ({
  status: statusId,
  label: statusById.get(statusId)?.label || '',
  at,
})

export function createJob(fields, statusById, now = new Date().toISOString()) {
  const clean = cleanFields(fields)
  return {
    id: newId(),
    ...EMPTY_JOB,
    ...clean,
    history: [historyEntry(clean.status, statusById, now)],
    createdAt: now,
    updatedAt: now,
  }
}

export function editJob(job, fields, statusById, now = new Date().toISOString()) {
  const clean = cleanFields(fields)
  const next = { ...job, ...clean, updatedAt: now }
  if (clean.status && clean.status !== job.status) {
    next.history = [...(job.history || []), historyEntry(clean.status, statusById, now)]
  }
  return next
}

export function withStatus(job, statusId, statusById, now) {
  return editJob(job, { status: statusId }, statusById, now)
}

/** Make an imported job safe to store: known fields only, all strings. */
export function sanitizeJob(raw) {
  if (!raw || typeof raw !== 'object') return null
  const now = new Date().toISOString()
  const id = str(raw.id)
  const job = { id: id && id.length <= 200 ? id : newId() }
  for (const k of JOB_FIELDS) job[k] = k === 'notes' ? String(raw[k] ?? '') : str(raw[k])
  job.jobLink = cleanLink(job.jobLink)
  job.referrerLinkedIn = cleanLinkedIn(job.referrerLinkedIn)
  job.history = Array.isArray(raw.history)
    ? raw.history
        .filter((h) => h && typeof h === 'object')
        .map((h) => ({ status: str(h.status), label: str(h.label), at: str(h.at) || now }))
    : []
  job.createdAt = str(raw.createdAt) || now
  job.updatedAt = str(raw.updatedAt) || job.createdAt
  if (!job.company && !job.role && !job.jobId && !job.jobLink) return null
  return job
}

export function sanitizeStatus(raw) {
  if (!raw || typeof raw !== 'object') return null
  const label = str(raw.label)
  if (!label) return null
  return { id: str(raw.id) || newId(), label, color: str(raw.color) || 'blue' }
}

export function countByStatus(jobs) {
  const counts = new Map()
  for (const j of jobs) counts.set(j.status, (counts.get(j.status) || 0) + 1)
  return counts
}
