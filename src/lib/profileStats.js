// Everything the profile overview shows, computed from a list of jobs and the owner's statuses.
// Pure functions (no React, no DOM), so they run under `node --test`.
//
// Dates: an application's date is its "Date applied" (appliedOn, 'YYYY-MM-DD'), or else the day it
// was added (createdAt, in the viewer's timezone). Weeks run Monday to Sunday.

import { cleanLink, countByStatus } from './jobs.js'
import { getReferrer, personKey, referrerLabel } from './referrer.js'

// Default status ids with a fixed meaning. Users can rename these statuses or add their own;
// custom statuses never count towards the referral or OA numbers.
const REJECTED = 'rejected'
const ACCEPTED_OA = 'accepted-oa'
const ASKED_REFERRAL = 'asked-referral'
/** Statuses that mean a referral was asked for (whatever came of it). */
const REFERRAL_ASKED = new Set([ASKED_REFERRAL, 'got-referral', 'no-referral', 'applied-referral'])
/** Statuses that settle "did this application have a referral?": yes ... */
const REFERRAL_YES = new Set(['got-referral', 'applied-referral'])
/** ... or not (yet). */
const REFERRAL_NO = new Set(['directly-applied', ASKED_REFERRAL, 'no-referral'])

const DAY_MS = 24 * 60 * 60 * 1000
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/

const str = (v) => (v == null ? '' : String(v).trim())
const byText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })

/** Days since 1970-01-01 for a real 'YYYY-MM-DD' date; NaN for anything else (e.g. '2026-02-30'). */
export function dayNumber(ymd) {
  const m = YMD.exec(str(ymd))
  if (!m) return NaN
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = Date.UTC(y, mo - 1, d)
  const back = new Date(t)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return NaN
  return t / DAY_MS
}

const ymdFromDay = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10)
const isYmd = (value) => !Number.isNaN(dayNumber(value))

/** A Date (or anything Date accepts) as 'YYYY-MM-DD' in the viewer's timezone; '' if invalid. */
export function localYmd(date) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** When an application happened: its applied date, else the day it was added. '' if neither is known. */
export function activityDate(job) {
  const applied = str(job?.appliedOn)
  if (isYmd(applied)) return applied
  const added = str(job?.createdAt) && localYmd(str(job.createdAt))
  return isYmd(added) ? added : ''
}

/**
 * A link that is safe to render as <a href>: http(s) only, with "https://" added to links pasted
 * without one. Anything else (javascript:, data:, credentials in the URL, unparseable text) gives ''.
 */
export function safeUrl(raw) {
  const s = cleanLink(raw)
  if (!/^https?:\/\//i.test(s)) return ''
  try {
    const u = new URL(s)
    return /^https?:$/.test(u.protocol) && u.hostname && !u.username && !u.password ? s : ''
  } catch {
    return ''
  }
}

/** "32%" for 12 of 37, "<1%" / ">99%" near the ends, '' when there is nothing to divide by. */
export function percentLabel(n, total) {
  if (!total) return ''
  if (!n) return '0%'
  const p = (n / total) * 100
  if (p < 1) return '<1%'
  if (p > 99 && n < total) return '>99%'
  return `${Math.round(p)}%`
}

const compareEntries = (a, b) =>
  b.date.localeCompare(a.date) ||
  str(b.job.createdAt).localeCompare(str(a.job.createdAt)) ||
  str(a.job.id).localeCompare(str(b.job.id))

/** [{ job, date }], newest first: by applied date (else the day added), then by when it was added. */
function newestFirst(jobs) {
  return jobs.map((job) => ({ job, date: activityDate(job) })).sort(compareEntries)
}

/** Distinct non-empty values (case- and spacing-insensitive), keeping the first spelling seen. */
function distinct(values) {
  const seen = new Map()
  for (const value of values) {
    const text = str(value)
    const key = personKey(text)
    if (key && !seen.has(key)) seen.set(key, text)
  }
  return [...seen.values()]
}

/** The statuses a job has been in, oldest first (its current status last). */
function statusTrail(job, useHistory) {
  const trail = useHistory && Array.isArray(job.history) ? job.history.map((h) => str(h?.status)) : []
  trail.push(str(job.status))
  return trail.filter(Boolean)
}

/**
 * Where an application stands with referrals.
 *  asked:   a referral was asked for: it is or was in a referral status, or a referrer is recorded
 *           ("Referred by" holds who referred you, or who you asked).
 *  got:     the latest of its referral-related statuses says it has one ("Got referral",
 *           "Applied with referral"); "Directly applied", "Asked for referral" and "Nobody gave
 *           referral" say it hasn't. When no status says either way (it went straight to "Accepted
 *           for OA", or only custom statuses were used), a recorded referrer counts as a referral.
 *  waiting: its status is "Asked for referral".
 * useHistory: false on someone else's profile, whose jobs come without status history.
 */
export function referralState(job, { useHistory = true } = {}) {
  const trail = statusTrail(job, useHistory)
  const hasReferrer = Boolean(referrerLabel(getReferrer(job)))
  let settled = ''
  for (const s of trail) if (REFERRAL_YES.has(s) || REFERRAL_NO.has(s)) settled = s
  return {
    asked: hasReferrer || trail.some((s) => REFERRAL_ASKED.has(s)),
    got: settled ? REFERRAL_YES.has(settled) : hasReferrer,
    waiting: str(job.status) === ASKED_REFERRAL,
  }
}

/**
 * The headline numbers.
 *  active:           not rejected (status other than "rejected", including unknown statuses)
 *  reachedOa:        "Accepted for OA" now or, when history is available, at any point
 *  withReferral:     referralState().got
 *  appliedThisMonth: application date (applied, else added) in the current calendar month
 *  companies:        distinct companies
 *  referralAsks / referralGot / referralWaiting: for "x of y referral asks got a referral"
 */
export function profileKpis(jobs, { now = new Date(), useHistory = true } = {}) {
  const month = localYmd(now).slice(0, 7)
  const companies = new Set()
  const k = {
    total: jobs.length,
    active: 0,
    rejected: 0,
    reachedOa: 0,
    withReferral: 0,
    appliedThisMonth: 0,
    companies: 0,
    referralAsks: 0,
    referralGot: 0,
    referralWaiting: 0,
  }
  for (const job of jobs) {
    if (str(job.status) === REJECTED) k.rejected++
    else k.active++
    if (statusTrail(job, useHistory).includes(ACCEPTED_OA)) k.reachedOa++
    const referral = referralState(job, { useHistory })
    if (referral.got) k.withReferral++
    if (referral.asked) {
      k.referralAsks++
      if (referral.got) k.referralGot++
      if (referral.waiting) k.referralWaiting++
    }
    if (month && activityDate(job).startsWith(`${month}-`)) k.appliedThisMonth++
    const company = personKey(job.company)
    if (company) companies.add(company)
  }
  k.companies = companies.size
  return k
}

/**
 * Applications per week for the last `weeks` weeks (Monday to Sunday), oldest first; the last one
 * is the current week. [{ start, end, count }] with start/end as 'YYYY-MM-DD'. Applications with no
 * usable date, or dated outside the window, are not counted.
 */
export function weeklyCounts(jobs, { now = new Date(), weeks = 12 } = {}) {
  const today = dayNumber(localYmd(now))
  if (Number.isNaN(today) || weeks < 1) return []
  const monday = today - ((new Date(today * DAY_MS).getUTCDay() + 6) % 7)
  const first = monday - (weeks - 1) * 7
  const out = Array.from({ length: weeks }, (_, i) => ({
    start: ymdFromDay(first + i * 7),
    end: ymdFromDay(first + i * 7 + 6),
    count: 0,
  }))
  for (const job of jobs) {
    const day = dayNumber(activityDate(job))
    if (Number.isNaN(day)) continue
    const i = Math.floor((day - first) / 7)
    if (i >= 0 && i < weeks) out[i].count++
  }
  return out
}

/**
 * Applications per status, in the owner's order (statuses with none included), then one
 * "Unknown status" row for jobs whose status isn't in the list (e.g. deleted), if there are any.
 * [{ id, label, color, count }] (+ unknown: true on that last row).
 */
export function statusBreakdown(jobs, statuses) {
  const counts = countByStatus(jobs)
  const known = new Set()
  const rows = []
  for (const s of statuses) {
    if (known.has(s.id)) continue
    known.add(s.id)
    rows.push({ id: s.id, label: str(s.label) || 'Untitled status', color: s.color, count: counts.get(s.id) || 0 })
  }
  let unknown = 0
  for (const [id, n] of counts) if (!known.has(id)) unknown += n
  if (unknown) rows.push({ id: '', label: 'Unknown status', color: '', count: unknown, unknown: true })
  return rows
}

/**
 * The people asked for referrals, one row each: grouped by their (normalised, http(s)) LinkedIn or
 * other profile link when there is one, otherwise by name (case- and spacing-insensitive). Someone
 * recorded by name only joins the linked person of the same name, if exactly one has that name.
 * Sorted by number of applications, then name.
 * [{ key, name, label, url, referrer, count, companies, latestStatus, latestDate }]
 *  name: the name typed most recently ('' if only a link was given); label: what to show
 *  referrer: { name, url, isLinkedIn, isProfile } for <ReferrerLink>; url is '' unless safe
 *  companies: asked about, most recent first; latestStatus: status of their most recent application
 */
export function referralContacts(jobs) {
  const linked = new Map()
  const named = new Map()
  for (const entry of newestFirst(jobs)) {
    const r = getReferrer(entry.job)
    const label = referrerLabel(r)
    if (!label) continue
    const url = safeUrl(r.url)
    const nameKey = personKey(r.name)
    const groups = url ? linked : named
    const key = url ? `link:${r.isLinkedIn ? url.toLowerCase() : url}` : `name:${nameKey || personKey(label)}`
    let group = groups.get(key)
    if (!group) {
      group = { key, url, isLinkedIn: Boolean(url) && r.isLinkedIn, isProfile: Boolean(url) && r.isProfile, label, nameKey, names: new Set(), entries: [] }
      groups.set(key, group)
    }
    if (nameKey) group.names.add(nameKey)
    group.entries.push(entry)
  }

  const linkedByName = new Map()
  for (const group of linked.values()) {
    for (const name of group.names) linkedByName.set(name, [...(linkedByName.get(name) || []), group])
  }
  const people = [...linked.values()]
  for (const group of named.values()) {
    const owners = (group.nameKey && linkedByName.get(group.nameKey)) || []
    if (owners.length === 1) owners[0].entries.push(...group.entries)
    else people.push(group)
  }

  return people
    .map((group) => {
      const entries = group.entries.sort(compareEntries)
      const name = entries.map((e) => getReferrer(e.job).name).find(Boolean) || ''
      // Without a name or a safe link, show what was typed (as text, never as a link).
      const referrer = { name: name || (group.url ? '' : group.label), url: group.url, isLinkedIn: group.isLinkedIn, isProfile: group.isProfile }
      return {
        key: group.key,
        name,
        label: referrerLabel(referrer),
        url: group.url,
        referrer,
        count: entries.length,
        companies: distinct(entries.map((e) => e.job.company)),
        latestStatus: str(entries[0].job.status),
        latestDate: entries[0].date,
      }
    })
    .sort((a, b) => b.count - a.count || byText(a.label, b.label) || a.key.localeCompare(b.key))
}

/**
 * One row per company (case- and spacing-insensitive), most recent activity first (the newest
 * application's date: applied, else added). Applications without a company share one row (name '').
 * [{ key, name, count, roles, lastApplied, lastActivity, latestStatus }]
 *  lastApplied: the latest "Date applied" ('' if none was given); latestStatus: of the newest one
 */
export function companiesApplied(jobs) {
  const groups = new Map()
  for (const entry of newestFirst(jobs)) {
    const name = str(entry.job.company).replace(/\s+/g, ' ')
    const key = personKey(name)
    if (!groups.has(key)) groups.set(key, { key, name, entries: [] })
    groups.get(key).entries.push(entry)
  }
  // Groups were created in newest-first order, so they are already sorted by most recent activity.
  return [...groups.values()].map(({ key, name, entries }) => ({
    key,
    name,
    count: entries.length,
    roles: distinct(entries.map((e) => e.job.role)),
    lastApplied: entries.map((e) => str(e.job.appliedOn)).filter(isYmd).sort().pop() || '',
    lastActivity: entries[0].date,
    latestStatus: str(entries[0].job.status),
  }))
}

/**
 * Every application, newest first, with only what the list shows (never notes or history).
 * [{ id, company, role, status, appliedOn, date, link, jobId, location, source, referrer }]
 *  date: applied, else the day added; link: the job posting, '' unless it is a safe http(s) link
 */
export function applicationRows(jobs) {
  return newestFirst(jobs).map(({ job, date }) => ({
    id: str(job.id),
    company: str(job.company),
    role: str(job.role),
    status: str(job.status),
    appliedOn: isYmd(job.appliedOn) ? str(job.appliedOn) : '',
    date,
    link: safeUrl(job.jobLink),
    jobId: str(job.jobId),
    location: str(job.location),
    source: str(job.source),
    referrer: referrerLabel(getReferrer(job)),
  }))
}

/** Rows from applicationRows() whose company, role, job ID, location, source, referrer or status label contain the query. */
export function filterApplications(rows, query, statusById = new Map()) {
  const q = str(query).toLocaleLowerCase()
  if (!q) return rows
  return rows.filter((row) =>
    [row.company, row.role, row.jobId, row.location, row.source, row.referrer, statusById.get(row.status)?.label || 'Unknown status'].some(
      (value) => String(value || '').toLocaleLowerCase().includes(q),
    ),
  )
}

/**
 * Everything the profile overview needs, in one pass over the data.
 * useHistory: false on someone else's profile (their jobs come without status history).
 * referralFlow: the owner still has the default "Asked for referral" status, so "x of y referral
 * asks got a referral" means something.
 */
export function computeProfile(jobs, statuses, { now = new Date(), useHistory = true } = {}) {
  const list = (Array.isArray(jobs) ? jobs : []).filter((j) => j && typeof j === 'object')
  const statusList = (Array.isArray(statuses) ? statuses : []).filter((s) => s && typeof s === 'object')
  return {
    kpis: profileKpis(list, { now, useHistory }),
    referralFlow: statusList.some((s) => s.id === ASKED_REFERRAL),
    weeks: weeklyCounts(list, { now }),
    breakdown: statusBreakdown(list, statusList),
    contacts: referralContacts(list),
    companies: companiesApplied(list),
    applications: applicationRows(list),
  }
}
