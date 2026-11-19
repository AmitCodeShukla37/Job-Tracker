import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUrl, normalizeId, extractIdsFromUrl, findMatches, parseLookup } from './match.js'

const same = (a, b) => assert.equal(normalizeUrl(a), normalizeUrl(b), `${a}  vs  ${b}`)
const differ = (a, b) => assert.notEqual(normalizeUrl(a), normalizeUrl(b), `${a}  vs  ${b}`)

test('ignores scheme, www, trailing slash, hash, case and tracking params', () => {
  same('https://www.Example.com/careers/jobs/123/', 'example.com/careers/jobs/123')
  same('https://example.com/jobs/123?utm_source=x&utm_medium=y#apply', 'http://example.com/jobs/123')
  same('https://example.com/jobs/123?ref=abc&gh_src=1', 'https://example.com/jobs/123')
})

test('keeps params that identify the job', () => {
  differ('https://example.com/job?id=1', 'https://example.com/job?id=2')
  same('https://example.com/job?id=1&utm_campaign=z', 'https://example.com/job?id=1')
  same('https://example.com/job?b=2&a=1', 'https://example.com/job?a=1&b=2')
})

test('LinkedIn: view URL, slug URL, search/collections URL all match', () => {
  same('https://www.linkedin.com/jobs/view/3912345678/?refId=abc&trackingId=xyz', 'linkedin.com/jobs/view/3912345678')
  same('https://www.linkedin.com/jobs/view/software-engineer-at-acme-3912345678', 'https://www.linkedin.com/jobs/view/3912345678')
  same('https://www.linkedin.com/jobs/collections/recommended/?currentJobId=3912345678', 'https://in.linkedin.com/jobs/view/3912345678')
  same('https://www.linkedin.com/comm/jobs/view/3912345678', 'https://www.linkedin.com/jobs/view/3912345678')
})

test('Indeed: country subdomains and jk/vjk match', () => {
  same('https://in.indeed.com/viewjob?jk=abc123def&from=serp', 'https://www.indeed.com/jobs?q=engineer&vjk=abc123def')
})

test('Greenhouse boards and job-boards hosts match', () => {
  same('https://boards.greenhouse.io/acme/jobs/4012345?gh_src=abc', 'https://job-boards.greenhouse.io/acme/jobs/4012345')
})

test('Workday: locale prefix and /apply steps are ignored', () => {
  same(
    'https://acme.wd5.myworkdayjobs.com/en-US/External/job/Bangalore/Software-Engineer_R12345/apply/applyManually',
    'https://acme.wd5.myworkdayjobs.com/External/job/Bangalore/Software-Engineer_R12345?source=LinkedIn',
  )
})

test('Lever /apply suffix is ignored', () => {
  same(
    'https://jobs.lever.co/acme/1b2c3d4e-1111-2222-3333-444455556666/apply?lever-source=LinkedIn',
    'https://jobs.lever.co/acme/1b2c3d4e-1111-2222-3333-444455556666',
  )
})

test('normalizeId ignores case and punctuation', () => {
  assert.equal(normalizeId(' R-12345 '), normalizeId('r12345'))
  assert.equal(normalizeId('JR_0012345'), 'jr0012345')
})

test('extracts job IDs from links', () => {
  assert.ok(extractIdsFromUrl('https://acme.com/careers?gh_jid=4012345').has('4012345'))
  assert.ok(extractIdsFromUrl('https://www.naukri.com/job-listings-sde-acme-bengaluru-3-to-5-years-191124001234').has('191124001234'))
  assert.ok(extractIdsFromUrl('https://acme.wd5.myworkdayjobs.com/External/job/Pune/SDE_JR-0012345').has('jr0012345'))
  assert.ok(extractIdsFromUrl('https://www.linkedin.com/jobs/collections/recommended/?currentJobId=3912345678').has('3912345678'))
  assert.equal(extractIdsFromUrl('R12345').size, 0)
})

const jobs = [
  { id: 'a', company: 'Acme', role: 'Software Engineer', jobId: 'R-12345', jobLink: 'https://www.linkedin.com/jobs/view/3912345678/?trk=x' },
  { id: 'b', company: 'Globex', role: 'Backend Engineer', jobId: '', jobLink: 'https://boards.greenhouse.io/globex/jobs/4012345' },
  { id: 'c', company: 'Initech', role: 'Data Analyst', jobId: 'INI-77', jobLink: '' },
]
const ids = (matches) => matches.map((m) => `${m.job.id}:${m.reasons.join('+')}`)

test('findMatches: same link, same ID, ID inside link, company+role', () => {
  assert.deepEqual(ids(findMatches(jobs, { jobLink: 'linkedin.com/jobs/view/3912345678' })), ['a:link'])
  assert.deepEqual(ids(findMatches(jobs, { jobId: 'r12345' })), ['a:jobId'])
  assert.deepEqual(ids(findMatches(jobs, { jobId: '4012345' })), ['b:idInLink'])
  assert.deepEqual(ids(findMatches(jobs, { jobLink: 'https://globex.com/careers?gh_jid=4012345' })), ['b:idInLink'])
  assert.deepEqual(ids(findMatches(jobs, { company: 'initech ', role: 'Data analyst' })), ['c:companyRole'])
  assert.deepEqual(ids(findMatches(jobs, { jobId: 'r12345' }, 'a')), [])
  assert.deepEqual(ids(findMatches(jobs, { jobId: 'nope-999' })), [])
})

test('parseLookup tells links from IDs', () => {
  assert.deepEqual(parseLookup('https://acme.com/jobs/1'), { jobLink: 'https://acme.com/jobs/1' })
  assert.deepEqual(parseLookup('linkedin.com/jobs/view/123'), { jobLink: 'linkedin.com/jobs/view/123' })
  assert.deepEqual(parseLookup('R-12345'), { jobId: 'R-12345' })
  assert.equal(parseLookup('   '), null)
})
