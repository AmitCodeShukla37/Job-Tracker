import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLinkedInUrl, nameFromLinkedIn, cleanLinkedIn, getReferrer, personKey, referrerLabel } from './referrer.js'
import { createJob, editJob, formFromJob, sanitizeJob } from './jobs.js'
import { jobsCsv } from './io.js'

const url = (raw) => normalizeLinkedInUrl(raw).url
const PRIYA = 'https://www.linkedin.com/in/priya-sharma-1a2b3c'

test('LinkedIn profile links are normalised', () => {
  assert.equal(url('https://www.linkedin.com/in/priya-sharma-1a2b3c/'), PRIYA)
  assert.equal(url('linkedin.com/in/priya-sharma-1a2b3c'), PRIYA)
  assert.equal(url('http://in.linkedin.com/in/priya-sharma-1a2b3c?trk=abc#x'), PRIYA)
  assert.equal(
    url('https://www.linkedin.com/in/priya-sharma-1a2b3c?utm_source=share&utm_campaign=share_via&utm_content=profile&utm_medium=android_app'),
    PRIYA,
  )
  assert.equal(url('https://www.linkedin.com/in/priya-sharma-1a2b3c/details/experience/'), PRIYA)
  assert.equal(url('https://www.linkedin.com/mwlite/in/priya-sharma-1a2b3c'), PRIYA)
  assert.equal(url('LinkedIn.com/IN/priya-sharma-1a2b3c'), PRIYA)
})

test('bare handles become profile links', () => {
  assert.equal(url('priya-sharma-1a2b3c'), PRIYA)
  assert.equal(url('@priya-sharma-1a2b3c'), PRIYA)
  assert.equal(url('in/priya-sharma-1a2b3c/'), PRIYA)
  assert.equal(url('josé-garcía'), 'https://www.linkedin.com/in/jos%C3%A9-garc%C3%ADa')
})

test('normalising is idempotent', () => {
  for (const raw of [PRIYA, 'priya', 'https://lnkd.in/abc123', 'https://example.com/people/priya', 'https://www.linkedin.com/company/acme']) {
    const once = url(raw)
    assert.equal(url(once), once, raw)
  }
})

test('profile vs other LinkedIn pages vs other sites', () => {
  assert.deepEqual(normalizeLinkedInUrl(PRIYA), { url: PRIYA, valid: true, isLinkedIn: true, isProfile: true })
  const company = normalizeLinkedInUrl('https://www.linkedin.com/company/acme/?viewAsMember=true')
  assert.deepEqual(company, { url: 'https://www.linkedin.com/company/acme', valid: true, isLinkedIn: true, isProfile: false })
  const job = normalizeLinkedInUrl('https://www.linkedin.com/jobs/view/3912345678')
  assert.equal(job.isProfile, false)
  const other = normalizeLinkedInUrl('https://example.com/people/priya')
  assert.deepEqual(other, { url: 'https://example.com/people/priya', valid: true, isLinkedIn: false, isProfile: false })
})

test('rejects things that are not links', () => {
  for (const raw of ['Priya Sharma', 'javascript:alert(1)', 'data:text/html,hi', 'mailto:p@x.com', 'priya@acme.com', 'https://', 'ftp://linkedin.com/in/x']) {
    assert.equal(normalizeLinkedInUrl(raw).valid, false, raw)
  }
  assert.deepEqual(normalizeLinkedInUrl('   '), { url: '', valid: true, isLinkedIn: false, isProfile: false })
})

test('lookalike hosts are not treated as LinkedIn', () => {
  assert.equal(normalizeLinkedInUrl('https://linkedin.com.evil.example/in/priya').isLinkedIn, false)
  assert.equal(normalizeLinkedInUrl('https://notlinkedin.com/in/priya').isLinkedIn, false)
})

test('nameFromLinkedIn reads a name from the profile slug', () => {
  assert.equal(nameFromLinkedIn(PRIYA), 'Priya Sharma')
  assert.equal(nameFromLinkedIn('linkedin.com/in/rahul-verma-123456789'), 'Rahul Verma')
  assert.equal(nameFromLinkedIn('https://www.linkedin.com/in/jos%C3%A9-garc%C3%ADa'), 'José García')
  assert.equal(nameFromLinkedIn('https://www.linkedin.com/company/acme'), '')
  assert.equal(nameFromLinkedIn('https://example.com/in/priya'), '')
})

test('getReferrer splits older free-text entries', () => {
  const profile = { isLinkedIn: true, isProfile: true }
  assert.deepEqual(getReferrer({ referrer: 'Priya Sharma - https://www.linkedin.com/in/priya-sharma-1a2b3c/' }), {
    name: 'Priya Sharma',
    url: PRIYA,
    ...profile,
  })
  assert.deepEqual(getReferrer({ referrer: 'linkedin.com/in/priya-sharma-1a2b3c.' }), { name: '', url: PRIYA, ...profile })
  assert.deepEqual(getReferrer({ referrer: 'Priya (priya@acme.com)' }), { name: 'Priya (priya@acme.com)', url: '', isLinkedIn: false, isProfile: false })
  assert.deepEqual(getReferrer({ referrer: 'Priya', referrerLinkedIn: PRIYA }), { name: 'Priya', url: PRIYA, ...profile })
  assert.deepEqual(getReferrer({}), { name: '', url: '', isLinkedIn: false, isProfile: false })
})

test('referrerLabel falls back to the profile slug', () => {
  assert.equal(referrerLabel(getReferrer({ referrer: 'Priya', referrerLinkedIn: PRIYA })), 'Priya')
  assert.equal(referrerLabel(getReferrer({ referrerLinkedIn: PRIYA })), 'Priya Sharma')
  assert.equal(referrerLabel(getReferrer({ referrerLinkedIn: 'https://lnkd.in/abc' })), 'LinkedIn profile')
  assert.equal(referrerLabel(getReferrer({ referrerLinkedIn: 'https://www.linkedin.com/company/acme' })), 'LinkedIn page')
  assert.equal(referrerLabel(getReferrer({ referrerLinkedIn: 'https://example.com/people/priya' })), 'https://example.com/people/priya')
  assert.equal(referrerLabel(getReferrer({})), '')
})

test('personKey: same person regardless of case, spacing or script', () => {
  assert.equal(personKey('  Priya   SHARMA '), personKey('priya sharma'))
  assert.notEqual(personKey('प्रिया शर्मा'), personKey('राहुल वर्मा'))
  assert.equal(personKey('प्रिया  शर्मा'), personKey('प्रिया शर्मा'))
})

const statuses = new Map([['s1', { id: 's1', label: 'Applied' }]])

test('jobs store the LinkedIn link in canonical form', () => {
  const job = createJob({ company: 'Acme', role: 'SDE', status: 's1', referrer: ' Priya ', referrerLinkedIn: 'linkedin.com/in/priya-sharma-1a2b3c/?trk=x' }, statuses)
  assert.equal(job.referrer, 'Priya')
  assert.equal(job.referrerLinkedIn, PRIYA)
  const plain = createJob({ company: 'Acme', role: 'SDE', status: 's1' }, statuses)
  assert.equal(plain.referrerLinkedIn, '')
  assert.equal(cleanLinkedIn('not a link'), 'not a link')
})

test('editing an older job saves the split referrer', () => {
  const legacy = { id: 'x', company: 'Acme', role: 'SDE', status: 's1', referrer: 'Priya Sharma | linkedin.com/in/priya-sharma-1a2b3c', history: [] }
  const form = formFromJob(legacy)
  assert.equal(form.referrer, 'Priya Sharma')
  assert.equal(form.referrerLinkedIn, PRIYA)
  const saved = editJob(legacy, form, statuses)
  assert.equal(saved.referrer, 'Priya Sharma')
  assert.equal(saved.referrerLinkedIn, PRIYA)
})

test('imported jobs get a referrerLinkedIn field', () => {
  const old = sanitizeJob({ id: 'a', company: 'Acme', role: 'SDE', status: 's1' })
  assert.equal(old.referrerLinkedIn, '')
  const withLink = sanitizeJob({ id: 'b', company: 'Acme', role: 'SDE', referrerLinkedIn: 'www.linkedin.com/in/priya-sharma-1a2b3c/' })
  assert.equal(withLink.referrerLinkedIn, PRIYA)
})

test('CSV export has referrer name and LinkedIn columns', () => {
  const job = { company: 'Acme', role: 'SDE', status: 's1', referrer: 'Priya Sharma - linkedin.com/in/priya-sharma-1a2b3c' }
  const [header, row] = jobsCsv([job], statuses).replace(/^﻿/, '').split('\r\n')
  const cols = header.split(',')
  const cells = row.split(',')
  assert.equal(cells[cols.indexOf('Referred by')], 'Priya Sharma')
  assert.equal(cells[cols.indexOf('Referrer LinkedIn')], PRIYA)
})

test('crafted text is handled in linear time (no regex can be made to stall the server or a browser)', () => {
  const fast = (label, fn) => {
    const start = performance.now()
    fn()
    const ms = performance.now() - start
    assert.ok(ms < 200, `${label} took ${ms.toFixed(0)} ms`)
  }
  const slashes = '/'.repeat(100_000)
  fast('a long run of slashes inside a link', () => normalizeLinkedInUrl(`a${slashes}b`))
  fast('a long run of slashes inside an lnkd.in link', () => normalizeLinkedInUrl(`lnkd.in/${slashes}b`))
  fast('a long name made of dotted words', () => getReferrer({ referrer: 'a.'.repeat(200_000) }))
  fast('a long name with a LinkedIn link at the end', () => getReferrer({ referrer: `${'a.'.repeat(20_000)} linkedin.com/x` }))
  fast('a long run of punctuation around the name', () => getReferrer({ referrer: `${' -'.repeat(50_000)}x linkedin.com/in/x` }))
  // Ordinary entries still work as before.
  assert.deepEqual(getReferrer({ referrer: 'Priya Sharma - linkedin.com/in/priya-sharma-1a2b3c.' }).url, PRIYA)
  assert.equal(url('linkedin.com/in/priya-sharma-1a2b3c///'), PRIYA)
})
