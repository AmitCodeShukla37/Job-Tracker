import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_STATUSES } from './constants.js'
import {
  activityDate,
  applicationRows,
  companiesApplied,
  computeProfile,
  filterApplications,
  percentLabel,
  profileKpis,
  referralContacts,
  referralState,
  safeUrl,
  statusBreakdown,
  weeklyCounts,
} from './profileStats.js'

// Dates are built from local parts (noon on that day, wherever the tests run), so the results
// don't depend on the machine's timezone. noon(): an ISO createdAt; localNoon(): a "now".
const localNoon = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}
const noon = (ymd) => localNoon(ymd).toISOString()

let seq = 0
const job = (fields = {}) => ({
  id: `j${++seq}`,
  company: 'Acme',
  role: 'SDE',
  jobId: '',
  jobLink: '',
  location: '',
  source: '',
  status: 'directly-applied',
  appliedOn: '',
  referrer: '',
  referrerLinkedIn: '',
  createdAt: noon('2026-11-01'),
  updatedAt: noon('2026-11-01'),
  ...fields,
})

const PRIYA = 'https://www.linkedin.com/in/priya-sharma-1a2b3c'
const statusById = new Map(DEFAULT_STATUSES.map((s) => [s.id, s]))

test('a new account: zeros, empty lists and twelve empty weeks (and junk input is ignored)', () => {
  for (const [jobs, statuses] of [[[], []], [undefined, undefined], [[null, 'x', 42], [null]]]) {
    const p = computeProfile(jobs, statuses, { now: localNoon('2026-11-19') })
    assert.deepEqual(p.kpis, {
      total: 0,
      active: 0,
      rejected: 0,
      reachedOa: 0,
      withReferral: 0,
      appliedThisMonth: 0,
      companies: 0,
      referralAsks: 0,
      referralGot: 0,
      referralWaiting: 0,
    })
    assert.equal(p.weeks.length, 12)
    assert.ok(p.weeks.every((w) => w.count === 0))
    assert.deepEqual(p.breakdown, [])
    assert.deepEqual(p.contacts, [])
    assert.deepEqual(p.companies, [])
    assert.deepEqual(p.applications, [])
    assert.equal(p.referralFlow, false)
  }
  // Statuses with no jobs yet are still listed, at zero.
  const fresh = computeProfile([], DEFAULT_STATUSES)
  assert.deepEqual(fresh.breakdown.map((r) => r.count), DEFAULT_STATUSES.map(() => 0))
  assert.equal(fresh.referralFlow, true)
})

test('weekly buckets: twelve Monday-to-Sunday weeks, the last one being this week', () => {
  const weeks = weeklyCounts(
    [
      job({ appliedOn: '2026-11-16' }), // Monday of this week
      job({ appliedOn: '2026-11-19' }), // today (a Thursday)
      job({ appliedOn: '2026-11-15' }), // Sunday of last week
      job({ appliedOn: '2026-08-31' }), // first day of the window
      job({ appliedOn: '2026-08-30' }), // the day before: outside
      job({ appliedOn: '2026-11-23' }), // next week: outside
      job({ appliedOn: '', createdAt: noon('2026-11-10') }), // no applied date: the day it was added
      job({ appliedOn: '2026-02-30', createdAt: noon('2026-11-11') }), // not a real date: the day added
      job({ appliedOn: '', createdAt: 'not a date' }), // no usable date: not counted
    ],
    { now: localNoon('2026-11-19') },
  )
  assert.equal(weeks.length, 12)
  assert.deepEqual(weeks[0], { start: '2026-08-31', end: '2026-09-06', count: 1 })
  assert.deepEqual(weeks[10], { start: '2026-11-09', end: '2026-11-15', count: 3 })
  assert.deepEqual(weeks[11], { start: '2026-11-16', end: '2026-11-22', count: 2 })
  assert.equal(weeks.reduce((n, w) => n + w.count, 0), 6)
  for (const w of weeks) assert.equal(new Date(`${w.start}T00:00:00Z`).getUTCDay(), 1, `${w.start} is a Monday`)
})

test('weekly buckets across a year boundary', () => {
  const weeks = weeklyCounts(
    [
      job({ appliedOn: '2025-12-29' }),
      job({ appliedOn: '2025-12-31' }),
      job({ appliedOn: '2026-01-01' }),
      job({ appliedOn: '2026-01-04' }),
      job({ appliedOn: '2026-01-05' }),
      job({ appliedOn: '2025-10-20' }),
      job({ appliedOn: '2025-10-19' }), // a day before the window
    ],
    { now: localNoon('2026-01-07') }, // a Wednesday
  )
  assert.deepEqual(weeks[0], { start: '2025-10-20', end: '2025-10-26', count: 1 })
  assert.deepEqual(weeks[10], { start: '2025-12-29', end: '2026-01-04', count: 4 })
  assert.deepEqual(weeks[11], { start: '2026-01-05', end: '2026-01-11', count: 1 })
  // On a Sunday, the current week started six days earlier; on a Monday, it starts today.
  assert.equal(weeklyCounts([], { now: localNoon('2026-01-04') }).at(-1).start, '2025-12-29')
  assert.equal(weeklyCounts([], { now: localNoon('2026-01-05') }).at(-1).start, '2026-01-05')
})

test('application date: applied date, else the day it was added', () => {
  assert.equal(activityDate(job({ appliedOn: '2026-03-04' })), '2026-03-04')
  assert.equal(activityDate(job({ appliedOn: '', createdAt: noon('2026-05-06') })), '2026-05-06')
  assert.equal(activityDate(job({ appliedOn: '04/03/2026', createdAt: noon('2026-05-06') })), '2026-05-06')
  assert.equal(activityDate(job({ appliedOn: '', createdAt: '' })), '')
})

test('headline numbers: active, rejected, reached OA and applied this month', () => {
  const jobs = [
    job({ status: 'directly-applied', appliedOn: '2026-11-02', company: 'Acme' }),
    job({ status: 'rejected', appliedOn: '2026-10-30', company: 'acme ' }),
    job({ status: 'accepted-oa', appliedOn: '2026-11-18', company: 'Globex' }),
    // Reached the OA, then rejected: only its history says so.
    job({
      status: 'rejected',
      appliedOn: '2026-09-01',
      company: 'Initech',
      history: [{ status: 'directly-applied' }, { status: 'accepted-oa' }, { status: 'rejected' }],
    }),
    job({ status: 'deleted-status', appliedOn: '', createdAt: noon('2026-11-03'), company: '' }),
  ]
  const now = localNoon('2026-11-19')
  const own = profileKpis(jobs, { now })
  assert.equal(own.total, 5)
  assert.equal(own.rejected, 2)
  assert.equal(own.active, 3) // anything not rejected, unknown statuses included
  assert.equal(own.reachedOa, 2)
  assert.equal(own.appliedThisMonth, 3) // 2 Nov, 18 Nov, and the one added on 3 Nov
  assert.equal(own.companies, 3)
  // Someone else's profile has no status history to go on.
  assert.equal(profileKpis(jobs, { now, useHistory: false }).reachedOa, 1)
  assert.equal(profileKpis(jobs, { now: localNoon('2026-12-01') }).appliedThisMonth, 0)
})

test('referrals: the latest referral status decides; a recorded referrer fills in when none does', () => {
  const state = (fields, options) => referralState(job(fields), options)
  assert.deepEqual(state({ status: 'asked-referral', referrer: 'Priya' }), { asked: true, got: false, waiting: true })
  assert.deepEqual(state({ status: 'got-referral' }), { asked: true, got: true, waiting: false })
  assert.deepEqual(state({ status: 'applied-referral', referrer: 'Priya' }), { asked: true, got: true, waiting: false })
  assert.deepEqual(state({ status: 'no-referral', referrer: 'Priya' }), { asked: true, got: false, waiting: false })
  assert.deepEqual(state({ status: 'directly-applied' }), { asked: false, got: false, waiting: false })

  const viaReferral = [{ status: 'asked-referral' }, { status: 'got-referral' }, { status: 'applied-referral' }, { status: 'accepted-oa' }]
  const direct = [{ status: 'asked-referral' }, { status: 'no-referral' }, { status: 'directly-applied' }, { status: 'rejected' }]
  assert.equal(state({ status: 'accepted-oa', history: viaReferral }).got, true)
  assert.equal(state({ status: 'rejected', referrer: 'Priya', history: direct }).got, false)
  assert.equal(state({ status: 'rejected', referrer: 'Priya', history: direct }).asked, true)

  // Without history (someone else's profile), only the current status and the referrer are known.
  assert.deepEqual(state({ status: 'accepted-oa', referrer: 'Priya', history: direct }, { useHistory: false }), { asked: true, got: true, waiting: false })
  assert.deepEqual(state({ status: 'rejected' }, { useHistory: false }), { asked: false, got: false, waiting: false })
  // Custom statuses say nothing about referrals.
  assert.equal(state({ status: 'custom-interview', referrerLinkedIn: PRIYA }).got, true)

  const k = profileKpis([
    job({ status: 'asked-referral', referrer: 'A' }),
    job({ status: 'got-referral', referrer: 'B' }),
    job({ status: 'applied-referral', referrer: 'C' }),
    job({ status: 'no-referral', referrer: 'D' }),
    job({ status: 'directly-applied' }),
  ])
  assert.deepEqual([k.referralGot, k.referralAsks, k.referralWaiting, k.withReferral], [2, 4, 1, 2])
})

test("status breakdown follows the owner's order and puts unknown statuses last", () => {
  const statuses = [...DEFAULT_STATUSES, { id: 'custom-1', label: 'Interview', color: 'green' }]
  const rows = statusBreakdown(
    [
      job({ status: 'rejected' }),
      job({ status: 'rejected' }),
      job({ status: 'custom-1' }),
      job({ status: 'deleted-status' }),
      job({ status: '' }),
    ],
    statuses,
  )
  assert.deepEqual(rows.map((r) => r.id), [...DEFAULT_STATUSES.map((s) => s.id), 'custom-1', ''])
  assert.equal(rows.find((r) => r.id === 'rejected').count, 2)
  assert.deepEqual(rows.find((r) => r.id === 'custom-1'), { id: 'custom-1', label: 'Interview', color: 'green', count: 1 })
  assert.deepEqual(rows.at(-1), { id: '', label: 'Unknown status', color: '', count: 2, unknown: true })
  assert.equal(rows.reduce((n, r) => n + r.count, 0), 5)
  assert.ok(!statusBreakdown([job({ status: 'rejected' })], statuses).some((r) => r.unknown))
})

test('referral contacts: one row per person, by profile link or else by name', () => {
  const contacts = referralContacts([
    job({ company: 'Acme', referrer: 'Priya Sharma', referrerLinkedIn: PRIYA, appliedOn: '2026-11-01', status: 'got-referral' }),
    // Same profile under another spelling and an untidy link.
    job({
      company: 'Globex',
      referrer: 'Priya S.',
      referrerLinkedIn: 'linkedin.com/in/Priya-Sharma-1a2b3c/?trk=x',
      appliedOn: '2026-11-10',
      status: 'asked-referral',
    }),
    // Name only: the same person as the one linked Priya Sharma.
    job({ company: ' acme ', referrer: '  priya   sharma ', appliedOn: '2026-10-01', status: 'rejected' }),
    job({ company: 'Initech', referrer: 'Rahul', appliedOn: '2026-11-05', status: 'no-referral' }),
    job({ company: 'Umbrella', referrer: 'rahul', appliedOn: '2026-11-06' }),
    job({ company: 'Hooli', referrer: 'Zoe', appliedOn: '2026-09-01' }),
    job({ company: 'Hooli', referrerLinkedIn: 'linkedin.com/in/anil-kumar-42', appliedOn: '2026-09-02' }),
    job({ company: 'Nobody', referrer: '' }),
  ])
  assert.deepEqual(
    contacts.map((c) => [c.label, c.count]),
    [['Priya S.', 3], ['rahul', 2], ['Anil Kumar', 1], ['Zoe', 1]],
  )
  const [priya, rahul, anil] = contacts
  assert.equal(priya.url.toLowerCase(), PRIYA)
  assert.equal(priya.referrer.isProfile, true)
  assert.deepEqual(priya.companies, ['Globex', 'Acme'])
  assert.equal(priya.latestStatus, 'asked-referral')
  assert.equal(priya.latestDate, '2026-11-10')
  assert.deepEqual(rahul.companies, ['Umbrella', 'Initech'])
  assert.equal(rahul.url, '')
  assert.equal(anil.name, '') // only a link was given; the label comes from it
  assert.equal(anil.url, 'https://www.linkedin.com/in/anil-kumar-42')
})

test('referral contacts: people who share a name but have different links stay apart', () => {
  const contacts = referralContacts([
    job({ referrer: 'Rahul Verma', referrerLinkedIn: 'linkedin.com/in/rahul-verma-111' }),
    job({ referrer: 'Rahul Verma', referrerLinkedIn: 'linkedin.com/in/rahul-verma-222' }),
    job({ referrer: 'Rahul Verma' }), // which one? unknown, so a row of its own
  ])
  assert.equal(contacts.length, 3)
  assert.ok(contacts.every((c) => c.count === 1 && c.label === 'Rahul Verma'))
})

test('unsafe links are dropped', () => {
  for (const raw of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(document.cookie)',
    'javascript:alert(1)//example.com',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'mailto:someone@example.com',
    'ftp://example.com/file',
    'https://',
    'https://user:pass@example.com/',
    'not a link',
    '',
    undefined,
  ]) {
    assert.equal(safeUrl(raw), '', String(raw))
  }
  assert.equal(safeUrl('https://careers.acme.com/jobs/1'), 'https://careers.acme.com/jobs/1')
  assert.equal(safeUrl(' careers.acme.com/jobs/1 '), 'https://careers.acme.com/jobs/1')
  assert.equal(safeUrl('HTTP://example.com'), 'HTTP://example.com')

  const rows = applicationRows([
    job({ id: 'bad', jobLink: 'javascript:alert(1)', appliedOn: '2026-11-02' }),
    job({ id: 'good', jobLink: 'linkedin.com/jobs/view/123', appliedOn: '2026-11-01' }),
  ])
  assert.deepEqual(rows.map((r) => [r.id, r.link]), [['bad', ''], ['good', 'https://linkedin.com/jobs/view/123']])

  const [contact] = referralContacts([job({ referrer: 'Mallory', referrerLinkedIn: 'javascript:alert(document.cookie)' })])
  assert.equal(contact.url, '')
  assert.equal(contact.referrer.url, '')
  assert.equal(contact.label, 'Mallory')
  // Nothing but an unsafe link: shown as text, never linked.
  const [bare] = referralContacts([job({ referrerLinkedIn: 'javascript:alert(1)' })])
  assert.equal(bare.url, '')
  assert.equal(bare.referrer.url, '')
})

test('companies: case- and spacing-insensitive, most recent activity first', () => {
  const companies = companiesApplied([
    job({ company: 'Acme', role: 'SDE', appliedOn: '2026-09-01', status: 'rejected' }),
    job({ company: ' ACME ', role: 'sde', appliedOn: '2026-11-02', status: 'accepted-oa' }),
    job({ company: 'acme', role: 'SDE II', appliedOn: '', createdAt: noon('2026-10-15') }),
    job({ company: 'Globex', role: 'Data Engineer', appliedOn: '2026-11-10', status: 'asked-referral' }),
    job({ company: 'Old  Corp', role: '', appliedOn: '', createdAt: noon('2026-08-20') }),
    job({ company: '', role: 'Mystery', appliedOn: '2026-08-01' }),
  ])
  assert.deepEqual(
    companies.map((c) => [c.name, c.count]),
    [['Globex', 1], ['ACME', 3], ['Old Corp', 1], ['', 1]],
  )
  assert.deepEqual(companies[1], {
    key: 'acme',
    name: 'ACME',
    count: 3,
    roles: ['sde', 'SDE II'],
    lastApplied: '2026-11-02',
    lastActivity: '2026-11-02',
    latestStatus: 'accepted-oa',
  })
  assert.equal(companies[2].lastApplied, '') // never given a "Date applied"
  assert.deepEqual(companies[2].roles, [])
})

test('previous applications: newest first by applied date, else the day added; no notes or history', () => {
  const rows = applicationRows([
    job({ id: 'a', appliedOn: '2026-11-01', notes: 'private', history: [{ status: 'directly-applied' }] }),
    job({ id: 'b', appliedOn: '', createdAt: noon('2026-11-05') }),
    job({ id: 'c', appliedOn: '2026-11-05', createdAt: noon('2026-11-06') }),
    job({ id: 'd', appliedOn: '2026-10-01' }),
    job({ id: 'e', appliedOn: '', createdAt: '' }),
  ])
  assert.deepEqual(rows.map((r) => r.id), ['c', 'b', 'a', 'd', 'e'])
  assert.equal(rows[1].appliedOn, '')
  assert.equal(rows[1].date, '2026-11-05')
  for (const row of rows) {
    assert.ok(!('notes' in row) && !('history' in row))
    assert.ok(!Object.values(row).includes('private'))
  }
})

test('filtering applications matches company, role, status and referrer, never notes', () => {
  const rows = applicationRows([
    job({ company: 'Acme', role: 'SDE', status: 'rejected', notes: 'zebra' }),
    job({ company: 'Globex', role: 'Designer', status: 'accepted-oa', referrer: 'Priya Sharma' }),
    job({ company: 'Initech', role: 'Analyst', status: 'deleted-status' }),
  ])
  const companies = (q) => filterApplications(rows, q, statusById).map((r) => r.company)
  assert.deepEqual(companies('globex'), ['Globex'])
  assert.deepEqual(companies('REJECT'), ['Acme'])
  assert.deepEqual(companies('priya'), ['Globex'])
  assert.deepEqual(companies('unknown status'), ['Initech'])
  assert.deepEqual(companies('zebra'), [])
  assert.equal(filterApplications(rows, '   ', statusById), rows)
})

test('percent labels', () => {
  assert.equal(percentLabel(12, 37), '32%')
  assert.equal(percentLabel(0, 37), '0%')
  assert.equal(percentLabel(37, 37), '100%')
  assert.equal(percentLabel(1, 400), '<1%')
  assert.equal(percentLabel(399, 400), '>99%')
  assert.equal(percentLabel(0, 0), '')
  assert.equal(percentLabel(3, 0), '')
})
