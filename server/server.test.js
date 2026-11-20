import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hash } from '@node-rs/argon2'
import { createClient } from '@libsql/client'
import express from 'express'
import { createApp, createMisconfiguredApp, privateFileGuard } from './app.js'
import { parseTrustProxy, pepperFingerprint, readEnvFile, tursoFromEnv } from './config.js'
import { MIGRATIONS, migrationBatch, openDatabase } from './db.js'
import { BloomFilter, createUsernameIndex } from './bloom.js'
import { nameProblem, normalizeName } from '../src/lib/username.js'
import { hashPassword, needsRehash, passwordProblem, temporaryPassword, verifyPassword } from './password.js'
import { jobsCsv } from '../src/lib/io.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const PASSWORD = 'correct horse battery staple'
const pepper = randomBytes(32)
const memoryDb = () => openDatabase({ url: ':memory:' })
/** 'alice@example.com' -> 'Alice' */
const nameFor = (email) => email.charAt(0).toUpperCase() + email.split('@')[0].slice(1)
// Windows can keep a just-closed SQLite file locked for a moment; a leftover temp folder is harmless.
const removeDir = (dir) => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (err) {
    if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err
  }
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/** A server plus independent browsers (cookie jars). */
async function startServer({ repo = memoryDb(), ...options } = {}) {
  const { server, base } = await listen(createApp({ repo, getPepper: () => pepper, ...options }))
  function browser() {
    let cookie = ''
    const request = async (url, { method = 'GET', body, raw, headers = {} } = {}) => {
      const res = await fetch(base + url, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
      })
      const setCookie = res.headers.get('set-cookie')
      if (setCookie && res.ok) cookie = setCookie.split(';')[0]
      const json = res.status === 204 ? null : await res.json().catch(() => null)
      return { status: res.status, json, headers: res.headers, setCookie }
    }
    return {
      request,
      get: (url) => request(url),
      post: (url, body = {}) => request(url, { method: 'POST', body }),
      del: (url) => request(url, { method: 'DELETE', body: {} }),
      bytes: async (url) => {
        const res = await fetch(base + url, { headers: cookie ? { Cookie: cookie } : {} })
        return { status: res.status, buffer: Buffer.from(await res.arrayBuffer()) }
      },
      login: (email, password = PASSWORD) => request('/api/login', { method: 'POST', body: { email, password } }),
      signup: (email, password = PASSWORD, username = email.split('@')[0].toLowerCase(), name = nameFor(email)) =>
        request('/api/signup', { method: 'POST', body: { name, email, username, password } }),
    }
  }
  /** Sign up (or create the admin directly) and return a signed-in browser. */
  async function user(email, { role = 'user' } = {}) {
    const b = browser()
    if (role === 'admin') {
      await repo.createUser({ email, name: nameFor(email), username: email.split('@')[0], passwordHash: await hashPassword(PASSWORD, pepper), role: 'admin' })
      assert.equal((await b.login(email)).status, 200)
    } else {
      assert.equal((await b.signup(email)).status, 200)
    }
    b.id = (await b.get('/api/session')).json.user.id
    return b
  }
  return { base, repo, browser, user, close: () => new Promise((resolve) => server.close(resolve)) }
}

const job = (id, extra = {}) => ({
  id, company: 'Acme', role: 'SDE', status: 'directly-applied', jobLink: `https://acme.example/jobs/${id}`,
  referrer: 'Priya', referrerLinkedIn: 'linkedin.com/in/priya-sharma', notes: 'private salary note',
  history: [{ status: 'directly-applied', label: 'Directly applied', at: '2026-11-19T00:00:00.000Z' }],
  createdAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z', ...extra,
})

// ---------------------------------------------------------------- passwords & settings

test('passwords: Argon2id, fresh salt per hash, pepper required, Unicode-normalised', async () => {
  const a = await hashPassword(PASSWORD, pepper)
  const b = await hashPassword(PASSWORD, pepper)
  assert.match(a, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/)
  assert.notEqual(a, b, 'same password must hash differently (random salt)')
  assert.equal(await verifyPassword(a, PASSWORD, pepper), true)
  assert.equal(await verifyPassword(a, 'not the password', pepper), false)
  assert.equal(await verifyPassword(a, PASSWORD, randomBytes(32)), false, 'wrong pepper must fail')
  assert.equal(await verifyPassword('garbage', PASSWORD, pepper), false)
  assert.equal(await verifyPassword(await hashPassword('café au lait 2026!', pepper), 'café au lait 2026!', pepper), true)
  assert.equal(needsRehash(a), false)
  assert.equal(needsRehash('$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaA'), true)
})

test('password policy and temporary passwords', () => {
  assert.match(passwordProblem('short'), /at least 12/)
  assert.match(passwordProblem('aaaaaaaaaaaaaaaa'), /repetitive/)
  assert.match(passwordProblem('Password1234'), /most common/)
  assert.match(passwordProblem('me@example.com', 'ME@example.com'), /email/)
  assert.equal(passwordProblem(PASSWORD, 'me@example.com'), null)
  const temp = temporaryPassword()
  assert.match(temp, /^[a-km-zA-HJ-NP-Z2-9]{18}$/)
  assert.equal(passwordProblem(temp), null)
  assert.notEqual(temporaryPassword(), temp)
})

test('.env reader, TRUST_PROXY parsing, and Vercel "[SENSITIVE]" placeholders', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-env-'))
  try {
    const file = path.join(dir, '.env')
    writeFileSync(file, ['# c', 'COOKIE_SECURE=true   # note', 'PORT=3000#x', 'QUOTED="a # b" # c', "SINGLE='x'", 'export E=yes'].join('\r\n'))
    assert.deepEqual(readEnvFile(file), { COOKIE_SECURE: 'true', PORT: '3000#x', QUOTED: 'a # b', SINGLE: 'x', E: 'yes' })
  } finally {
    removeDir(dir)
  }
  assert.equal(parseTrustProxy('true'), true)
  assert.equal(parseTrustProxy('1'), 1)
  assert.equal(parseTrustProxy('loopback'), 'loopback')
  const url = 'libsql://db.turso.io'
  assert.deepEqual(tursoFromEnv({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: 't' }), { url, authToken: 't' })
  assert.deepEqual(tursoFromEnv({ STORAGE_URL: url, STORAGE_AUTH_TOKEN: 't2' }), { url, authToken: 't2' })
  assert.equal(tursoFromEnv({ TURSO_DATABASE_URL: '[SENSITIVE]' }), null)
  assert.deepEqual(tursoFromEnv({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: '[SENSITIVE]' }), { url, authToken: undefined })
})

// ---------------------------------------------------------------- first admin, sign-up, sign-in

test('before any admin exists: setup is required; the private setup link creates the admin once', async (t) => {
  const TOKEN = 'a-long-random-setup-token'
  const s = await startServer({ setupToken: TOKEN, limits: { login: { windowMs: 60_000, max: 4 } } })
  t.after(s.close)
  const b = s.browser()
  assert.deepEqual((await b.get('/api/session')).json, { authenticated: false, setupRequired: true, webSetup: true, hosted: false, signupsOpen: true })

  // A regular sign-up before the admin exists does not block the admin's setup.
  await s.user('early@example.com')
  const setup = (body) => b.post('/api/setup', { name: 'Site Owner', email: 'owner@example.com', username: 'site_owner', password: PASSWORD, token: TOKEN, ...body })
  assert.equal((await setup({ token: 'wrong-wrong-wrong-wrong' })).status, 403)
  assert.match((await setup({ password: 'short' })).json.error, /at least 12/)
  assert.equal((await setup({ username: 'early' })).json.field, 'username', 'taken username')
  assert.equal((await setup({ name: ' ' })).json.field, 'name', 'a name is required')
  const ok = await setup({ email: ' Owner@Example.com ', username: '@Site_Owner' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.user, {
    id: ok.json.user.id, email: 'owner@example.com', name: 'Site Owner', username: 'site_owner', role: 'admin', mustChangePassword: false,
    createdAt: ok.json.user.createdAt,
  })
  assert.ok(Date.parse(ok.json.user.createdAt) > 0)
  assert.equal((await b.get('/api/data')).status, 200, 'signed in right away')
  assert.equal((await s.browser().post('/api/setup', { email: 'x@example.com', username: 'xyz', password: PASSWORD, token: TOKEN })).status, 409, 'only once')
  assert.equal((await s.browser().get('/api/session')).json.setupRequired, false)

  const noToken = await startServer()
  t.after(noToken.close)
  assert.equal((await noToken.browser().post('/api/setup', { email: 'o@example.com', username: 'ooo', password: PASSWORD, token: 'x'.repeat(20) })).status, 404)
})

test('sign-up: creates a personal account with a unique username; duplicates, weak input, closed sign-ups and floods are refused', async (t) => {
  const s = await startServer({ limits: { signup: { windowMs: 60_000, max: 3 } } })
  t.after(s.close)
  const res = await s.browser().signup('Alice@Example.com', PASSWORD, ' @Alice.W ')
  assert.equal(res.status, 200)
  assert.deepEqual(res.json.user, {
    id: res.json.user.id, email: 'alice@example.com', name: 'Alice', username: 'alice.w', role: 'user', mustChangePassword: false,
    createdAt: res.json.user.createdAt,
  })
  assert.match(res.setCookie, /^jt_session=[A-Za-z0-9_-]{43}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=1209600$/)
  const sameEmail = await s.browser().signup('alice@example.com', PASSWORD, 'someone_else')
  assert.deepEqual([sameEmail.status, sameEmail.json.field], [409, 'email'])
  const sameName = await s.browser().signup('al@example.com', PASSWORD, 'ALICE.W')
  assert.deepEqual([sameName.status, sameName.json.field], [409, 'username'])
  assert.ok(sameName.json.suggestions.length > 0 && sameName.json.suggestions.every((n) => n.startsWith('alice.w')), sameName.json.suggestions.join(','))
  const badName = await s.browser().signup('b@example.com', PASSWORD, '1bad')
  assert.deepEqual([badName.status, badName.json.field], [400, 'username'])
  assert.equal((await s.browser().signup('admin@example.com', PASSWORD, 'admin')).status, 400, 'reserved')
  const noName = await s.browser().signup('n@example.com', PASSWORD, 'nnn_nnn', '   ')
  assert.deepEqual([noName.status, noName.json.field], [400, 'name'])
  assert.equal((await s.browser().signup('n@example.com', PASSWORD, 'nnn_nnn', 'x'.repeat(51))).json.field, 'name')
  assert.equal((await s.browser().signup('dave@example.com')).status, 429, 'the 4th counted attempt (invalid input is refused before counting)')

  await s.repo.setSetting('signupsOpen', 'false')
  const closed = await startServer({ repo: s.repo })
  t.after(closed.close)
  assert.equal((await closed.browser().signup('erin@example.com')).status, 403)
  assert.equal((await closed.browser().get('/api/session')).json.signupsOpen, false)
})

test('username availability: rules, taken names with free suggestions, your own name, rate limit', async (t) => {
  const s = await startServer({ limits: { usernameCheck: { windowMs: 60_000, max: 8 } } })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const anon = s.browser()
  const check = async (who, name) => (await who.get(`/api/username?name=${encodeURIComponent(name)}`)).json
  assert.deepEqual(await check(anon, 'zed'), { username: 'zed', available: true })
  assert.deepEqual(await check(anon, '@Zed'), { username: 'zed', available: true })
  assert.match((await check(anon, 'x')).problem, /at least 3/)
  assert.match((await check(anon, 'root')).problem, /reserved/)
  const taken = await check(anon, 'ALICE')
  assert.equal(taken.available, false)
  assert.equal(taken.suggestions.length, 3)
  for (const name of taken.suggestions) assert.equal((await check(a, name)).available, true, `${name} is really free`)
  assert.equal((await anon.get('/api/username?name=bob')).status, 429)
  const me = await startServer({ repo: s.repo })
  t.after(me.close)
  const alice = me.browser()
  await alice.login('alice@example.com')
  assert.deepEqual(await check(alice, 'alice'), { username: 'alice', available: true }, 'your own name counts as available')
  assert.deepEqual((await alice.post('/api/account/username', { username: 'alice_2026' })).json, { username: 'alice_2026', changesLeft: 4, nextChangeAt: null })
  assert.equal((await me.browser().get('/api/username?name=alice')).json.available, true, 'the old name is free again')
})

test('Bloom filter: no false negatives, false positives near the design rate, and kept in sync across server instances', async (t) => {
  const filter = new BloomFilter(1000, 0.01)
  const names = Array.from({ length: 1000 }, (_, i) => `member_${i}`)
  for (const n of names) filter.add(n)
  assert.ok(names.every((n) => filter.mightContain(n)), 'every added name is found')
  const probes = Array.from({ length: 20000 }, (_, i) => `stranger_${i}`)
  const falsePositives = probes.filter((n) => filter.mightContain(n)).length / probes.length
  assert.ok(falsePositives < 0.02, `false-positive rate ${falsePositives}`)
  assert.equal(filter.hashCount, 7)

  // Two server instances (two Vercel functions) on one database: B's filter must learn A's new name.
  const repo = memoryDb()
  const instanceA = await startServer({ repo })
  const instanceB = await startServer({ repo })
  t.after(instanceA.close)
  t.after(instanceB.close)
  assert.equal((await instanceB.browser().get('/api/username?name=newbie')).json.available, true)
  assert.equal((await instanceA.browser().signup('newbie@example.com')).status, 200)
  assert.equal((await instanceB.browser().get('/api/username?name=newbie')).json.available, false)
  assert.equal((await instanceB.browser().signup('other@example.com', PASSWORD, 'newbie')).json.field, 'username')
})

test('sign-in: identical answer for unknown email and wrong password; limited per address even in parallel', async (t) => {
  const s = await startServer({ limits: { login: { windowMs: 60_000, max: 3 } } })
  t.after(s.close)
  await s.user('alice@example.com')
  const unknown = await s.browser().login('nobody@example.com')
  const wrong = await s.browser().login('alice@example.com', 'not the password')
  assert.equal(unknown.status, 401)
  assert.deepEqual(unknown.json, wrong.json)
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => s.browser().login('alice@example.com', `wrong ${i}`)))
  const statuses = results.map((r) => r.status)
  assert.equal(statuses.filter((x) => x === 401).length, 1, statuses.join(',')) // 2 already used above
  assert.equal(statuses.filter((x) => x === 429).length, 7, statuses.join(','))
})

test('the pepper is fingerprinted: a server with a different pepper refuses to check passwords', async (t) => {
  const repo = memoryDb()
  const s = await startServer({ repo })
  t.after(s.close)
  await s.user('alice@example.com')
  assert.equal(await repo.getSetting('pepperFingerprint'), pepperFingerprint(pepper))
  const wrongPepper = await listen(createApp({ repo, getPepper: () => randomBytes(32) }))
  t.after(() => new Promise((r) => wrongPepper.server.close(r)))
  const res = await fetch(`${wrongPepper.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com', password: PASSWORD }) })
  assert.equal(res.status, 500)
  assert.match((await res.json()).error, /not the one the passwords were made with/)
})

// ---------------------------------------------------------------- isolation

test('each user sees and changes only their own data, even with identical job ids', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/write', { upsert: [job('j1', { company: 'Alice Co' })], statuses: [{ id: 'x', label: 'Mine', color: 'blue' }] })
  await b.post('/api/write', { upsert: [job('j1', { company: 'Bob Co' })] })
  await b.post('/api/write', { upsert: [job('j1', { company: 'Bob Co 2' })] })
  const aData = (await a.get('/api/data')).json
  const bData = (await b.get('/api/data')).json
  assert.deepEqual(aData.jobs.map((j) => j.company), ['Alice Co'])
  assert.deepEqual(bData.jobs.map((j) => j.company), ['Bob Co 2'])
  assert.deepEqual(aData.statuses, [{ id: 'x', label: 'Mine', color: 'blue' }])
  assert.equal(bData.statuses.length, 7, 'bob keeps the defaults')
  assert.equal(aData.revision, 1)
  assert.equal(bData.revision, 2)
  await b.post('/api/write', { remove: ['j1'] })
  assert.equal((await a.get('/api/data')).json.jobs.length, 1, "bob's delete can't touch alice's job")

  // A tab that still expects alice, after the shared cookie switched to bob, is refused instead of writing to bob.
  const asBob = b.request('/api/write', { method: 'POST', body: { upsert: [job('stray')] }, headers: { 'X-Job-Tracker-User': String(a.id) } })
  const refused = await asBob
  assert.equal(refused.status, 409)
  assert.equal(refused.json.accountChanged, true)
  assert.equal((await b.get('/api/data')).json.jobs.some((j) => j.id === 'stray'), false)
  assert.equal((await b.request('/api/data', { headers: { 'X-Job-Tracker-User': String(b.id) } })).status, 200)
})

// ---------------------------------------------------------------- follows, search, profiles, blocks

test('follows: one-way, read-only access after acceptance; unfollow and remove-follower end it at once', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await b.post('/api/write', { upsert: [job('b1'), job('b2', { status: 'rejected' })] })
  await a.post('/api/write', { upsert: [job('a1')] })

  const sent = await a.post('/api/friends/request', { username: '@BOB' })
  assert.deepEqual([sent.status, sent.json.state], [200, 'requested'])
  assert.match(sent.json.message, /@bob/)
  assert.equal((await a.post('/api/friends/request', { userId: b.id })).json.state, 'pending', 'asking twice changes nothing')
  const locked = await a.get(`/api/friends/${b.id}/applications`)
  assert.deepEqual([locked.status, locked.json.locked], [403, true], 'locked until bob accepts')
  const bobLists = (await b.get('/api/friends')).json
  assert.deepEqual(bobLists.requests.map((x) => [x.userId, x.username, x.name]), [[a.id, 'alice', 'Alice']])
  assert.deepEqual((await a.get('/api/friends')).json.requested.map((x) => [x.userId, x.username]), [[b.id, 'bob']])
  assert.equal(JSON.stringify(bobLists).includes('@example.com'), false, 'no emails in follow lists')

  assert.equal((await b.post('/api/friends/respond', { userId: a.id, accept: true })).status, 200)
  assert.equal((await a.post('/api/friends/request', { username: 'bob' })).json.state, 'following')
  const view = await a.get(`/api/friends/${b.id}/applications`)
  assert.equal(view.status, 200)
  assert.deepEqual(view.json.owner, { userId: b.id, username: 'bob', name: 'Bob', followsYou: false })
  assert.equal(view.json.jobs.length, 2)
  const shared = view.json.jobs.find((j) => j.id === 'b1')
  assert.equal(shared.jobLink, 'https://acme.example/jobs/b1')
  assert.equal(shared.referrer, 'Priya')
  assert.equal(shared.referrerLinkedIn, 'https://www.linkedin.com/in/priya-sharma')
  assert.equal(shared.notes, undefined, 'notes stay private')
  assert.equal(shared.history, undefined)
  assert.equal(JSON.stringify(view.json).includes('@example.com'), false, "no email on someone's page")
  assert.equal((await b.get(`/api/friends/${a.id}/applications`)).status, 403, "bob can't see alice's until he follows and she accepts")
  assert.deepEqual((await a.get('/api/friends')).json.following.map((x) => x.username), ['bob'])
  assert.deepEqual((await b.get('/api/friends')).json.followers.map((x) => x.username), ['alice'])

  await b.post('/api/friends/request', { userId: a.id })
  await a.post('/api/friends/respond', { userId: b.id, accept: true })
  assert.equal((await b.get(`/api/friends/${a.id}/applications`)).status, 200)
  assert.equal((await a.get(`/api/friends/${b.id}/applications`)).json.owner.followsYou, true)

  // Read-only: nothing alice sends can change bob's data.
  await a.post('/api/write', { remove: ['b1'], upsert: [job('b2', { company: 'Hacked' })] })
  assert.deepEqual((await b.get('/api/data')).json.jobs.map((j) => j.company).sort(), ['Acme', 'Acme'])

  // Unfollow ends alice -> bob only.
  assert.equal((await a.post('/api/friends/unfollow', { userId: b.id })).status, 200)
  assert.equal((await a.get(`/api/friends/${b.id}/applications`)).status, 403)
  assert.equal((await b.get(`/api/friends/${a.id}/applications`)).status, 200, 'bob still follows alice')
  // Removing a follower: bob loses access to alice's page at once.
  assert.equal((await a.post('/api/friends/remove', { userId: b.id })).status, 200)
  assert.equal((await b.get(`/api/friends/${a.id}/applications`)).status, 403)
  for (const who of [a, b]) {
    const lists = (await who.get('/api/friends')).json
    assert.deepEqual([lists.followers, lists.following, lists.requests, lists.requested, lists.blocked], [[], [], [], [], []])
  }
})

test('follows: decline, cancel, yourself, unknown usernames; renames keep follows and a freed name points at nobody old', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const c = await s.user('carol@example.com')
  await c.post('/api/friends/request', { username: 'alice' })
  assert.equal((await a.post('/api/friends/respond', { userId: c.id, accept: false })).status, 200)
  assert.equal((await c.get(`/api/friends/${a.id}/applications`)).status, 403)
  assert.equal((await a.post('/api/friends/respond', { userId: c.id, accept: true })).status, 404, 'declined requests are gone')

  await a.post('/api/friends/request', { username: 'carol' })
  await a.post('/api/friends/cancel', { userId: c.id })
  assert.deepEqual((await c.get('/api/friends')).json.requests, [])

  assert.equal((await a.post('/api/friends/request', { username: 'Alice' })).status, 400, 'yourself')
  const nobody = await a.post('/api/friends/request', { username: 'no_such_person' })
  assert.deepEqual([nobody.status, nobody.json.error], [404, 'No one has the username @no_such_person.'])
  assert.equal((await a.post('/api/friends/request', {})).status, 400)
  assert.equal((await a.post('/api/friends/respond', { accept: true })).status, 400)

  await a.post('/api/friends/request', { username: 'carol' })
  assert.equal((await c.post('/api/friends/respond', { username: 'alice', accept: true })).status, 200, 'by username works too')
  assert.equal((await c.post('/api/account/username', { username: 'carol.new' })).status, 200)
  assert.deepEqual((await a.get('/api/friends')).json.following.map((x) => [x.userId, x.username]), [[c.id, 'carol.new']])
  assert.equal((await a.get(`/api/friends/${c.id}/applications`)).status, 200, 'follows belong to the person, not the name')

  // Someone else takes the freed name: a different person, with no access and no follow.
  const d = s.browser()
  assert.equal((await d.signup('dora@example.com', PASSWORD, 'carol')).status, 200)
  const doraId = (await d.get('/api/session')).json.user.id
  assert.notEqual(doraId, c.id)
  assert.equal((await a.get(`/api/friends/${doraId}/applications`)).status, 403)
  assert.equal((await a.get('/api/people/carol')).json.following, 'no')
  assert.equal((await a.get('/api/people/carol.new')).json.following, 'yes')
  assert.equal((await a.get('/api/friends/abc/applications')).status, 400)
  assert.equal((await a.get(`/api/friends/${a.id}/applications`)).status, 403)
})

test('people search and profiles: name and username for anyone; applications unlock only after acceptance', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  assert.equal((await s.browser().signup('robert@example.com', PASSWORD, 'bobby_c', 'Robert Chen')).status, 200)
  await b.post('/api/write', { upsert: [job('b1')] })

  const found = (await a.get('/api/people?q=bo')).json.people
  assert.deepEqual(found.map((p) => p.username), ['bob', 'bobby_c'])
  assert.deepEqual(found[0], { userId: b.id, username: 'bob', name: 'Bob', following: 'no', blocked: false })
  assert.equal(JSON.stringify(found).includes('@example.com'), false, 'no emails in search results')
  assert.deepEqual((await a.get('/api/people?q=chen')).json.people.map((p) => p.username), ['bobby_c'], 'by name')
  assert.deepEqual((await a.get('/api/people?q=%40BOBBY')).json.people.map((p) => p.username), ['bobby_c'])
  assert.deepEqual((await a.get('/api/people?q=b')).json.people, [], 'at least 2 characters')
  assert.deepEqual((await a.get('/api/people?q=al')).json.people, [], 'not yourself')
  assert.deepEqual((await a.get('/api/people?q=b%25')).json.people, [], '% is not a wildcard')
  assert.deepEqual((await a.get('/api/people?q=bo_')).json.people.map((p) => p.username), [], '_ is not a wildcard')

  const profile = await a.get('/api/people/bob')
  assert.deepEqual(profile.json, {
    userId: b.id, username: 'bob', name: 'Bob', isYou: false, following: 'no', followsYou: false, requestedYou: false,
    blocked: false, canView: false, followerCount: 0, followingCount: 0,
  })
  assert.equal((await a.get(`/api/people/${b.id}`)).json.username, 'bob', 'by id too')
  await a.post('/api/friends/request', { userId: b.id })
  assert.equal((await a.get('/api/people/bob')).json.following, 'requested')
  assert.equal((await b.get('/api/people/alice')).json.requestedYou, true)
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  const unlocked = (await a.get('/api/people/bob')).json
  assert.deepEqual([unlocked.following, unlocked.canView, unlocked.followerCount, unlocked.followingCount], ['yes', true, 1, 0])
  assert.equal((await b.get('/api/people/alice')).json.followsYou, true)
  assert.equal((await a.get('/api/people?q=bo')).json.people[0].following, 'yes')
  assert.equal((await a.get('/api/people/alice')).json.isYou, true)
  assert.deepEqual([(await a.get('/api/people/nobody_here')).status, (await a.get('/api/people/9999')).status], [404, 404])
})

test("blocking: the blocked person can't find, see or follow you (your profile doesn't exist for them); unblock", async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/write', { upsert: [job('a1')] })
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  await b.post('/api/friends/request', { userId: a.id })

  assert.equal((await a.post('/api/friends/block', { username: 'bob' })).status, 200)
  for (const who of [a, b]) {
    const lists = (await who.get('/api/friends')).json
    assert.deepEqual([lists.followers, lists.following, lists.requests, lists.requested], [[], [], [], []], 'all following between them ended')
  }
  assert.deepEqual((await a.get('/api/friends')).json.blocked.map((p) => [p.userId, p.username, p.name]), [[b.id, 'bob', 'Bob']])

  // For bob, alice doesn't exist: same answers as for someone who was never there.
  const gone = await b.get('/api/people/alice')
  assert.deepEqual([gone.status, gone.json.error], [404, "This profile doesn't exist."])
  assert.equal((await b.get(`/api/people/${a.id}`)).status, 404)
  assert.deepEqual((await b.get('/api/people?q=ali')).json.people, [])
  const ask = await b.post('/api/friends/request', { username: 'alice' })
  assert.deepEqual([ask.status, ask.json.error], [404, 'No one has the username @alice.'])
  assert.equal((await b.post('/api/friends/request', { userId: a.id })).status, 404)
  assert.equal((await b.get(`/api/friends/${a.id}/applications`)).status, 404)
  assert.equal((await b.post('/api/friends/block', { username: 'alice' })).status, 404)

  // Alice still sees bob (to unblock him), marked as blocked; she can't follow him while blocking.
  assert.equal((await a.get('/api/people/bob')).json.blocked, true)
  assert.deepEqual((await a.get('/api/people?q=bo')).json.people.map((p) => [p.username, p.blocked]), [['bob', true]])
  assert.equal((await a.post('/api/friends/request', { userId: b.id })).status, 409)
  assert.equal((await a.post('/api/friends/block', { userId: a.id })).status, 400, 'not yourself')

  assert.equal((await a.post('/api/friends/unblock', { userId: b.id })).status, 200)
  assert.equal((await a.post('/api/friends/unblock', { userId: b.id })).status, 404, 'nothing left to unblock')
  const back = await b.get('/api/people/alice')
  assert.deepEqual([back.status, back.json.following, back.json.canView], [200, 'no', false], 'unblocking does not bring old follows back')
  assert.deepEqual((await b.get('/api/people?q=ali')).json.people.map((p) => p.username), ['alice'])
  assert.equal((await b.post('/api/friends/request', { username: 'alice' })).json.state, 'requested')
})

test('usernames: everyone picks their own; at most 5 changes a year; follows are untouched by changes', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const admin = await s.user('owner@example.com', { role: 'admin' })
  const added = await admin.post('/api/admin/users', { email: 'nia@example.com', password: 'nia password 2026' })
  assert.deepEqual([added.json.user.username, added.json.user.name], ['', ''], 'no generated username or name')
  const nia = s.browser()
  const login = await nia.login('nia@example.com', 'nia password 2026')
  assert.deepEqual([login.json.user.username, login.json.user.name], ['', ''])
  const niaId = login.json.user.id
  const gate = await nia.get('/api/friends')
  assert.deepEqual([gate.status, gate.json.needsUsername], [403, true], 'pick a username before following anyone')
  assert.equal((await nia.get('/api/people?q=ow')).status, 403)
  assert.deepEqual((await s.browser().get('/api/session')).json.authenticated, false)

  assert.deepEqual((await nia.post('/api/account/name', { name: '  Nia   Rao ' })).json, { name: 'Nia Rao' })
  assert.equal((await nia.post('/api/account/name', { name: '‮oaR aiN' })).json.field, 'name', 'no direction overrides')
  assert.deepEqual((await nia.post('/api/account/username', { username: 'nia' })).json, { username: 'nia', changesLeft: 5, nextChangeAt: null }, 'choosing the first one is free')

  const bob = await s.user('bob@example.com')
  await bob.post('/api/friends/request', { username: 'nia' })
  await nia.post('/api/friends/respond', { userId: bob.id, accept: true })

  for (let i = 1; i <= 5; i++) {
    const changed = await nia.post('/api/account/username', { username: `nia_${i}` })
    assert.equal(changed.status, 200, changed.json?.error)
    assert.equal(changed.json.changesLeft, 5 - i)
  }
  const sixth = await nia.post('/api/account/username', { username: 'nia_6' })
  assert.equal(sixth.status, 429)
  assert.match(sixth.json.error, /5 times in the past year/)
  assert.ok(Math.abs(Date.parse(sixth.json.nextChangeAt) - (Date.now() + 365 * 864e5)) < 5 * 60_000, sixth.json.nextChangeAt)
  assert.deepEqual((await nia.get('/api/account/username')).json, { username: 'nia_5', changesLeft: 0, nextChangeAt: sixth.json.nextChangeAt })
  assert.equal(await s.repo.setUsername(niaId, 'nia_7'), 'limit', 'the database refuses it even without the app check')
  assert.equal((await nia.post('/api/account/username', { username: 'NIA_5' })).status, 200, 'your current name is not a change')
  assert.equal((await nia.get('/api/session')).json.user.username, 'nia_5')

  assert.deepEqual((await bob.get('/api/friends')).json.following.map((p) => [p.userId, p.username, p.name]), [[niaId, 'nia_5', 'Nia Rao']])
  assert.equal((await bob.get(`/api/friends/${niaId}/applications`)).status, 200)
  assert.equal((await s.browser().get('/api/username?name=nia_2')).json.available, true, 'old names are free again')
})

test('username change limit: enforced by a database trigger over the last 365 days; usernames never go back to empty', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-names-'))
  try {
    const file = path.join(dir, 'job-tracker.db')
    const url = pathToFileURL(file).href
    const repo = openDatabase({ url, file })
    const u = await repo.createUser({ email: 'a@example.com', passwordHash: 'x' })
    await repo.createUser({ email: 'b@example.com', username: 'taken_one', passwordHash: 'x' })
    assert.equal(await repo.setUsername(u.id, 'first'), 'ok', 'choosing the first one')
    assert.equal(await repo.setUsername(u.id, 'taken_one'), 'taken')
    assert.equal((await repo.usernameChangeWindow(u.id)).count, 0, 'a refused change is not counted')
    for (let i = 1; i <= 5; i++) assert.equal(await repo.setUsername(u.id, `name_${i}`), 'ok')
    assert.equal(await repo.setUsername(u.id, 'name_6'), 'limit')
    assert.equal(await repo.setUsername(u.id, 'taken_one'), 'limit')

    const raw = createClient({ url })
    await raw.execute("UPDATE username_changes SET changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-366 days') WHERE new_username = 'name_1'")
    await assert.rejects(raw.execute(`UPDATE users SET username = NULL WHERE id = ${u.id}`), 'a username cannot be cleared')
    raw.close()
    assert.equal((await repo.usernameChangeWindow(u.id)).count, 4)
    assert.equal(await repo.setUsername(u.id, 'name_6'), 'ok', 'a change more than a year old no longer counts')
    assert.equal(await repo.setUsername(u.id, 'name_7'), 'limit')
    assert.equal((await repo.getUserById(u.id)).username, 'name_6')
    repo.close()
  } finally {
    removeDir(dir)
  }
})

// ---------------------------------------------------------------- messages

test('messages: only people connected by an accepted follow (either way) can chat', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  const c = await s.user('carol@example.com')

  const early = await a.post(`/api/chats/${b.id}`, { body: 'hi' })
  assert.deepEqual([early.status, early.json.canMessage], [403, false], 'not connected')
  assert.deepEqual((await a.get('/api/chats')).json, { chats: [], unread: 0 })
  await a.post('/api/friends/request', { userId: b.id })
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'hi' })).status, 403, 'a pending request is not enough')

  // Bob accepts: the follow goes one way, the chat both ways.
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  const sent = await a.post(`/api/chats/${b.id}`, { body: '  Hi Bob!\r\nHow are you?  ' })
  assert.equal(sent.status, 200)
  assert.deepEqual([sent.json.message.fromMe, sent.json.message.body], [true, 'Hi Bob!\nHow are you?'])
  assert.equal((await c.post(`/api/chats/${a.id}`, { body: 'me too' })).status, 403, 'carol is not connected')

  // Bob's inbox: alice, one unread, with a preview.
  assert.deepEqual((await b.get('/api/chats/unread')).json, { unread: 1 })
  const inbox = (await b.get('/api/chats')).json
  assert.equal(inbox.unread, 1)
  assert.deepEqual(
    inbox.chats.map((x) => [x.userId, x.username, x.name, x.canMessage, x.unread, x.last.body, x.last.fromMe]),
    [[a.id, 'alice', 'Alice', true, 1, 'Hi Bob!\nHow are you?', false]],
  )
  assert.equal(JSON.stringify(inbox).includes('@example.com'), false, 'no emails')

  // Opening the conversation marks it read.
  const open = (await b.get(`/api/chats/${a.id}`)).json
  assert.deepEqual(open.person, { userId: a.id, username: 'alice', name: 'Alice' })
  assert.deepEqual([open.canMessage, open.hasMore, open.messages.map((m) => [m.fromMe, m.body])], [true, false, [[false, 'Hi Bob!\nHow are you?']]])
  assert.deepEqual((await b.get('/api/chats/unread')).json, { unread: 0 })
  assert.equal((await a.get(`/api/chats/${b.id}`)).json.seenUpTo, sent.json.message.id, 'alice can see bob read it')

  // Polling for newer messages.
  const lastId = open.messages.at(-1).id
  assert.deepEqual((await b.get(`/api/chats/${a.id}?after=${lastId}`)).json.messages, [])
  await a.post(`/api/chats/${b.id}`, { body: 'Coffee?' })
  assert.deepEqual((await b.get(`/api/chats/${a.id}?after=${lastId}`)).json.messages.map((m) => m.body), ['Coffee?'])
  assert.equal((await b.post(`/api/chats/${a.id}`, { body: 'Sure' })).status, 200)
  assert.deepEqual((await a.get('/api/chats')).json.chats[0].last, { body: 'Sure', at: (await a.get(`/api/chats/${b.id}`)).json.messages.at(-1).at, fromMe: false, deleted: false, file: null })

  // Bad input.
  for (const body of [{}, { body: '' }, { body: '   ' }, { body: 42 }, { body: 'x'.repeat(2001) }]) {
    assert.equal((await a.post(`/api/chats/${b.id}`, body)).status, 400, JSON.stringify(body).slice(0, 40))
  }
  assert.equal((await a.get('/api/chats/abc')).status, 404)
  assert.equal((await a.get(`/api/chats/${a.id}`)).status, 404, 'not with yourself')
  assert.equal((await a.get(`/api/chats/${b.id}?after=-1`)).status, 400)
})

test('messages: unfollowing keeps the history read-only; blocking hides it; deleting an account removes it', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const admin = await s.user('owner@example.com', { role: 'admin' })
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  await a.post(`/api/chats/${b.id}`, { body: 'hello' })
  await b.post(`/api/chats/${a.id}`, { body: 'hey' })

  // Unfollow: nobody follows anybody now, so no new messages, but the history stays.
  await a.post('/api/friends/unfollow', { userId: b.id })
  const after = (await a.get(`/api/chats/${b.id}`)).json
  assert.deepEqual([after.canMessage, after.messages.map((m) => m.body)], [false, ['hello', 'hey']])
  assert.equal((await b.post(`/api/chats/${a.id}`, { body: 'still there?' })).status, 403)
  assert.deepEqual((await a.get('/api/chats')).json.chats.map((x) => [x.username, x.canMessage]), [['bob', false]])
  // Following again (the other way round) reopens it.
  await b.post('/api/friends/request', { userId: a.id })
  await a.post('/api/friends/respond', { userId: b.id, accept: true })
  assert.equal((await b.post(`/api/chats/${a.id}`, { body: 'back!' })).status, 200)

  // Block: hidden from both sides; for the blocked person it doesn't exist.
  await b.post('/api/friends/block', { userId: a.id })
  assert.equal((await a.get(`/api/chats/${b.id}`)).status, 404)
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'hi' })).status, 404)
  assert.deepEqual((await a.get('/api/chats')).json, { chats: [], unread: 0 }, "bob's unread message no longer counts")
  assert.deepEqual((await a.get('/api/chats/unread')).json, { unread: 0 })
  const blocker = await b.get(`/api/chats/${a.id}`)
  assert.deepEqual([blocker.status, blocker.json.blocked], [403, true])
  assert.deepEqual((await b.get('/api/chats')).json.chats, [])
  await b.post('/api/friends/unblock', { userId: a.id })
  assert.deepEqual((await a.get(`/api/chats/${b.id}`)).json.messages.map((m) => m.body), ['hello', 'hey', 'back!'], 'unblock shows the history again')

  // Deleting an account deletes its messages.
  assert.equal((await admin.del(`/api/admin/users/${b.id}`)).status, 204)
  assert.deepEqual((await a.get('/api/chats')).json, { chats: [], unread: 0 })
})

test('messages: older ones load page by page; sending is rate-limited; a username comes first', async (t) => {
  const s = await startServer({ limits: { chat: { windowMs: 60_000, max: 1000 } } })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  for (let i = 1; i <= 120; i++) assert.equal((await a.post(`/api/chats/${b.id}`, { body: `m${i}` })).status, 200)
  const first = (await b.get(`/api/chats/${a.id}`)).json
  assert.deepEqual([first.messages.length, first.messages[0].body, first.messages.at(-1).body, first.hasMore], [50, 'm71', 'm120', true])
  const older = (await b.get(`/api/chats/${a.id}?before=${first.messages[0].id}`)).json
  assert.deepEqual([older.messages.length, older.messages[0].body, older.messages.at(-1).body, older.hasMore], [50, 'm21', 'm70', true])
  const oldest = (await b.get(`/api/chats/${a.id}?before=${older.messages[0].id}`)).json
  assert.deepEqual([oldest.messages.length, oldest.messages[0].body, oldest.hasMore], [20, 'm1', false])

  const limited = await startServer({ repo: s.repo, limits: { chat: { windowMs: 60_000, max: 3 } } })
  t.after(limited.close)
  const bob = limited.browser()
  await bob.login('bob@example.com')
  const results = []
  for (let i = 0; i < 4; i++) results.push((await bob.post(`/api/chats/${a.id}`, { body: `r${i}` })).status)
  assert.deepEqual(results, [200, 200, 200, 429])

  // Accounts without a username can't use messages yet.
  const admin = await s.user('owner@example.com', { role: 'admin' })
  const added = await admin.post('/api/admin/users', { email: 'nouser@example.com', password: 'a fine password 2026' })
  assert.equal(added.status, 200)
  const nouser = s.browser()
  await nouser.login('nouser@example.com', 'a fine password 2026')
  assert.deepEqual([(await nouser.get('/api/chats')).status, (await nouser.get('/api/chats')).json.needsUsername], [403, true])
})

test('messages: edit your own within 10 minutes; the other side sees the change through ?since=', async (t) => {
  let clock = Date.parse('2026-11-20T10:00:00.000Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  const sent = (await a.post(`/api/chats/${b.id}`, { body: 'See you at 5' })).json.message
  const reply = (await b.post(`/api/chats/${a.id}`, { body: 'ok' })).json.message
  const bobView = (await b.get(`/api/chats/${a.id}`)).json
  assert.equal(typeof bobView.version, 'number')

  clock += 9 * 60 * 1000 // 9 minutes later: still editable
  const edited = await a.request(`/api/chats/${b.id}/messages/${sent.id}`, { method: 'PATCH', body: { body: 'See you at 6' } })
  assert.equal(edited.status, 200)
  assert.deepEqual([edited.json.message.body, Boolean(edited.json.message.editedAt), edited.json.message.version > sent.version], ['See you at 6', true, true])
  const changes = (await b.get(`/api/chats/${a.id}?since=${bobView.version}`)).json
  assert.deepEqual(changes.messages.map((m) => [m.id, m.body, Boolean(m.editedAt)]), [[sent.id, 'See you at 6', true]], 'only the change comes back')
  assert.ok(changes.version > bobView.version)
  assert.deepEqual((await b.get(`/api/chats/${a.id}?since=${changes.version}`)).json.messages, [], 'nothing new after that')

  assert.equal((await a.request(`/api/chats/${b.id}/messages/${reply.id}`, { method: 'PATCH', body: { body: 'hacked' } })).status, 404, "not someone else's")
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${sent.id}`, { method: 'PATCH', body: { body: '  ' } })).status, 400)
  assert.equal((await a.request(`/api/chats/${b.id}/messages/abc`, { method: 'PATCH', body: { body: 'x' } })).status, 400)

  clock += 2 * 60 * 1000 // 11 minutes after sending: too late
  const late = await a.request(`/api/chats/${b.id}/messages/${sent.id}`, { method: 'PATCH', body: { body: 'See you at 7' } })
  assert.deepEqual([late.status, late.json.editable], [403, false])
  assert.match(late.json.error, /10 minutes/)
  assert.equal((await b.get(`/api/chats/${a.id}`)).json.messages[0].body, 'See you at 6')

  // A fresh message, but they no longer follow each other: no edits either.
  const fresh = (await a.post(`/api/chats/${b.id}`, { body: 'one more' })).json.message
  await a.post('/api/friends/unfollow', { userId: b.id })
  const cannot = await a.request(`/api/chats/${b.id}/messages/${fresh.id}`, { method: 'PATCH', body: { body: 'changed' } })
  assert.deepEqual([cannot.status, cannot.json.canMessage], [403, false])
})

test('messages: delete for everyone erases the text for both; delete for me and clear chat only affect you', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  const m1 = (await a.post(`/api/chats/${b.id}`, { body: 'first' })).json.message
  const m2 = (await a.post(`/api/chats/${b.id}`, { body: 'oops, wrong chat' })).json.message
  const m3 = (await b.post(`/api/chats/${a.id}`, { body: 'hello' })).json.message
  const bobBefore = (await b.get(`/api/chats/${a.id}`)).json

  // Delete for everyone: only your own; a tombstone stays in place for both, without the text.
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${m3.id}?for=everyone`, { method: 'DELETE' })).status, 403, "not bob's message")
  const gone = await a.request(`/api/chats/${b.id}/messages/${m2.id}?for=everyone`, { method: 'DELETE' })
  assert.deepEqual([gone.status, gone.json.message.deleted, gone.json.message.body], [200, true, ''])
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${m2.id}?for=everyone`, { method: 'DELETE' })).status, 200, 'deleting twice is fine')
  const bobSees = (await b.get(`/api/chats/${a.id}?since=${bobBefore.version}`)).json.messages
  assert.deepEqual(bobSees.map((m) => [m.id, m.deleted, m.body]), [[m2.id, true, '']])
  assert.equal(JSON.stringify((await b.get(`/api/chats/${a.id}`)).json).includes('wrong chat'), false, 'the text is gone')
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${m2.id}`, { method: 'PATCH', body: { body: 'x' } })).status, 409, 'no editing a deleted message')
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${m1.id}?for=nobody`, { method: 'DELETE' })).status, 400)

  // Delete for me: hidden only for bob; alice still sees it.
  assert.equal((await b.request(`/api/chats/${a.id}/messages/${m1.id}?for=me`, { method: 'DELETE' })).status, 200)
  assert.deepEqual((await b.get(`/api/chats/${a.id}`)).json.messages.map((m) => m.id), [m2.id, m3.id])
  assert.deepEqual((await a.get(`/api/chats/${b.id}`)).json.messages.map((m) => m.id), [m1.id, m2.id, m3.id])
  assert.equal((await b.request(`/api/chats/${a.id}/messages/999999?for=me`, { method: 'DELETE' })).status, 404)

  // An unread message that gets deleted no longer counts as unread.
  const m4 = (await a.post(`/api/chats/${b.id}`, { body: 'unread then deleted' })).json.message
  assert.deepEqual((await b.get('/api/chats/unread')).json, { unread: 1 })
  await a.request(`/api/chats/${b.id}/messages/${m4.id}?for=everyone`, { method: 'DELETE' })
  assert.deepEqual((await b.get('/api/chats/unread')).json, { unread: 0 })
  const preview = (await b.get('/api/chats')).json.chats[0].last
  assert.deepEqual([preview.deleted, preview.body], [true, ''])

  // Clear chat: bob's side empties, alice keeps everything; new messages show up again.
  const cleared = await b.post(`/api/chats/${a.id}/clear`)
  assert.equal(cleared.status, 200)
  assert.deepEqual((await b.get(`/api/chats/${a.id}`)).json.messages, [])
  assert.equal((await a.get(`/api/chats/${b.id}`)).json.messages.length, 4)
  assert.deepEqual((await b.get('/api/chats')).json.chats.map((c) => [c.username, c.last]), [['alice', null]], 'still listed: they can message')
  await a.post(`/api/chats/${b.id}`, { body: 'after the clear' })
  assert.deepEqual((await b.get(`/api/chats/${a.id}`)).json.messages.map((m) => m.body), ['after the clear'])

  // Cleared and no longer connected: the conversation leaves bob's list.
  await b.post(`/api/chats/${a.id}/clear`)
  await b.post('/api/friends/remove', { userId: a.id })
  assert.deepEqual((await b.get('/api/chats')).json.chats, [])
  assert.equal((await a.get('/api/chats')).json.chats.length, 1, "alice still has her copy")
})

// A file of `size` bytes that starts like a real file of that type.
function fakeFile(type, size) {
  const heads = {
    'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'image/jpeg': [0xff, 0xd8, 0xff, 0xe0],
    'application/pdf': [...Buffer.from('%PDF-1.7')],
  }
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) % 251
  Buffer.from(heads[type] ?? []).copy(buf, 0)
  return buf
}

/** Upload a whole file the way the browser does: start, then each 1 MB piece. */
async function upload(who, toId, { name, type, data }) {
  const start = await who.post(`/api/chats/${toId}/attachments`, { name, type, size: data.length })
  if (start.status !== 200) return start
  for (let i = 0; i < start.json.parts; i++) {
    const piece = data.subarray(i * start.json.partSize, (i + 1) * start.json.partSize)
    const put = await who.request(`/api/chats/${toId}/attachments/${start.json.attachmentId}/parts/${i}`, {
      method: 'PUT',
      raw: piece,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    if (put.status !== 200) return put
  }
  return start
}

test('attachments: PDFs and images up to 5 MB travel in 1 MB pieces; only the two people can fetch them', async (t) => {
  const s = await startServer({ attachmentQuota: 13 * 1024 * 1024 })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  const c = await s.user('carol@example.com')
  const png = fakeFile('image/png', 2.5 * 1024 * 1024)

  const early = await a.post(`/api/chats/${b.id}/attachments`, { name: 'x.png', type: 'image/png', size: 10 })
  assert.deepEqual([early.status, early.json.canMessage], [403, false], 'not connected yet')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })

  // What is refused before anything is stored.
  for (const [body, why] of [
    [{ name: 'evil.svg', type: 'image/svg+xml', size: 100 }, 'svg'],
    [{ name: 'a.exe', type: 'application/x-msdownload', size: 100 }, 'exe'],
    [{ name: 'big.pdf', type: 'application/pdf', size: 5 * 1024 * 1024 + 1 }, 'over 5 MB'],
    [{ name: 'empty.pdf', type: 'application/pdf', size: 0 }, 'empty'],
  ]) {
    assert.equal((await a.post(`/api/chats/${b.id}/attachments`, body)).status, 400, why)
  }

  // A 2.5 MB image: three pieces, sent with a caption.
  const start = await upload(a, b.id, { name: '../../Screenshot\u0007 2026.png', type: 'image/png', data: png })
  assert.equal(start.status, 200)
  assert.deepEqual([start.json.parts, start.json.partSize], [3, 1024 * 1024])
  const id = start.json.attachmentId
  const piece = (who, i, data, type = 'application/octet-stream') =>
    who.request(`/api/chats/${b.id}/attachments/${id}/parts/${i}`, { method: 'PUT', raw: data, headers: { 'Content-Type': type } })
  assert.equal((await piece(a, 3, png.subarray(0, 10))).status, 400, 'no fourth piece')
  assert.equal((await piece(a, 0, png.subarray(0, 10))).status, 400, 'wrong size')
  assert.equal((await piece(a, 0, png.subarray(0, 1024 * 1024), 'text/plain')).status, 415, 'raw bytes only as octet-stream')
  assert.equal((await c.request(`/api/chats/${a.id}/attachments/${id}/parts/0`, { method: 'PUT', raw: png.subarray(0, 1024 * 1024), headers: { 'Content-Type': 'application/octet-stream' } })).status, 404, 'carol: not her upload')

  const sent = await a.post(`/api/chats/${b.id}`, { body: 'my screenshot', attachmentId: id })
  assert.equal(sent.status, 200, sent.json?.error)
  assert.deepEqual(sent.json.message.attachment, { id, name: '.._.._Screenshot 2026.png', type: 'image/png', size: png.length, parts: 3 })
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: id })).status, 409, 'a file is sent once')
  assert.equal((await piece(a, 0, png.subarray(0, 1024 * 1024))).status, 409, 'and never changed afterwards')

  // Bob fetches the three pieces and gets the exact file back; carol gets nothing.
  const msg = (await b.get(`/api/chats/${a.id}`)).json.messages[0]
  assert.deepEqual(msg.attachment.parts, 3)
  const pieces = []
  for (let i = 0; i < 3; i++) {
    const got = await b.bytes(`/api/chats/${a.id}/attachments/${id}/parts/${i}`)
    assert.equal(got.status, 200)
    pieces.push(got.buffer)
  }
  assert.equal(Buffer.concat(pieces).equals(png), true, 'byte for byte')
  assert.equal((await c.bytes(`/api/chats/${a.id}/attachments/${id}/parts/0`)).status, 404)
  assert.equal((await b.bytes(`/api/chats/${a.id}/attachments/${id}/parts/7`)).status, 404)
  assert.deepEqual((await b.get('/api/chats')).json.chats[0].last.file, { name: '.._.._Screenshot 2026.png', type: 'image/png' })

  // A file that isn't what it claims, or isn't finished, can't be sent.
  const fake = await upload(a, b.id, { name: 'photo.png', type: 'image/png', data: Buffer.from('this is not a png at all') })
  const refused = await a.post(`/api/chats/${b.id}`, { attachmentId: fake.json.attachmentId })
  assert.deepEqual([refused.status, /isn't a real PDF or image/.test(refused.json.error)], [400, true])
  const half = await a.post(`/api/chats/${b.id}/attachments`, { name: 'doc.pdf', type: 'application/pdf', size: 2 * 1024 * 1024 })
  const pdf = fakeFile('application/pdf', 2 * 1024 * 1024)
  await a.request(`/api/chats/${b.id}/attachments/${half.json.attachmentId}/parts/0`, { method: 'PUT', raw: pdf.subarray(0, 1024 * 1024), headers: { 'Content-Type': 'application/octet-stream' } })
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: half.json.attachmentId })).status, 400, 'only half uploaded')
  assert.equal((await b.post(`/api/chats/${a.id}`, { attachmentId: half.json.attachmentId })).status, 404, "bob can't send alice's upload")

  // The name always ends in the real type's extension: a PDF named .html downloads as .html.pdf.
  const renamed = await upload(a, b.id, { name: 'invoice.html', type: 'application/pdf', data: fakeFile('application/pdf', 2048) })
  const renamedMsg = (await a.post(`/api/chats/${b.id}`, { attachmentId: renamed.json.attachmentId })).json.message
  assert.equal(renamedMsg.attachment.name, 'invoice.html.pdf')

  // Deleting for everyone erases the file; hiding or clearing takes it away from that side only.
  const pdfStart = await upload(a, b.id, { name: 'resume.pdf', type: 'application/pdf', data: fakeFile('application/pdf', 300 * 1024) })
  const pdfMsg = (await a.post(`/api/chats/${b.id}`, { attachmentId: pdfStart.json.attachmentId })).json.message
  assert.equal(pdfMsg.body, '', 'no caption needed')
  await b.request(`/api/chats/${a.id}/messages/${pdfMsg.id}?for=me`, { method: 'DELETE' })
  assert.equal((await b.bytes(`/api/chats/${a.id}/attachments/${pdfStart.json.attachmentId}/parts/0`)).status, 404, 'hidden for bob')
  assert.equal((await a.bytes(`/api/chats/${b.id}/attachments/${pdfStart.json.attachmentId}/parts/0`)).status, 200, 'alice still has it')
  const deleted = await a.request(`/api/chats/${b.id}/messages/${sent.json.message.id}?for=everyone`, { method: 'DELETE' })
  assert.deepEqual([deleted.json.message.deleted, deleted.json.message.attachment], [true, null])
  assert.equal((await a.bytes(`/api/chats/${b.id}/attachments/${id}/parts/0`)).status, 404, 'the file is gone for both')
  await a.post(`/api/chats/${b.id}/clear`)
  assert.equal((await a.bytes(`/api/chats/${b.id}/attachments/${pdfStart.json.attachmentId}/parts/0`)).status, 404, 'cleared on her side')

  // Everyone has a storage limit for the files they send (13 MB in this test; unsent uploads count too).
  const big = fakeFile('application/pdf', 5 * 1024 * 1024)
  for (let i = 0; i < 2; i++) {
    const up = await upload(a, b.id, { name: `big${i}.pdf`, type: 'application/pdf', data: big })
    assert.equal(up.status, 200)
    assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: up.json.attachmentId })).status, 200)
  }
  const over = await a.post(`/api/chats/${b.id}/attachments`, { name: 'one-more.pdf', type: 'application/pdf', size: 3 * 1024 * 1024 })
  assert.equal(over.status, 413)

  // Cross-site uploads stay blocked, raw or not.
  const crossSite = await a.request(`/api/chats/${b.id}/attachments/${id}/parts/0`, {
    method: 'PUT',
    raw: png.subarray(0, 10),
    headers: { 'Content-Type': 'application/octet-stream', 'Sec-Fetch-Site': 'cross-site' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal((await a.request('/api/write', { method: 'POST', raw: 'x', headers: { 'Content-Type': 'application/octet-stream' } })).status, 415, 'raw bytes nowhere else')
})

// ---------------------------------------------------------------- admin

test('admin: only the admin can manage users; add, reset, delete and sign-up switch work', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const admin = await s.user('owner@example.com', { role: 'admin' })
  const bob = await s.user('bob@example.com')
  const carol = await s.user('carol@example.com')
  await bob.post('/api/write', { upsert: [job('b1')] })
  await bob.post('/api/friends/request', { username: 'carol' })
  await carol.post('/api/friends/respond', { userId: bob.id, accept: true })

  for (const [method, url] of [['GET', '/api/admin/users'], ['POST', '/api/admin/users'], ['DELETE', `/api/admin/users/${carol.id}`], ['POST', `/api/admin/users/${carol.id}/reset-password`], ['POST', '/api/admin/settings']]) {
    assert.equal((await bob.request(url, { method, body: method === 'GET' ? undefined : { email: 'x@example.com', signupsOpen: false } })).status, 403, `${method} ${url}`)
  }

  const list = (await admin.get('/api/admin/users')).json
  assert.equal(list.signupsOpen, true)
  const bobRow = list.users.find((u) => u.email === 'bob@example.com')
  assert.deepEqual(
    { name: bobRow.name, username: bobRow.username, jobs: bobRow.jobs, followers: bobRow.followers, following: bobRow.following, role: bobRow.role },
    { name: 'Bob', username: 'bob', jobs: 1, followers: 0, following: 1, role: 'user' },
  )
  assert.equal(JSON.stringify(list).includes('password_hash') || JSON.stringify(list).includes('$argon2'), false, 'no hashes in the admin list')

  const added = await admin.post('/api/admin/users', { email: 'Dan@example.com' })
  assert.equal(added.status, 200)
  assert.match(added.json.temporaryPassword, /^[a-km-zA-HJ-NP-Z2-9]{18}$/)
  assert.deepEqual([added.json.user.username, added.json.user.mustChangePassword], ['', true], 'they choose their own username')
  const given = await admin.post('/api/admin/users', { email: 'erin@example.com', password: 'erin picked this 2026' })
  assert.deepEqual([given.status, given.json.user.username, given.json.temporaryPassword], [200, '', undefined])
  const dan = s.browser()
  const danLogin = await dan.login('dan@example.com', added.json.temporaryPassword)
  assert.equal(danLogin.json.user.mustChangePassword, true)
  assert.equal((await dan.post('/api/password', { currentPassword: added.json.temporaryPassword, newPassword: 'dan chose this one 2026' })).status, 200)
  assert.equal((await dan.get('/api/session')).json.user.mustChangePassword, false)
  assert.equal((await admin.post('/api/admin/users', { email: 'dan@example.com' })).json.field, 'email')

  const reset = await admin.post(`/api/admin/users/${bob.id}/reset-password`)
  assert.equal(reset.status, 200)
  assert.equal((await bob.get('/api/data')).status, 401, 'reset signs them out')
  assert.equal((await s.browser().login('bob@example.com', reset.json.temporaryPassword)).json.user.mustChangePassword, true)

  assert.equal((await admin.del(`/api/admin/users/${admin.id}`)).status, 400)
  assert.equal((await admin.del(`/api/admin/users/${carol.id}`)).status, 204)
  assert.equal((await carol.get('/api/data')).status, 401, "a deleted user's session ends")
  assert.equal((await s.browser().login('carol@example.com')).status, 401)
  const bobAgain = s.browser()
  await bobAgain.login('bob@example.com', reset.json.temporaryPassword)
  assert.deepEqual((await bobAgain.get('/api/friends')).json.following, [], 'follows with the deleted user are gone')
  assert.equal((await s.browser().get('/api/username?name=carol')).json.available, true, "a deleted user's username is free again")

  assert.deepEqual((await admin.post('/api/admin/settings', { signupsOpen: false })).json, { signupsOpen: false })
  assert.equal((await s.browser().signup('late@example.com')).status, 403)
})

test('changing your own password: needs the current one; signs out your other sessions', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const other = s.browser()
  await other.login('alice@example.com')
  assert.equal((await a.post('/api/password', { currentPassword: 'wrong password!!', newPassword: 'a new strong password' })).status, 403)
  assert.equal((await a.post('/api/password', { currentPassword: PASSWORD, newPassword: PASSWORD })).status, 400)
  assert.equal((await a.post('/api/password', { currentPassword: PASSWORD, newPassword: 'a new strong password' })).status, 200)
  assert.equal((await a.get('/api/data')).status, 200, 'this session continues')
  assert.equal((await other.get('/api/data')).status, 401, 'other sessions are signed out')
  assert.equal((await s.browser().login('alice@example.com', 'a new strong password')).status, 200)
})

// ---------------------------------------------------------------- sessions, CSRF, hosts, files

test('sessions expire, and logout ends them', async (t) => {
  let clock = Date.parse('2026-11-19T10:00:00Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  assert.equal((await a.get('/api/data')).status, 200)
  clock += 15 * 24 * 60 * 60 * 1000
  assert.equal((await a.get('/api/data')).status, 401)
  clock = Date.parse('2026-11-19T10:00:00Z')
  await a.login('alice@example.com')
  const out = await a.post('/api/logout')
  assert.equal(out.status, 204)
  assert.match(out.setCookie, /^jt_session=; .*Max-Age=0/)
})

test('cross-site and non-JSON writes are refused; security headers are set', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const write = (headers, extra = {}) => a.request('/api/write', { method: 'POST', body: {}, headers, ...extra })
  assert.equal((await write({ Origin: 'https://evil.example' })).status, 403)
  assert.equal((await write({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await write({ 'Content-Type': 'text/plain' }, { body: undefined, raw: '{}' })).status, 415)
  assert.equal((await write({ 'Content-Type': 'application/x-www-form-urlencoded' }, { body: undefined, raw: 'a=1' })).status, 415)
  assert.equal((await write({ Origin: 'https://evil.example' }, { body: undefined })).status, 403, 'bodyless cross-site writes are still refused')
  assert.equal((await write({ Origin: s.base, 'Sec-Fetch-Site': 'same-origin' })).status, 200)
  const r = await a.get('/api/session')
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/)
  assert.equal(r.headers.get('x-frame-options'), 'DENY')
  assert.equal(r.headers.get('cache-control'), 'no-store')
})

function rawGet(port, url, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers: { Host: host } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
}

test('requests for unknown host names are refused (DNS rebinding); the check can be switched off', async (t) => {
  const s = await startServer({ allowedHosts: ['localhost', '127.0.0.1', 'tracker.example'] })
  t.after(s.close)
  const port = new URL(s.base).port
  assert.equal(await rawGet(port, '/api/session', 'evil.example'), 403)
  assert.equal(await rawGet(port, '/api/session', `localhost:${port}`), 200)
  assert.equal(await rawGet(port, '/api/session', 'TRACKER.example'), 200)
  const open = await startServer({ allowedHosts: null })
  t.after(open.close)
  assert.equal(await rawGet(new URL(open.base).port, '/api/session', 'my-app.vercel.app'), 200)
})

test('dev file guard: private files are refused however the path is spelled', async (t) => {
  const root = path.resolve('/project')
  const app = express()
  app.use(privateFileGuard({ root, privatePaths: [path.join(root, 'data'), path.join(root, '.env'), path.join(root, 'server')] }))
  app.use((req, res) => res.send('served'))
  const { server, base } = await listen(app)
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const status = async (url) => (await fetch(`${base}${url}`)).status
  const fsRoot = root.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')
  for (const url of ['/data/job-tracker.db', '/DATA/Job-Tracker.DB', '/%64ata/x.txt', '/.env', '/server/app.js', `/@fs${fsRoot}/data/job-tracker.db`, '/data./x.txt', '/server/app.js.', '/data/job-tracker.db::$DATA']) {
    assert.equal(await status(url), 404, url)
  }
  for (const url of ['/', '/src/main.jsx', '/@vite/client', '/@id/virtual:thing']) assert.equal(await status(url), 200, url)
})

test('writes are validated', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  for (const body of [{ upsert: [{}] }, { upsert: 'x' }, { statuses: [] }, { remove: [42] }, []]) {
    assert.equal((await a.post('/api/write', body)).status, 400, JSON.stringify(body))
  }
  const longId = await a.post('/api/write', { upsert: [job('x'.repeat(500))] })
  assert.ok(longId.json.jobs.every((j) => j.id.length <= 200))
  assert.equal((await a.post('/api/write', { upsert: [{ ...job('j2'), injected: 'x' }] })).json.jobs.find((j) => j.id === 'j2').injected, undefined)
  // Oversized text is refused before anything parses it, and the server stays responsive.
  const started = Date.now()
  const crafted = await a.post('/api/write', { upsert: [job('j3', { referrerLinkedIn: 'a' + '/'.repeat(1_000_000) + 'b' })] })
  assert.deepEqual([crafted.status, /LinkedIn link is too long/.test(crafted.json.error)], [400, true])
  assert.equal((await a.post('/api/write', { upsert: [job('j4', { referrer: 'a.'.repeat(200) })] })).status, 400)
  assert.equal((await a.post('/api/write', { upsert: [job('j5', { notes: 'x'.repeat(20_001) })] })).status, 400)
  assert.equal((await a.post('/api/write', { statuses: [{ id: 's', label: 'x'.repeat(101), color: 'blue' }] })).status, 400)
  assert.ok(Date.now() - started < 3000, 'answered quickly')
  assert.equal((await a.get('/api/data')).status, 200)
})

// ---------------------------------------------------------------- database

test('migration: the old single-user database becomes user 1 (admin) with all its jobs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-migrate-'))
  try {
    const file = path.join(dir, 'job-tracker.db')
    const url = pathToFileURL(file).href
    const raw = createClient({ url })
    await raw.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    for (const statements of MIGRATIONS.slice(0, 2)) await raw.batch(statements, 'write')
    const ownerHash = await hashPassword(PASSWORD, pepper)
    await raw.batch(
      [
        "INSERT INTO meta (key, value) VALUES ('schemaVersion', '2'), ('revision', '7'), ('statusesVersion', '2')",
        { sql: "INSERT INTO account (id, email, password_hash, updated_at) VALUES (1, 'Owner@Example.com', ?, '2026-11-19T00:00:00Z')", args: [ownerHash] },
        "INSERT INTO jobs (id, company, role, notes, created_at, updated_at) VALUES ('old-1', 'Acme', 'SDE', 'kept', '2026-11-01', '2026-11-01')",
        "INSERT INTO statuses (id, label, color, position) VALUES ('s1', 'Custom', 'red', 0)",
        "INSERT INTO sessions (token_hash, created_at, expires_at) VALUES ('old-session', 1, 9999999999999)",
      ],
      'write',
    )
    raw.close()

    // Two servers starting at the same moment: one migrates, the other must cope.
    const r1 = openDatabase({ url, file })
    const r2 = openDatabase({ url, file })
    await Promise.all([r1.init(), r2.init()])
    const owner = await r1.getUserByEmail('owner@example.com')
    assert.equal(owner.id, 1)
    assert.equal(owner.role, 'admin')
    assert.deepEqual([owner.username, owner.name], ['', ''], 'the owner chooses a name and username at the next sign-in')
    assert.equal(await verifyPassword(owner.passwordHash, PASSWORD, pepper), true)
    const state = await r2.readState(1)
    assert.equal(state.revision, 7)
    assert.deepEqual(state.jobs.map((j) => [j.id, j.notes]), [['old-1', 'kept']])
    assert.deepEqual(state.statuses, [{ id: 's1', label: 'Custom', color: 'red' }])
    assert.equal(await r1.sessionUser('old-session', 0), null, 'old sessions are signed out')
    const next = await r1.createUser({ email: 'new@example.com', passwordHash: 'x' })
    assert.equal(next.id, 2)
    assert.deepEqual((await r1.readState(2)).jobs, [], 'new users start empty')
    r1.close()
    r2.close()
  } finally {
    removeDir(dir)
  }
})

test('migration: email-based connections (v3) become follows by user id; nobody is given a username', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-migrate-'))
  try {
    const file = path.join(dir, 'job-tracker.db')
    const url = pathToFileURL(file).href
    const raw = createClient({ url })
    await raw.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    for (const statements of MIGRATIONS.slice(0, 3)) await raw.batch(statements, 'write')
    await raw.batch(
      [
        "INSERT INTO meta (key, value) VALUES ('schemaVersion', '3')",
        `INSERT INTO users (id, email, password_hash, role, created_at) VALUES
           (1, 'a@example.com', 'x', 'admin', '2026-11-01'), (2, 'b@example.com', 'x', 'user', '2026-11-01'), (3, 'c@example.com', 'x', 'user', '2026-11-01')`,
        `INSERT INTO connections (viewer_id, owner_email, status, created_at) VALUES
           (1, 'b@example.com', 'accepted', '2026-11-02'), (3, 'a@example.com', 'pending', '2026-11-03'), (2, 'gone@example.com', 'pending', '2026-11-03')`,
      ],
      'write',
    )
    raw.close()
    const repo = openDatabase({ url, file })
    const lists = await repo.listConnections(1)
    assert.deepEqual(lists.following.map((p) => p.userId), [2])
    assert.deepEqual(lists.requests.map((p) => p.userId), [3])
    assert.deepEqual((await repo.listConnections(2)).followers.map((p) => p.userId), [1])
    assert.deepEqual((await repo.listConnections(2)).requested, [], 'requests to unknown emails are dropped')
    assert.equal((await repo.getUserById(1)).username, '', 'no generated usernames')
    assert.deepEqual(await repo.allUsernames(), [])
    repo.close()
  } finally {
    removeDir(dir)
  }
})

test('a sign-in checked against an old password cannot start a session after a password change', async () => {
  const repo = memoryDb()
  const oldHash = await hashPassword(PASSWORD, pepper)
  const u = await repo.createUser({ email: 'a@example.com', passwordHash: oldHash })
  await repo.setPassword(u.id, await hashPassword('a brand new password!', pepper))
  assert.equal(await repo.createSession('token-hash', u.id, 1, 2, oldHash), false)
  repo.close()
})

test('weaker stored hashes are upgraded at the next sign-in', async (t) => {
  const repo = memoryDb()
  await repo.createUser({ email: 'a@example.com', passwordHash: await hash(PASSWORD, { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1, secret: pepper }) })
  const s = await startServer({ repo })
  t.after(s.close)
  assert.equal((await s.browser().login('a@example.com')).status, 200)
  assert.match((await repo.getUserByEmail('a@example.com')).passwordHash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/)
})

test('Vercel without a database answers every API call with a clear message', async (t) => {
  const { server, base } = await listen(createMisconfiguredApp('The database is not connected.'))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const res = await fetch(`${base}/api/session`)
  assert.equal(res.status, 503)
  assert.deepEqual(await res.json(), { error: 'The database is not connected.' })
})

test('CSV export neutralises spreadsheet formulas', () => {
  const csv = jobsCsv([{ company: '=HYPERLINK("http://evil")', role: '+1', notes: '- note', referrer: '@x' }], new Map())
  const row = csv.replace(/^﻿/, '').split('\r\n')[1]
  assert.ok(row.startsWith(`"'=HYPERLINK(""http://evil"")",'+1,`), row)
})

// ---------------------------------------------------------------- command line

test('sign-in limit: signing in to your own account does not wipe failed guesses at other accounts', async (t) => {
  const s = await startServer({ limits: { login: { windowMs: 60_000, max: 5 } } })
  t.after(s.close)
  await s.user('victim@example.com')
  await s.user('attacker@example.com')
  const guesser = s.browser()
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 2; i++) assert.equal((await guesser.login('victim@example.com', 'not the right password')).status, 401)
    assert.equal((await s.browser().login('attacker@example.com')).status, 200, 'own sign-in works')
  }
  assert.equal((await guesser.login('victim@example.com', 'not the right password')).status, 401, '5th failure in the window')
  assert.equal((await guesser.login('victim@example.com', 'not the right password')).status, 429, 'the limit still applies')
})

test('the pepper fingerprint: a sign-up under a wrong pepper does not lock out existing accounts', async (t) => {
  const repo = memoryDb()
  // An upgraded database: accounts exist, no fingerprint stored yet.
  await repo.createUser({ email: 'owner@example.com', name: 'Owner', username: 'owner', passwordHash: await hashPassword(PASSWORD, pepper), role: 'admin' })
  const wrongPepper = randomBytes(32)
  const wrong = await startServer({ repo, getPepper: () => wrongPepper })
  t.after(wrong.close)
  assert.equal((await wrong.browser().login('owner@example.com')).status, 401)
  assert.equal((await wrong.browser().signup('newbie@example.com')).status, 200)
  assert.equal(await repo.getSetting('pepperFingerprint'), null, 'a sign-up does not vouch for the pepper')
  const right = await startServer({ repo })
  t.after(right.close)
  assert.equal((await right.browser().login('owner@example.com')).status, 200, 'the owner signs in once the right pepper is back')
  assert.equal(await repo.getSetting('pepperFingerprint'), pepperFingerprint(pepper), "the admin's sign-in records it")

  // On an empty database, the very first sign-up records it (no other password exists).
  const fresh = await startServer()
  t.after(fresh.close)
  await fresh.user('solo@example.com')
  assert.equal(await fresh.repo.getSetting('pepperFingerprint'), pepperFingerprint(pepper))
  await fresh.user('second@example.com')
  assert.equal(await fresh.repo.getSetting('pepperFingerprint'), pepperFingerprint(pepper))
})

test('Bloom filter: a check that joins an older rebuild never reports a taken name as free', async () => {
  const names = ['carol']
  let version = 1
  let release = null
  const repo = {
    usernamesVersion: async () => String(version),
    usernameSnapshot: async () => {
      const snapshot = { version, names: [...names] }
      if (version === 2) await new Promise((resolve) => (release = resolve)) // hold this rebuild
      return snapshot
    },
    usernameExists: async (name) => names.includes(name),
  }
  const index = createUsernameIndex(repo)
  assert.equal(await index.isTaken('carol'), true)
  names.push('dave')
  version = 2
  const first = index.isTaken('someone') // starts a rebuild of version 2, which is held
  await new Promise((resolve) => setImmediate(resolve))
  names.push('erin')
  version = 3
  const second = index.isTaken('erin') // joins the older rebuild
  await new Promise((resolve) => setImmediate(resolve))
  release()
  assert.equal(await second, true, 'erin exists, so she is taken')
  assert.equal(await first, false)
  assert.equal((await index.suggest('erin')).includes('erin'), false)
})

test('display names: invisible or hidden characters are refused; names in any script are fine', () => {
  const bad = ['​', '⁠', 'ㅤ', 'ᅟ', '⠀', '­', '᠎', '️', '́', 'Alice\u{E0068}\u{E0069}', '‍', '‌‌‌', 'Bo​b']
  for (const name of bad) assert.notEqual(nameProblem(normalizeName(name)), null, JSON.stringify(name))
  const good = ['Alice', 'José Ñúñez', 'प्रिया शर्मा', 'محمد علی', '李小龙', 'Zoë 👩‍💻', "O'Brien-Smith", 'می‌خواهم']
  for (const name of good) assert.equal(nameProblem(normalizeName(name)), null, name)
})

test('migrations: a slow instance cannot re-run an old migration over a newer schema', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-migrate-'))
  try {
    const file = path.join(dir, 'job-tracker.db')
    const url = pathToFileURL(file).href
    const repo = openDatabase({ url, file })
    await repo.init()
    repo.close()
    const raw = createClient({ url })
    // Batches planned when the database was still at version 0 or 1 (a second instance that read it early).
    await assert.rejects(raw.batch(migrationBatch(0), 'write'))
    await assert.rejects(raw.batch(migrationBatch(1), 'write'))
    const version = (await raw.execute("SELECT value FROM meta WHERE key = 'schemaVersion'")).rows[0].value
    assert.equal(version, String(MIGRATIONS.length), 'the version never goes backwards')
    assert.equal(Number((await raw.execute("SELECT count(*) AS n FROM sqlite_master WHERE name = 'account'")).rows[0].n), 0, 'dropped tables stay dropped')
    raw.close()
  } finally {
    removeDir(dir)
  }
})

test('set-password command: creates the admin and the pepper; refuses a mismatching pepper', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-test-'))
  try {
    const envFile = path.join(dir, '.env')
    const env = { ...process.env, DATA_DIR: dir, JOB_TRACKER_ENV_FILE: envFile }
    for (const key of ['JOB_TRACKER_PEPPER', 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'MSYSTEM']) delete env[key]
    const run = (input, args = [], extraEnv = {}) =>
      spawnSync(process.execPath, ['server/set-password.js', ...args], { cwd: ROOT, env: { ...env, ...extraEnv }, input, encoding: 'utf8' })

    const tooShort = run('owner@example.com\nshort\nshort\n')
    assert.notEqual(tooShort.status, 0)
    assert.match(tooShort.stderr, /at least 12/)
    assert.equal(existsSync(envFile), false, 'no pepper written for a rejected password')

    const ok = run(`owner@example.com\n${PASSWORD}\n${PASSWORD}\n`)
    assert.equal(ok.status, 0, ok.stderr)
    const pepperValue = readFileSync(envFile, 'utf8').match(/^JOB_TRACKER_PEPPER=(.+)$/m)?.[1]
    assert.equal(Buffer.from(pepperValue, 'base64').length, 32)

    const dbFile = path.join(dir, 'job-tracker.db')
    const repo = openDatabase({ url: pathToFileURL(dbFile).href, file: dbFile })
    const admin = await repo.getUserByEmail('owner@example.com')
    assert.equal(admin.role, 'admin')
    assert.equal(admin.username, '', 'the admin picks a username at first sign-in')
    assert.match(ok.stdout, /choose your name and username/)
    assert.equal(await verifyPassword(admin.passwordHash, PASSWORD, Buffer.from(pepperValue, 'base64')), true)
    assert.equal(await repo.getSetting('pepperFingerprint'), pepperFingerprint(Buffer.from(pepperValue, 'base64')))
    repo.close()
    assert.equal(readFileSync(dbFile).includes(pepperValue), false, 'the pepper is never stored in the database')

    const moved = run(`new-owner@example.com\n${PASSWORD}\n`)
    assert.equal(moved.status, 0, moved.stderr)
    assert.match(moved.stdout, /Moved the admin login from owner@example\.com to new-owner@example\.com/)
    const after = openDatabase({ url: pathToFileURL(dbFile).href, file: dbFile })
    assert.equal(await after.countAdmins(), 1, 'never a second admin')
    assert.equal((await after.getUserByEmail('new-owner@example.com'))?.id, admin.id, 'the same account, moved')
    assert.equal(await after.getUserByEmail('owner@example.com'), null, 'the old login is gone')
    await after.createUser({ email: 'bob@example.com', passwordHash: 'x' })
    after.close()
    const taken = run(`bob@example.com\n${PASSWORD}\n`)
    assert.notEqual(taken.status, 0)
    assert.match(taken.stderr, /already belongs to another account/)

    const otherPepper = run(`owner@example.com\n${PASSWORD}\n`, [], { JOB_TRACKER_PEPPER: randomBytes(32).toString('base64') })
    assert.notEqual(otherPepper.status, 0)
    assert.match(otherPepper.stderr, /not the one this database's passwords were made with/)

    // A Vercel pull with a hidden pepper ("[SENSITIVE]") is treated as missing, not as a bad pepper.
    const pulled = path.join(dir, 'vercel.env')
    writeFileSync(pulled, `TURSO_DATABASE_URL="${pathToFileURL(dbFile).href.replace('file:', 'libsql:')}"\nJOB_TRACKER_PEPPER="[SENSITIVE]"\n`)
    const hidden = run(`owner@example.com\n${PASSWORD}\n`, [`--env=${pulled}`])
    assert.notEqual(hidden.status, 0)
    assert.match(hidden.stderr, /Vercel keeps Sensitive values hidden/)
    assert.doesNotMatch(hidden.stderr, /npm run pepper/)

    writeFileSync(path.join(dir, 'empty.env'), 'SOMETHING=else\n')
    const noRemote = run(`owner@example.com\n${PASSWORD}\n`, [`--env=${path.join(dir, 'empty.env')}`])
    assert.match(noRemote.stderr, /No Turso database address/)
  } finally {
    removeDir(dir)
  }
})
