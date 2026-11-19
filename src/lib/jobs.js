import { newId } from './constants.js'
import { cleanLinkedIn, getReferrer } from './referrer.js'

export const JOB_FIELDS = [
  'company', 'role', 'jobId', 'jobLink', 'location', 'source', 'referrer', 'referrerLinkedIn', 'notes', 'appliedOn', 'status',
]

const EMPTY_JOB = {
  company: '', role: '', jobId: '', jobLink: '', location: '', source: '', referrer: '', referrerLinkedIn: '', notes: '', appliedOn: '',
}

const str = (v) => (v == null ? '' : String(v).trim())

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
