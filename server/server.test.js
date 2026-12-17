import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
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
import { MIGRATIONS, UPGRADE_WINDOW_MS, migrationBatch, openDatabase, signUpgradeRecord } from './db.js'
import { createMessageBox, messageKey, unseal } from './crypto.js'
import { BloomFilter, createUsernameIndex } from './bloom.js'
import { nameProblem, normalizeName } from '../src/lib/username.js'
import { hashPassword, needsRehash, passwordProblem, temporaryPassword, verifyPassword } from './password.js'
import { jobsCsv } from '../src/lib/io.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const PASSWORD = 'correct horse battery staple'
const pepper = randomBytes(32)
/** Encrypts and decrypts stored messages the way a server with `pepper` does. */
const box = createMessageBox(pepper)
const memoryDb = () => openDatabase({ url: ':memory:' })
/** The profile details of someone who hasn't added any. */
const noDetails = { avatarVersion: 0, company: '', jobTitle: '', college: '' }
/** A new account's notification and suggestion settings: all on; the email not confirmed yet. */
const newSettings = { notifyBell: true, notifyEmail: true, emailVerified: false, suggestMe: true }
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

/** A server plus independent browsers (cookie jars; one can start with a session cookie from elsewhere). */
async function startServer({ repo = memoryDb(), ...options } = {}) {
  const app = createApp({ repo, getPepper: () => pepper, ...options })
  const { server, base } = await listen(app)
  function browser({ cookie: initialCookie = '' } = {}) {
    let cookie = initialCookie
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
        return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) }
      },
      cookie: () => cookie,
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
  return { base, repo, app, browser, user, close: () => new Promise((resolve) => server.close(resolve)) }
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
    createdAt: ok.json.user.createdAt, ...noDetails, showPresence: true, ...newSettings,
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
    createdAt: res.json.user.createdAt, ...noDetails, showPresence: true, ...newSettings,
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
  assert.deepEqual(view.json.owner, { userId: b.id, username: 'bob', name: 'Bob', ...noDetails, followsYou: false })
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
  assert.deepEqual(found[0], { userId: b.id, username: 'bob', name: 'Bob', ...noDetails, following: 'no', blocked: false })
  assert.equal(JSON.stringify(found).includes('@example.com'), false, 'no emails in search results')
  assert.deepEqual((await a.get('/api/people?q=chen')).json.people.map((p) => p.username), ['bobby_c'], 'by name')
  assert.deepEqual((await a.get('/api/people?q=%40BOBBY')).json.people.map((p) => p.username), ['bobby_c'])
  assert.deepEqual((await a.get('/api/people?q=b')).json.people, [], 'at least 2 characters')
  assert.deepEqual((await a.get('/api/people?q=al')).json.people, [], 'not yourself')
  assert.deepEqual((await a.get('/api/people?q=b%25')).json.people, [], '% is not a wildcard')
  assert.deepEqual((await a.get('/api/people?q=bo_')).json.people.map((p) => p.username), [], '_ is not a wildcard')

  const profile = await a.get('/api/people/bob')
  assert.deepEqual(profile.json, {
    userId: b.id, username: 'bob', name: 'Bob', ...noDetails, presence: null, isYou: false, following: 'no', followsYou: false, requestedYou: false,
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
  const { presence, ...person } = open.person
  assert.deepEqual(person, { userId: a.id, username: 'alice', name: 'Alice', ...noDetails })
  assert.equal(presence.online, true, 'connected, and both share their online status')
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
    'image/webp': [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBPVP8 ')],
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

  // A file that isn't what it claims is refused when its first piece arrives (and thrown away); one that
  // isn't finished can't be sent.
  const fake = await upload(a, b.id, { name: 'photo.png', type: 'image/png', data: Buffer.from('this is not a png at all') })
  assert.deepEqual([fake.status, /isn't a real PDF or image/.test(fake.json.error)], [400, true])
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

// ---------------------------------------------------------------- messages and files: races, expiry, syncing

const MB = 1024 * 1024

/** Alice and Bob, who may message each other (Alice follows Bob). */
async function chatPair(s) {
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await a.post('/api/friends/request', { userId: b.id })
  await b.post('/api/friends/respond', { userId: a.id, accept: true })
  return [a, b]
}

const putPiece = (who, toId, id, i, data) =>
  who.request(`/api/chats/${toId}/attachments/${id}/parts/${i}`, { method: 'PUT', raw: data, headers: { 'Content-Type': 'application/octet-stream' } })

/** An upload's row whatever its age, or null once it is gone. */
const uploadRow = (s, id) => s.repo.attachmentStatus(id, '')

/** A copy of these bytes with a web page written over the start. */
function asWebPage(bytes) {
  const copy = Buffer.from(bytes)
  copy.write('<!doctype html><script>alert(document.domain)</script>')
  return copy
}

/**
 * Make every libSQL call in this process take a few milliseconds each way, like a round trip to Turso, so
 * parallel requests interleave between statements the way they do on Vercel. Undone when the test ends.
 */
function addLatency(t, ms = 3) {
  const probe = createClient({ url: ':memory:' })
  const proto = Object.getPrototypeOf(probe)
  probe.close()
  const originals = { execute: proto.execute, batch: proto.batch }
  const pause = () => new Promise((resolve) => setTimeout(resolve, ms * (0.5 + Math.random())))
  for (const name of Object.keys(originals)) {
    proto[name] = async function (...args) {
      await pause()
      const result = await originals[name].apply(this, args)
      await pause()
      return result
    }
  }
  t.after(() => Object.assign(proto, originals))
}

test('attachments: the type is checked as the first piece arrives and stored pieces never change, so the bytes checked are the bytes sent', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const png = fakeFile('image/png', 2 * MB + 100) // three pieces

  // Sending a piece again (a retry) is fine, but the first copy is the one kept.
  const id = (await upload(a, b.id, { name: 'photo.png', type: 'image/png', data: png })).json.attachmentId
  assert.equal((await putPiece(a, b.id, id, 0, fakeFile('image/png', MB).fill(0x42, 8))).status, 200)
  assert.equal((await putPiece(a, b.id, id, 1, Buffer.alloc(MB, 0x41))).status, 200)
  assert.equal((await putPiece(a, b.id, id, 2, png.subarray(2 * MB, 2 * MB + 99))).status, 400, 'another size')
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: id })).status, 200)
  const pieces = []
  for (let i = 0; i < 3; i++) pieces.push((await b.bytes(`/api/chats/${a.id}/attachments/${id}/parts/${i}`)).buffer)
  assert.equal(Buffer.concat(pieces).equals(png), true, 'bob gets the pieces as they were first stored')

  // A first piece that isn't the type the file claims is refused at once, even in place of a good one,
  // and the upload is thrown away.
  const swap = (await upload(a, b.id, { name: 'photo.png', type: 'image/png', data: png })).json.attachmentId
  const refused = await putPiece(a, b.id, swap, 0, asWebPage(png.subarray(0, MB)))
  assert.deepEqual([refused.status, /isn't a real PDF or image/.test(refused.json.error)], [400, true])
  assert.equal(await uploadRow(s, swap), null)
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: swap })).status, 404)

  // The race from the review: the first piece swapped while the file is being sent, with every database
  // call a round trip away. Whichever lands first, a web page is never what gets sent.
  addLatency(t)
  const small = png.subarray(0, MB + 100) // two pieces: quicker rounds
  for (let round = 0; round < 4; round++) {
    const race = (await upload(a, b.id, { name: 'race.png', type: 'image/png', data: small })).json.attachmentId
    const [sent, swapped] = await Promise.all([
      a.post(`/api/chats/${b.id}`, { attachmentId: race }),
      new Promise((resolve) => setTimeout(resolve, round * 4)).then(() => putPiece(a, b.id, race, 0, asWebPage(png.subarray(0, MB)))),
    ])
    assert.notEqual(swapped.status, 200, `round ${round}: the swap is refused`)
    assert.ok([200, 404].includes(sent.status), `round ${round}: ${sent.status}`)
    if (sent.status !== 200) continue // the swap came first, and threw the upload away
    const first = await b.bytes(`/api/chats/${a.id}/attachments/${race}/parts/0`)
    assert.equal(first.buffer.equals(png.subarray(0, MB)), true, `round ${round}: the checked bytes were sent`)
  }
})

test('attachments: an upload that is refused or abandoned stops counting against the quota at once', async (t) => {
  const s = await startServer({ attachmentQuota: 6 * MB, limits: { attach: { windowMs: 60_000, max: 100 } } })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const start = (size, type = 'application/pdf') => a.post(`/api/chats/${b.id}/attachments`, { name: 'file', type, size })

  // Twenty tries with a 5 MB "PNG" that isn't one: each is refused at its first piece and thrown away...
  for (let i = 0; i < 20; i++) {
    const fake = await start(5 * MB, 'image/png')
    assert.equal(fake.status, 200, `try ${i}`)
    assert.equal((await putPiece(a, b.id, fake.json.attachmentId, 0, Buffer.alloc(MB, 0x78))).status, 400)
  }
  // ...as is a file whose type only fails when it is sent (its first piece stored behind the server's back).
  const sneaky = (await start(1000, 'image/png')).json.attachmentId
  const behindTheBack = { uploader: a.id, recipient: b.id, id: sneaky, part: 0, data: Buffer.alloc(1000, 0x78), staleBefore: '', box }
  assert.equal(await s.repo.storeAttachmentPart(behindTheBack), 'stored')
  const refused = await a.post(`/api/chats/${b.id}`, { attachmentId: sneaky })
  assert.deepEqual([refused.status, /isn't a real PDF or image/.test(refused.json.error)], [400, true])
  assert.equal(await uploadRow(s, sneaky), null)

  // An upload abandoned halfway (say, a dropped connection) counts until it is thrown away, and its
  // uploader can do that at once.
  const pdf = fakeFile('application/pdf', 5 * MB)
  const half = (await start(5 * MB)).json.attachmentId
  assert.equal((await putPiece(a, b.id, half, 0, pdf.subarray(0, MB))).status, 200)
  const full = await start(5 * MB)
  assert.equal(full.status, 413)
  assert.equal(full.json.error, "Your files can take up 6 MB in all, and 5 MB is in use (5 MB of it by uploads that weren't sent, freed within a day). Delete some files you've sent (for everyone) to make room.")
  assert.equal((await b.del(`/api/chats/${a.id}/attachments/${half}`)).status, 404, "not bob's to throw away")
  assert.equal((await a.del(`/api/chats/${a.id}/attachments/${half}`)).status, 404, 'not to that person')
  assert.deepEqual((await a.del(`/api/chats/${b.id}/attachments/${half}`)).json, { ok: true })
  assert.equal(await uploadRow(s, half), null, 'pieces and all')
  assert.equal((await a.del(`/api/chats/${b.id}/attachments/${half}`)).status, 404, 'only once')
  const again = await upload(a, b.id, { name: 'cv.pdf', type: 'application/pdf', data: pdf })
  assert.equal(again.status, 200, 'the space is free at once')
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: again.json.attachmentId })).status, 200)
  assert.equal((await a.del(`/api/chats/${b.id}/attachments/${again.json.attachmentId}`)).status, 404, 'a sent file is not an upload to throw away')
  assert.notEqual(await uploadRow(s, again.json.attachmentId), null)
})

test('attachments: an upload not sent within a day has expired, even if nobody starts another one', async (t) => {
  let clock = Date.parse('2026-11-20T10:00:00.000Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const HOUR = 60 * 60 * 1000
  const png = fakeFile('image/png', MB + 10) // two pieces

  const slow = (await a.post(`/api/chats/${b.id}/attachments`, { name: 'slow.png', type: 'image/png', size: png.length })).json.attachmentId
  assert.equal((await putPiece(a, b.id, slow, 0, png.subarray(0, MB))).status, 200)
  const done = (await upload(a, b.id, { name: 'done.png', type: 'image/png', data: png })).json.attachmentId
  clock += 23 * HOUR
  assert.equal((await putPiece(a, b.id, slow, 1, png.subarray(MB))).status, 200, 'still within the day')
  clock += 2 * HOUR
  assert.notEqual(await uploadRow(s, done), null, 'still stored: nothing has cleared it away yet')
  for (const res of [
    await putPiece(a, b.id, slow, 1, png.subarray(MB)),
    await a.post(`/api/chats/${b.id}`, { attachmentId: slow }),
    await a.post(`/api/chats/${b.id}`, { attachmentId: done }),
  ]) {
    assert.deepEqual([res.status, res.json.error], [404, 'That upload is not available any more. Attach the file again.'])
  }
  // The next upload anyone starts clears expired ones away.
  assert.equal((await a.post(`/api/chats/${b.id}/attachments`, { name: 'new.png', type: 'image/png', size: 10 })).status, 200)
  assert.deepEqual([await uploadRow(s, slow), await uploadRow(s, done)], [null, null])
})

test('attachments: the quota holds when many uploads start at once', async (t) => {
  const s = await startServer({ attachmentQuota: 10 * MB })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  addLatency(t)
  const starts = await Promise.all(
    Array.from({ length: 8 }, (_, i) => a.post(`/api/chats/${b.id}/attachments`, { name: `f${i}.pdf`, type: 'application/pdf', size: 5 * MB })),
  )
  assert.deepEqual(starts.map((r) => r.status).sort(), [200, 200, 413, 413, 413, 413, 413, 413], 'room for exactly two')
  const over = starts.find((r) => r.status === 413).json
  assert.deepEqual([over.used, over.quota], [10 * MB, 10 * MB])
})

test('messages: ?since= sends changes in version order, 200 at a time, until all of them have arrived', async (t) => {
  const s = await startServer({ limits: { chat: { windowMs: 60_000, max: 1000 } } })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const opened = (await b.get(`/api/chats/${a.id}`)).json // Bob's laptop; then its tab stays hidden for a while
  const sent = []
  for (let i = 1; i <= 250; i++) sent.push((await a.post(`/api/chats/${b.id}`, { body: `m${i}` })).json.message)
  assert.equal((await b.request(`/api/chats/${a.id}/messages/${sent[4].id}?for=me`, { method: 'DELETE' })).status, 200) // on his phone
  assert.equal((await a.request(`/api/chats/${b.id}/messages/${sent[0].id}`, { method: 'PATCH', body: { body: 'm1, edited' } })).status, 200)

  // The laptop wakes up and polls until nothing more is waiting, as the browser does.
  let view = opened.messages
  let cursor = opened.version
  const pages = []
  for (let more = true; more; ) {
    const page = (await b.get(`/api/chats/${a.id}?since=${cursor}`)).json
    const versions = page.messages.map((m) => m.version)
    assert.deepEqual(versions, [...versions].sort((x, y) => x - y), 'in version order')
    if (page.more) assert.equal(page.version, versions.at(-1), 'a cut page resumes right after its last change')
    pages.push([page.messages.length, page.more, page.hasMore, page.hidden])
    const hidden = new Set(page.hidden)
    view = [...new Map([...view, ...page.messages].map((m) => [m.id, m])).values()].filter((m) => !hidden.has(m.id))
    cursor = page.version
    more = page.more
  }
  assert.deepEqual(pages, [[200, true, false, []], [49, false, false, [sent[4].id]]])
  const expected = sent.filter((m) => m !== sent[4]).map((m) => (m === sent[0] ? 'm1, edited' : m.body))
  assert.deepEqual(view.sort((x, y) => x.id - y.id).map((m) => m.body), expected, 'every change arrived, the hidden one went')
  assert.deepEqual((await b.get(`/api/chats/${a.id}?since=${cursor}`)).json.messages, [], 'and nothing is left')
})

test('messages: a poll reads only what changed, through indexes, never the whole conversation', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const first = (await a.post(`/api/chats/${b.id}`, { body: 'hello' })).json.message
  await b.post(`/api/chats/${a.id}`, { body: 'hi' })
  await b.request(`/api/chats/${a.id}/messages/${first.id}?for=me`, { method: 'DELETE' })
  const opened = (await b.get(`/api/chats/${a.id}`)).json

  // Record the statements of one poll, then ask SQLite how it runs each of them.
  const probe = createClient({ url: ':memory:' })
  const proto = Object.getPrototypeOf(probe)
  probe.close()
  const batch = proto.batch
  const recorded = []
  proto.batch = async function (statements, mode) {
    recorded.push({ client: this, statements })
    return batch.call(this, statements, mode)
  }
  try {
    assert.equal((await b.get(`/api/chats/${a.id}?since=${opened.version}`)).status, 200)
  } finally {
    proto.batch = batch
  }
  const poll = recorded.find((r) => r.statements.some((x) => /m\.version > \?/.test(x.sql ?? x)))
  assert.ok(poll, 'the poll is one batch')
  const steps = []
  for (const statement of poll.statements) {
    const { sql, args = [] } = typeof statement === 'string' ? { sql: statement } : statement
    const plan = (await poll.client.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows.map((r) => String(r.detail))
    for (const step of plan) assert.ok(!step.startsWith('SCAN ') || step === 'SCAN CONSTANT ROW', `${step}\nin: ${sql}`)
    steps.push(...plan)
  }
  const plans = steps.join('\n')
  assert.match(plans, /messages_unread_pair \(recipient_id=\? AND sender_id=\?\)/, 'marking as read')
  assert.match(plans, /messages_pair_version \(sender_id=\? AND recipient_id=\? AND version>\?\)/, 'the changes')
  assert.match(plans, /COVERING INDEX messages_pair_version \(sender_id=\? AND recipient_id=\?\)/, 'the cursor')
  assert.match(plans, /message_hides_chat \(user_id=\? AND other_id=\? AND version>\?\)/, 'deletes for me')
})

test('messages: "delete for me" reaches your other tabs and devices through ?since=, and never the other person', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const one = (await a.post(`/api/chats/${b.id}`, { body: 'my new address is 12 Elm St' })).json.message
  const two = (await a.post(`/api/chats/${b.id}`, { body: 'see you there' })).json.message
  const laptop = (await b.get(`/api/chats/${a.id}`)).json
  assert.deepEqual([laptop.more, laptop.hidden], [false, []])
  const alice = (await a.get(`/api/chats/${b.id}`)).json

  // Bob deletes "one" for himself on his phone; his laptop hears of it, once.
  assert.equal((await b.request(`/api/chats/${a.id}/messages/${one.id}?for=me`, { method: 'DELETE' })).status, 200)
  const poll = (await b.get(`/api/chats/${a.id}?since=${laptop.version}`)).json
  assert.deepEqual([poll.messages, poll.hidden, poll.more, poll.hasMore], [[], [one.id], false, false])
  assert.ok(poll.version > laptop.version)
  const again = (await b.get(`/api/chats/${a.id}?since=${poll.version}`)).json
  assert.deepEqual([again.messages, again.hidden, again.version], [[], [], poll.version], 'once')

  // Alice learns nothing of it: her cursor doesn't even move.
  const alicePoll = (await a.get(`/api/chats/${b.id}?since=${alice.version}`)).json
  assert.deepEqual([alicePoll.messages, alicePoll.hidden, alicePoll.version], [[], [], alice.version])

  // Hides and message changes share one counter, so a change made after the hide is never skipped.
  const three = (await a.post(`/api/chats/${b.id}`, { body: 'bring snacks' })).json.message
  assert.ok(three.version > poll.version)
  assert.deepEqual((await b.get(`/api/chats/${a.id}?since=${poll.version}`)).json.messages.map((m) => m.body), ['bring snacks'])

  // A tab whose poll was answered just before the hide (and so put "one" back on screen) learns of it
  // with its next poll, because its cursor is older than the hide.
  const late = (await b.get(`/api/chats/${a.id}?since=${laptop.version}`)).json
  assert.deepEqual([late.messages.map((m) => m.id), late.hidden], [[three.id], [one.id]])

  // A fresh load starts from the same cursor, with nothing hidden to report.
  const load = (await b.get(`/api/chats/${a.id}`)).json
  assert.deepEqual([load.messages.map((m) => m.id), load.more, load.hidden, load.version], [[two.id, three.id], false, [], late.version])
})

test('files: one nobody can see any more is deleted; the files you sent can always be listed and deleted', async (t) => {
  const s = await startServer({ attachmentQuota: 10 * MB })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const sendPdf = async (from, to, name, size) => {
    const up = await upload(from, to.id, { name, type: 'application/pdf', data: fakeFile('application/pdf', size) })
    return (await from.post(`/api/chats/${to.id}`, { attachmentId: up.json.attachmentId })).json.message
  }
  const one = await sendPdf(a, b, 'one.pdf', 4 * MB)
  const two = await sendPdf(a, b, 'two.pdf', 4 * MB)
  const list = (await a.get('/api/chats/files')).json
  const bob = { userId: b.id, username: 'bob', name: 'Bob', ...noDetails }
  assert.deepEqual(
    list.files.map((f) => [f.attachmentId, f.messageId, f.name, f.type, f.size, f.to]),
    [
      [two.attachment.id, two.id, 'two.pdf', 'application/pdf', 4 * MB, bob],
      [one.attachment.id, one.id, 'one.pdf', 'application/pdf', 4 * MB, bob],
    ],
    'newest first',
  )
  assert.ok(list.files.every((f) => Date.parse(f.sentAt) > 0))
  assert.deepEqual([list.used, list.quota], [8 * MB, 10 * MB])
  assert.deepEqual((await b.get('/api/chats/files')).json.files, [], 'only the files you sent')

  // Bob deletes "one" for himself: Alice can still see it, so it stays. Then Alice clears the chat: now
  // neither of them can see "one", so it is deleted and her space comes back. Bob still sees "two".
  await b.request(`/api/chats/${a.id}/messages/${one.id}?for=me`, { method: 'DELETE' })
  assert.equal((await a.bytes(`/api/chats/${b.id}/attachments/${one.attachment.id}/parts/0`)).status, 200)
  await a.post(`/api/chats/${b.id}/clear`)
  assert.equal(await uploadRow(s, one.attachment.id), null, 'nobody can see "one": deleted')
  assert.notEqual(await uploadRow(s, two.attachment.id), null)
  const cleared = (await a.get('/api/chats/files')).json
  assert.deepEqual([cleared.files.map((f) => f.name), cleared.used], [['two.pdf'], 4 * MB], 'listed though her chat no longer shows it')

  // Both deleting a message for themselves deletes its file too.
  const three = await sendPdf(b, a, 'three.pdf', MB)
  await a.request(`/api/chats/${b.id}/messages/${three.id}?for=me`, { method: 'DELETE' })
  assert.notEqual(await uploadRow(s, three.attachment.id), null)
  await b.request(`/api/chats/${a.id}/messages/${three.id}?for=me`, { method: 'DELETE' })
  assert.equal(await uploadRow(s, three.attachment.id), null)

  // Alice can't reach "two" from her chat any more, but her list deletes it, for both of them.
  const bobBefore = (await b.get(`/api/chats/${a.id}`)).json
  assert.deepEqual((await a.del(`/api/chats/files/${two.attachment.id}`)).json, { ok: true, messageId: two.id })
  assert.equal(await uploadRow(s, two.attachment.id), null)
  const changes = (await b.get(`/api/chats/${a.id}?since=${bobBefore.version}`)).json.messages
  assert.deepEqual(changes.map((m) => [m.id, m.deleted, m.body, m.attachment]), [[two.id, true, '', null]], 'bob gets a tombstone')
  assert.deepEqual((await a.get('/api/chats/files')).json, { files: [], used: 0, quota: 10 * MB })
  assert.equal((await a.del(`/api/chats/files/${two.attachment.id}`)).status, 404, 'already deleted')
  const unsent = await a.post(`/api/chats/${b.id}/attachments`, { name: 'x.pdf', type: 'application/pdf', size: 10 })
  assert.equal((await a.del(`/api/chats/files/${unsent.json.attachmentId}`)).status, 404, 'an upload not sent is no sent file')
  assert.equal((await a.del('/api/chats/files/999999')).status, 404)

  // A block deletes nothing (it can be undone), and doesn't stop you deleting your own files.
  const four = await sendPdf(a, b, 'four.pdf', MB)
  await b.post('/api/friends/block', { userId: a.id })
  assert.notEqual(await uploadRow(s, four.attachment.id), null)
  assert.deepEqual((await a.get('/api/chats/files')).json.files.map((f) => f.to), [{ userId: b.id, username: '', name: '', ...noDetails }], "bob's profile doesn't exist for her")
  assert.equal((await b.del(`/api/chats/files/${four.attachment.id}`)).status, 404, "not bob's file")
  assert.deepEqual((await a.del(`/api/chats/files/${four.attachment.id}`)).json, { ok: true, messageId: four.id })
  await b.post('/api/friends/unblock', { userId: a.id })
  assert.equal((await b.get(`/api/chats/${a.id}`)).json.messages.find((m) => m.id === four.id).deleted, true)
})

test('migration 9: a database at version 8 keeps its chats; old hides get version 0; files nobody can see are deleted', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-migrate-'))
  try {
    const file = path.join(dir, 'job-tracker.db')
    const url = pathToFileURL(file).href
    const raw = createClient({ url })
    await raw.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    for (const statements of MIGRATIONS.slice(0, 8)) await raw.batch(statements, 'write')
    const at = '2026-11-19T10:00:00.000Z'
    await raw.batch(
      [
        "INSERT INTO meta (key, value) VALUES ('schemaVersion', '8')",
        `INSERT INTO users (id, email, password_hash, created_at, username, name) VALUES
           (1, 'a@example.com', 'x', '${at}', 'alice', 'Alice'), (2, 'b@example.com', 'x', '${at}', 'bob', 'Bob')`,
        `INSERT INTO connections (viewer_id, owner_id, status, created_at) VALUES (1, 2, 'accepted', '${at}')`,
        // Message 1: a file Bob hid and Alice cleared. Message 2: a file only Alice cleared. Message 3: a reply.
        `INSERT INTO attachments (id, uploader_id, recipient_id, name, type, size, parts, created_at, sent_at) VALUES
           (1, 1, 2, 'gone.pdf', 'application/pdf', 6, 1, '${at}', '${at}'), (2, 1, 2, 'kept.pdf', 'application/pdf', 6, 1, '${at}', '${at}')`,
        "INSERT INTO attachment_parts (attachment_id, part, data) VALUES (1, 0, X'255044462D31'), (2, 0, X'255044462D32')",
        `INSERT INTO messages (id, sender_id, recipient_id, body, created_at, version, attachment_id) VALUES
           (1, 1, 2, '', '${at}', 1, 1), (2, 1, 2, 'see this', '${at}', 2, 2), (3, 2, 1, 'thanks', '${at}', 3, NULL)`,
        'INSERT INTO message_hides (user_id, message_id) VALUES (2, 1)',
        'INSERT INTO chat_clears (user_id, other_id, up_to) VALUES (1, 2, 2)',
      ],
      'write',
    )
    raw.close()

    // Two servers starting at the same moment: one migrates, the other copes.
    const r1 = openDatabase({ url, file })
    const r2 = openDatabase({ url, file })
    await Promise.all([r1.init(), r2.init()])
    const check = createClient({ url })
    const rows = async (sql) => (await check.execute(sql)).rows.map((r) => Object.values(r))
    assert.deepEqual(await rows("SELECT value FROM meta WHERE key = 'schemaVersion'"), [[String(MIGRATIONS.length)]])
    const indexes = (await rows("SELECT name FROM sqlite_master WHERE type = 'index'")).flat()
    // (migration 10 replaced message_hides_user with message_hides_chat)
    for (const name of ['messages_pair_version', 'messages_unread_pair', 'message_hides_version', 'message_hides_chat', 'attachments_unsent']) {
      assert.ok(indexes.includes(name), name)
    }
    assert.deepEqual(await rows('SELECT user_id, message_id, version FROM message_hides'), [[2, 1, 0]])
    assert.deepEqual(await rows('SELECT id, attachment_id FROM messages ORDER BY id'), [[1, null], [2, 2], [3, null]], 'nobody could see file 1')
    assert.deepEqual(await rows('SELECT id FROM attachments'), [[2]])
    assert.deepEqual(await rows('SELECT attachment_id FROM attachment_parts'), [[2]])
    check.close()

    // Bob still has the file Alice cleared, and the chat goes on: a hide takes the next version. (The app's
    // upgrade record lets these messages from before encryption be read until they're encrypted.)
    await r1.prepareUpgrade(box)
    const bob = await r1.readConversation(2, 1, { box, at })
    assert.deepEqual([bob.messages.map((m) => [m.id, m.attachment?.name ?? null]), bob.version], [[[2, 'kept.pdf'], [3, null]], 3])
    assert.equal(await r1.hideMessage(2, 1, 3, at), true)
    const poll = await r2.readConversation(2, 1, { box, since: 3, at })
    assert.deepEqual([poll.messages, poll.hidden, poll.version], [[], [3], 4])
    assert.equal((await r2.sendMessage(1, 2, 'one more', at, { box })).version, 5)
    r1.close()
    r2.close()
  } finally {
    removeDir(dir)
  }
})

// ---------------------------------------------------------------- encryption at rest

/** A database in a file of its own (for raw SQL and a look at the file's bytes), closed and removed after the test. */
function fileDatabase(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-enc-'))
  const file = path.join(dir, 'job-tracker.db')
  const url = pathToFileURL(file).href
  const opened = []
  const keep = (client) => {
    opened.push(client)
    return client
  }
  t.after(() => {
    for (const client of opened) client.close()
    removeDir(dir)
  })
  return { file, url, open: () => keep(openDatabase({ url, file })), raw: () => keep(createClient({ url })) }
}

/** The session cookie of user `id` in a database made by versionNineDatabase. */
const legacyToken = (id) => `session-made-before-migration-10-for-user-${id}`
const legacyCookie = (id) => `jt_session=${legacyToken(id)}`

/**
 * Fill `db` with a database at schema version 9, as it was before migration 10: Alice (1) follows Bob (2)
 * and Carol (3); plain-text messages, a deleted one, a two-piece file and two "delete for me" hides; a
 * session for each of them (legacyCookie). With `fingerprint`, the pepper's fingerprint is stored, as it
 * is once the admin has signed in. Returns the texts and the file's bytes.
 */
async function versionNineDatabase(db, { fingerprint = true } = {}) {
  const raw = createClient({ url: db.url })
  await raw.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
  for (const statements of MIGRATIONS.slice(0, 9)) await raw.batch(statements, 'write')
  const at = '2026-11-19T10:00:00.000Z'
  const texts = ['Legacy hello from Alice', 'Legacy reply from Bob', 'Legacy note to Carol']
  const file = fakeFile('image/png', MB + 100)
  await raw.batch(
    [
      "INSERT INTO meta (key, value) VALUES ('schemaVersion', '9')",
      ...(fingerprint ? [{ sql: "INSERT INTO meta (key, value) VALUES ('setting:pepperFingerprint', ?)", args: [pepperFingerprint(pepper)] }] : []),
      `INSERT INTO users (id, email, password_hash, created_at, username, name) VALUES
         (1, 'a@example.com', 'x', '${at}', 'alice', 'Alice'), (2, 'b@example.com', 'x', '${at}', 'bob', 'Bob'),
         (3, 'c@example.com', 'x', '${at}', 'carol', 'Carol')`,
      `INSERT INTO connections (viewer_id, owner_id, status, created_at) VALUES (1, 2, 'accepted', '${at}'), (1, 3, 'accepted', '${at}')`,
      ...[1, 2, 3].map((id) => ({
        sql: 'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, 0, ?)',
        args: [createHash('sha256').update(legacyToken(id)).digest('hex'), id, Date.parse('2100-01-01')],
      })),
      `INSERT INTO attachments (id, uploader_id, recipient_id, name, type, size, parts, created_at, sent_at)
         VALUES (1, 1, 2, 'old.png', 'image/png', ${file.length}, 2, '${at}', '${at}')`,
      {
        sql: 'INSERT INTO attachment_parts (attachment_id, part, data) VALUES (1, 0, ?), (1, 1, ?)',
        args: [new Uint8Array(file.subarray(0, MB)), new Uint8Array(file.subarray(MB))],
      },
      {
        sql: `INSERT INTO messages (id, sender_id, recipient_id, body, created_at, version, attachment_id, deleted_at) VALUES
                (1, 1, 2, ?, '${at}', 1, NULL, NULL), (2, 2, 1, ?, '${at}', 2, NULL, NULL), (3, 1, 2, '', '${at}', 3, 1, NULL),
                (4, 1, 3, ?, '${at}', 4, NULL, NULL), (5, 2, 1, '', '${at}', 5, NULL, '${at}')`,
        args: texts,
      },
      // Alice deleted Bob's reply for herself; Carol deleted Alice's note for herself.
      'INSERT INTO message_hides (user_id, message_id, version) VALUES (1, 2, 6), (3, 4, 7)',
    ],
    'write',
  )
  raw.close()
  return { texts, file }
}

test('encryption at rest: the database holds no readable message text or file bytes, and both read back exactly', async (t) => {
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open() })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const words = ['Zanzibar Lane 7781', 'Quillfeather Cafe', 'Marigold Bistro', 'Elderberry Court']
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: `Meet me at ${words[0]}` })).status, 200)
  const reply = (await b.post(`/api/chats/${a.id}`, { body: `Ok, see you at ${words[1]}` })).json.message
  const edit = await b.request(`/api/chats/${a.id}/messages/${reply.id}`, { method: 'PATCH', body: { body: `Ok, see you at ${words[2]}` } })
  assert.equal(edit.json.message.body, `Ok, see you at ${words[2]}`)
  const png = fakeFile('image/png', MB + 4096) // two pieces
  const scan = (await upload(a, b.id, { name: 'scan.png', type: 'image/png', data: png })).json.attachmentId
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: `The scan, from ${words[3]}`, attachmentId: scan })).status, 200)
  const bare = (await upload(a, b.id, { name: 'again.png', type: 'image/png', data: png.subarray(0, 5000) })).json.attachmentId
  assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: bare })).status, 200)

  // Bob reads it all as it was written: the texts, the edit, the caption, and the file byte for byte.
  const view = (await b.get(`/api/chats/${a.id}`)).json.messages
  assert.deepEqual(view.map((m) => [m.body, m.unverified ?? false]), [
    [`Meet me at ${words[0]}`, false], [`Ok, see you at ${words[2]}`, false], [`The scan, from ${words[3]}`, false], ['', false],
  ])
  const pieces = []
  for (let i = 0; i < 2; i++) pieces.push((await b.bytes(`/api/chats/${a.id}/attachments/${scan}/parts/${i}`)).buffer)
  assert.equal(Buffer.concat(pieces).equals(png), true, 'byte for byte')

  // In the database every text and piece is encrypted (a file without a caption too: its empty caption is
  // sealed, so the row is vouched for), and each piece is 28 bytes longer: its random IV and its tag.
  const raw = db.raw()
  const stored = (await raw.execute('SELECT id, sender_id, recipient_id, created_at, attachment_id, body, enc FROM messages ORDER BY id')).rows
  assert.deepEqual(stored.map((r) => [Number(r.enc), String(r.body) === '']), [[1, false], [1, false], [1, false], [1, false]])
  // Each is sealed with its own row: msg:v1:<id>:<sender>:<recipient>:<time>:<file id or nothing>.
  const key = messageKey(pepper)
  const opened = stored.map((r) => {
    const aad = `msg:v1:${r.id}:${r.sender_id}:${r.recipient_id}:${r.created_at}:${r.attachment_id ?? ''}`
    return unseal(key, Buffer.from(String(r.body), 'base64'), aad)?.toString('utf8')
  })
  assert.deepEqual(opened, [`Meet me at ${words[0]}`, `Ok, see you at ${words[2]}`, `The scan, from ${words[3]}`, ''])
  const parts = (await raw.execute({ sql: 'SELECT part, data, enc, length(data) AS n FROM attachment_parts WHERE attachment_id = ? ORDER BY part', args: [scan] })).rows
  assert.deepEqual(parts.map((r) => [Number(r.enc), Number(r.n)]), [[1, MB + 28], [1, 4096 + 28]])
  // and each piece with its file, the file's two people and its place: part:v1:<file>:<sender>:<recipient>:<part>.
  const piecesOpened = parts.map((r) => unseal(key, Buffer.from(r.data), `part:v1:${scan}:${a.id}:${b.id}:${r.part}`))
  assert.equal(Buffer.concat(piecesOpened).equals(png), true)
  // Nothing readable anywhere in the file: no word of any message (not even the one edited away), no run of the file.
  const bytes = readFileSync(db.file)
  for (const word of words) assert.equal(bytes.includes(Buffer.from(word)), false, word)
  for (const at of [0, 100_000, MB + 1000]) assert.equal(bytes.includes(png.subarray(at, at + 64)), false, `the file's bytes at ${at}`)
})

test('encryption at rest: a text or file piece changed in the database, or moved to another conversation or file, fails verification', async (t) => {
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open() })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com')
  await a.post('/api/friends/request', { userId: c.id })
  await c.post('/api/friends/respond', { userId: a.id, accept: true })
  const send = async (from, to, body) => (await from.post(`/api/chats/${to.id}`, { body })).json.message
  const pay = await send(a, b, 'Pay the deposit to account 1111')
  const meet = await send(a, b, 'Meet at noon')
  const moved = await send(a, b, 'Only for Bob')
  const kept = await send(a, b, 'This one is untouched')
  const toCarol = await send(a, c, 'For Carol only')
  const sendFile = async () => {
    const id = (await upload(a, b.id, { name: 'p.png', type: 'image/png', data: fakeFile('image/png', MB + 10) })).json.attachmentId
    assert.equal((await a.post(`/api/chats/${b.id}`, { attachmentId: id })).status, 200)
    return id
  }
  const file1 = await sendFile()
  const file2 = await sendFile()

  // Someone with write access to the database: flips one bit of a stored text and of a file piece, copies
  // Carol's text over one of Bob's, moves a whole message into Carol's chat, swaps in another file's piece.
  const raw = db.raw()
  const exec = (sql, args = []) => raw.execute({ sql, args })
  const flipped = (bytes) => {
    const copy = Buffer.from(bytes)
    copy[20] ^= 1
    return copy
  }
  await exec('UPDATE messages SET body = (SELECT body FROM messages WHERE id = ?) WHERE id = ?', [toCarol.id, meet.id])
  for (const id of [pay.id, toCarol.id]) {
    const body = String((await exec('SELECT body FROM messages WHERE id = ?', [id])).rows[0].body)
    await exec('UPDATE messages SET body = ? WHERE id = ?', [flipped(Buffer.from(body, 'base64')).toString('base64'), id])
  }
  await exec('UPDATE messages SET recipient_id = ? WHERE id = ?', [c.id, moved.id])
  const piece = Buffer.from((await exec('SELECT data FROM attachment_parts WHERE attachment_id = ? AND part = 1', [file1])).rows[0].data)
  await exec('UPDATE attachment_parts SET data = ? WHERE attachment_id = ? AND part = 1', [new Uint8Array(flipped(piece)), file1])
  await exec('UPDATE attachment_parts SET data = (SELECT data FROM attachment_parts WHERE attachment_id = ? AND part = 0) WHERE attachment_id = ? AND part = 0', [file1, file2])

  // Neither of them sees the changed or moved texts; they see "couldn't be verified" (no text) instead.
  for (const [who, other] of [[a, b], [b, a]]) {
    const byId = new Map((await who.get(`/api/chats/${other.id}`)).json.messages.map((m) => [m.id, [m.body, m.unverified ?? false]]))
    assert.deepEqual([pay.id, meet.id, kept.id].map((id) => byId.get(id)), [['', true], ['', true], ['This one is untouched', false]])
  }
  const carolView = (await c.get(`/api/chats/${a.id}`)).json.messages
  assert.deepEqual(carolView.map((m) => [m.id, m.body, m.unverified ?? false]), [[moved.id, '', true], [toCarol.id, '', true]], 'moved into her chat: unreadable there')
  const preview = (await c.get('/api/chats')).json.chats.find((x) => x.userId === a.id).last
  assert.deepEqual([preview.body, preview.unverified], ['', true], 'the chat list too')

  // A changed piece, or another file's, is refused instead of being handed out.
  const fetchPiece = (id, part) => b.bytes(`/api/chats/${a.id}/attachments/${id}/parts/${part}`)
  const changed = await fetchPiece(file1, 1)
  assert.deepEqual([changed.status, JSON.parse(changed.buffer).error], [409, "This file couldn't be verified."])
  assert.equal((await fetchPiece(file2, 0)).status, 409, "another file's piece")
  assert.deepEqual([(await fetchPiece(file1, 0)).status, (await fetchPiece(file2, 1)).status], [200, 200], 'the untouched pieces still come')
})

test('encryption at rest: without the pepper, or with another one, messages fail with a clear error and nothing is misread', async (t) => {
  const repo = memoryDb()
  const s = await startServer({ repo })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'only readable with the right key' })).status, 200)
  for (const [getPepper, why] of [
    [() => null, /JOB_TRACKER_PEPPER\) is not set on the server, so messages cannot be read or sent/],
    [() => randomBytes(32), /not the one the passwords were made with/],
  ]) {
    const other = await startServer({ repo, getPepper })
    t.after(other.close)
    const bob = other.browser({ cookie: b.cookie() })
    for (const res of [await bob.get(`/api/chats/${a.id}`), await bob.get('/api/chats'), await bob.post(`/api/chats/${a.id}`, { body: 'hello?' })]) {
      assert.deepEqual([res.status, why.test(res.json.error)], [500, true], res.json.error)
    }
    assert.equal((await bob.get('/api/chats/unread')).status, 200, 'counting unread messages needs no key')
  }
  // With the key from any other pepper, the stored text fails verification: nothing readable comes out.
  const read = await repo.readConversation(b.id, a.id, { box: createMessageBox(randomBytes(32)), at: new Date().toISOString() })
  assert.deepEqual(read.messages.map((m) => [m.body, m.unverified]), [['', true]])
})

test('encryption at rest: messages and files stored before it are encrypted as the app starts, once, and only with a proven pepper', async (t) => {
  const db = fileDatabase(t)
  const legacy = await versionNineDatabase(db)
  // Two instances start at the same moment: between them each old message and piece is encrypted exactly
  // once, the file's empty caption too (so its row is vouched for); a deleted message has nothing to keep.
  const [s1, s2] = await Promise.all([startServer({ repo: db.open() }), startServer({ repo: db.open() })])
  t.after(s1.close)
  t.after(s2.close)
  const done = await Promise.all([s1.app.locals.encryptStoredData, s2.app.locals.encryptStoredData])
  const total = (key) => done.reduce((n, counts) => n + (counts?.[key] ?? 0), 0)
  assert.deepEqual([total('messages'), total('parts')], [4, 2])

  const raw = db.raw()
  const rows = async (sql) => (await raw.execute(sql)).rows.map((r) => Object.values(r))
  assert.deepEqual(await rows('SELECT id, enc FROM messages ORDER BY id'), [[1, 1], [2, 1], [3, 1], [4, 1], [5, 0]])
  assert.deepEqual(await rows('SELECT part, enc, length(data) FROM attachment_parts ORDER BY part'), [[0, 1, MB + 28], [1, 1, 100 + 28]])
  // Migration 10's note became the signed upgrade record, now done.
  const meta = Object.fromEntries(await rows("SELECT key, value FROM meta WHERE key IN ('plainBefore', 'plainBeforeSealed')"))
  assert.deepEqual(Object.keys(meta), ['plainBeforeSealed'])
  assert.deepEqual(JSON.parse(meta.plainBeforeSealed), { ...JSON.parse(meta.plainBeforeSealed), messages: 5, attachments: 1, done: true })
  // Not a trace of the old plain text in the file, not even in its free space.
  const bytes = readFileSync(db.file)
  for (const text of legacy.texts) assert.equal(bytes.includes(Buffer.from(text)), false, text)
  assert.equal(bytes.includes(legacy.file.subarray(5000, 5064)), false, "the file's bytes")

  // Everyone reads them as before; with another pepper's key nothing is readable.
  const bob = s1.browser({ cookie: legacyCookie(2) })
  const texts = async () => (await bob.get('/api/chats/1')).json.messages.map((m) => [m.id, m.body, m.unverified ?? false])
  assert.deepEqual(await texts(), [[1, legacy.texts[0], false], [2, legacy.texts[1], false], [3, '', false], [5, '', false]])
  const pieces = [await bob.bytes('/api/chats/1/attachments/1/parts/0'), await bob.bytes('/api/chats/1/attachments/1/parts/1')]
  assert.equal(Buffer.concat(pieces.map((p) => p.buffer)).equals(legacy.file), true)
  assert.deepEqual((await s2.browser({ cookie: legacyCookie(3) }).get('/api/chats')).json.chats.map((x) => [x.userId, x.last]), [[1, null]], 'Carol hid hers')
  const wrongKey = await s1.repo.readConversation(2, 1, { box: createMessageBox(randomBytes(32)), at: new Date().toISOString() })
  assert.deepEqual(wrongKey.messages.map((m) => [m.id, m.body, m.unverified ?? false]), [[1, '', true], [2, '', true], [3, '', true], [5, '', false]])

  // Once: later starts don't look again. From now on nothing unencrypted counts, so a text an older version
  // of the app wrote after the upgrade (say, during a deploy) shows as unverified, and isn't encrypted either.
  await raw.execute("INSERT INTO messages (id, sender_id, recipient_id, body, created_at, version) VALUES (6, 1, 2, 'Written by an old instance', '2026-11-19T11:00:00.000Z', 8)")
  const s3 = await startServer({ repo: db.open() })
  t.after(s3.close)
  assert.equal(await s3.app.locals.encryptStoredData, null)
  assert.deepEqual(await rows('SELECT enc FROM messages WHERE id = 6'), [[0]])
  assert.deepEqual((await texts()).at(-1), [6, '', true])

  // Never with a pepper that isn't proven right (no fingerprint stored): nothing is touched, and messages
  // wait (nothing may be encrypted before the upgrade record exists) until it is proven, say by the admin's
  // sign-in. Then the upgrade runs.
  const unproven = fileDatabase(t)
  await versionNineDatabase(unproven, { fingerprint: false })
  const s4 = await startServer({ repo: unproven.open() })
  t.after(s4.close)
  assert.equal(await s4.app.locals.encryptStoredData, null)
  const check = unproven.raw()
  assert.deepEqual((await check.execute('SELECT enc FROM messages UNION SELECT enc FROM attachment_parts')).rows.map((r) => Number(r.enc)), [0])
  const waiting = s4.browser({ cookie: legacyCookie(2) })
  for (const res of [await waiting.get('/api/chats/1'), await waiting.post('/api/chats/1', { body: 'hello?' })]) {
    assert.deepEqual([res.status, res.json.error], [503, "Messages are being upgraded. The site's admin needs to sign in once; then try again."])
  }
  await s4.repo.setSetting('pepperFingerprint', pepperFingerprint(pepper)) // what the admin's sign-in records
  assert.deepEqual((await waiting.get('/api/chats/1')).json.messages.map((m) => [m.id, m.body]), [[1, legacy.texts[0]], [2, legacy.texts[1]], [3, ''], [5, '']])
  assert.deepEqual(await s4.app.locals.encryptStoredData, { messages: 4, parts: 2 })
  assert.deepEqual((await check.execute('SELECT DISTINCT enc FROM messages WHERE deleted_at IS NULL')).rows.map((r) => Number(r.enc)), [1])
})

test('migration 10: a version 9 database keeps its people, chats and files; each "delete for me" learns its chat', async (t) => {
  const db = fileDatabase(t)
  const { texts } = await versionNineDatabase(db)
  // Two servers starting at the same moment: one migrates, the other copes.
  const [r1, r2] = [db.open(), db.open()]
  await Promise.all([r1.init(), r2.init()])
  const raw = db.raw()
  const rows = async (sql) => (await raw.execute(sql)).rows.map((r) => Object.values(r))
  assert.deepEqual(await rows("SELECT value FROM meta WHERE key = 'schemaVersion'"), [[String(MIGRATIONS.length)]])
  assert.deepEqual(
    await rows('SELECT id, company, job_title, college, avatar_version, show_presence, last_seen_at FROM users ORDER BY id'),
    [1, 2, 3].map((id) => [id, '', '', '', 0, 1, null]),
    'no details or photo yet; online status shared, but nobody seen yet',
  )
  assert.deepEqual(await rows('SELECT count(*) FROM avatars'), [[0]])
  assert.deepEqual(await rows('SELECT id, enc, body = \'\' FROM messages ORDER BY id'), [[1, 0, 0], [2, 0, 0], [3, 0, 1], [4, 0, 0], [5, 0, 1]], 'the app encrypts, not the migration')
  assert.deepEqual(await rows('SELECT enc FROM attachment_parts'), [[0], [0]])
  // The migration notes where encryption starts: the newest message and file from before it.
  assert.deepEqual(await rows("SELECT key, value FROM meta WHERE key LIKE 'plainBefore%'"), [['plainBefore', '{"messages":5,"attachments":1}']])
  assert.deepEqual(await rows('SELECT user_id, message_id, other_id, version FROM message_hides ORDER BY user_id'), [[1, 2, 2, 6], [3, 4, 1, 7]])
  const indexes = (await rows("SELECT name FROM sqlite_master WHERE type = 'index'")).flat()
  assert.deepEqual([indexes.includes('message_hides_chat'), indexes.includes('message_hides_user')], [true, false])

  // Until the app has signed that note, nothing unencrypted is believed; then the chats read as before (until
  // the old messages are encrypted), and each hide turns up in its own chat only.
  const at = new Date().toISOString()
  const unsigned = await r1.readConversation(2, 1, { box, at })
  assert.deepEqual(unsigned.messages.map((m) => [m.id, m.body, m.unverified ?? false]), [[1, '', true], [2, '', true], [3, '', true], [5, '', false]])
  assert.deepEqual(await r1.prepareUpgrade(box), { legacy: { messages: 5, attachments: 1 }, waiting: false })
  const bob = await r1.readConversation(2, 1, { box, at })
  assert.deepEqual(bob.messages.map((m) => [m.id, m.body, m.deleted, m.attachment?.name ?? null]), [
    [1, texts[0], false, null], [2, texts[1], false, null], [3, '', false, 'old.png'], [5, '', true, null],
  ])
  const alice = await r2.readConversation(1, 2, { box, since: 5, at })
  assert.deepEqual([alice.hidden, alice.version], [[2], 6])
  const carol = await r2.readConversation(3, 1, { box, since: 4, at })
  assert.deepEqual([carol.hidden, carol.version], [[4], 7])
  assert.deepEqual((await r1.readConversation(1, 3, { box, since: 0, at })).hidden, [], "Carol's hide is hers alone")
  assert.equal(await r1.hideMessage(2, 1, 1, at), true)
  assert.deepEqual(await rows('SELECT other_id FROM message_hides WHERE user_id = 2'), [[1]], 'a new hide records its chat too')
  const alicePerson = await r1.getUserById(1)
  assert.deepEqual([alicePerson.showPresence, alicePerson.lastSeenAt, alicePerson.avatarVersion], [true, null, 0])

  // Only rows from before encryption count unencrypted: one added since (id 6, above the note's 5) doesn't.
  await raw.execute("INSERT INTO messages (id, sender_id, recipient_id, body, created_at, version) VALUES (6, 1, 2, 'Made up later', '2026-11-19T11:00:00.000Z', 8)")
  const later = (await r1.readConversation(2, 1, { box, at })).messages.find((m) => m.id === 6)
  assert.deepEqual([later.body, later.unverified], ['', true])
})

// ---------------------------------------------------------------- encryption at rest: what a database writer can't do
// Each test below plays someone who can read and write the database (a leaked Turso token, a copied or edited
// data file), and may have an ordinary account too, but doesn't have the pepper.

test('tampering: a message rewritten or made up as unencrypted text shows as unverified; an unencrypted file piece is refused', async (t) => {
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open() })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const pay = (await a.post(`/api/chats/${b.id}`, { body: 'Pay the deposit to account 1111' })).json.message
  const invoice = (await upload(a, b.id, { name: 'invoice.png', type: 'image/png', data: fakeFile('image/png', 5000) })).json.attachmentId
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'The invoice', attachmentId: invoice })).status, 200)

  // Without the key, the only way to put words of one's own in is unencrypted (enc = 0): over Alice's
  // message, as a new message "from" her, and as the bytes of her file.
  const raw = db.raw()
  await raw.execute({ sql: 'UPDATE messages SET body = ?, enc = 0 WHERE id = ?', args: ['Pay the deposit to account 6666 instead', pay.id] })
  await raw.execute({
    sql: `INSERT INTO messages (sender_id, recipient_id, body, enc, created_at, version)
          VALUES (?, ?, 'My new number is +1 555 0100', 0, ?, (SELECT max(version) + 1 FROM messages))`,
    args: [a.id, b.id, new Date().toISOString()],
  })
  await raw.execute({ sql: 'UPDATE attachment_parts SET data = ?, enc = 0 WHERE attachment_id = ? AND part = 0', args: [new Uint8Array(fakeFile('application/pdf', 5000)), invoice] })

  for (const [who, other] of [[b, a], [a, b]]) {
    const view = (await who.get(`/api/chats/${other.id}`)).json.messages
    assert.deepEqual(view.map((m) => [m.body, m.unverified ?? false]), [['', true], ['The invoice', false], ['', true]])
    const last = (await who.get('/api/chats')).json.chats.find((c) => c.userId === other.id).last
    assert.deepEqual([last.body, last.unverified], ['', true], 'the chat list too')
    const piece = await who.bytes(`/api/chats/${other.id}/attachments/${invoice}/parts/0`)
    assert.deepEqual([piece.status, JSON.parse(piece.buffer).error], [409, "This file couldn't be verified."])
  }
})

test("tampering: a file pointed at from another message, or moved with its message to another conversation, is never handed out", async (t) => {
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open() })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com')
  const d = await s.user('dave@example.com')
  await c.post('/api/friends/request', { userId: d.id })
  await d.post('/api/friends/respond', { userId: c.id, accept: true })
  // Carol sends Dave private files without a caption: nothing in their messages but the file.
  const secret = fakeFile('image/png', 9000)
  secret.write('CAROL-TO-DAVE-PRIVATE', 2000)
  const sendToDave = async () => {
    const id = (await upload(c, d.id, { name: 'private.png', type: 'image/png', data: secret })).json.attachmentId
    return { id, message: (await c.post(`/api/chats/${d.id}`, { attachmentId: id })).json.message }
  }
  const first = await sendToDave()
  const second = await sendToDave()
  const raw = db.raw()
  const exec = (sql, args = []) => raw.execute({ sql, args })
  const piece = (who, other, id) => who.bytes(`/api/chats/${other.id}/attachments/${id}/parts/0`)
  const leaked = (res) => res.buffer.includes(Buffer.from('CAROL-TO-DAVE-PRIVATE'))

  // Bob, with an ordinary account, points one of his own messages to Alice at Carol's first file...
  const note = (await b.post(`/api/chats/${a.id}`, { body: 'just a note' })).json.message
  await exec('UPDATE messages SET attachment_id = NULL WHERE id = ?', [first.message.id])
  await exec('UPDATE messages SET attachment_id = ? WHERE id = ?', [first.id, note.id])
  let res = await piece(b, a, first.id)
  assert.deepEqual([res.status, leaked(res)], [404, false], 'not a file of this conversation')
  assert.deepEqual((await b.get(`/api/chats/${a.id}`)).json.messages.map((m) => [m.id, m.body, m.unverified ?? false, m.attachment]), [[note.id, '', true, null]])
  // ...and makes it look like a file he sent Alice: its pieces are still sealed as Carol's to Dave.
  await exec('UPDATE attachments SET uploader_id = ?, recipient_id = ? WHERE id = ?', [b.id, a.id, first.id])
  res = await piece(b, a, first.id)
  assert.deepEqual([res.status, leaked(res)], [409, false])

  // Carol's second message, file and all, moved into Alice's chat with Bob, as if Alice had sent it.
  await exec('UPDATE messages SET sender_id = ?, recipient_id = ? WHERE id = ?', [a.id, b.id, second.message.id])
  const moved = (await b.get(`/api/chats/${a.id}`)).json.messages.find((m) => m.id === second.message.id)
  assert.deepEqual([moved.body, moved.unverified, moved.attachment], ['', true, null])
  res = await piece(b, a, second.id)
  assert.deepEqual([res.status, leaked(res)], [404, false])
  await exec('UPDATE attachments SET uploader_id = ?, recipient_id = ? WHERE id = ?', [a.id, b.id, second.id])
  res = await piece(b, a, second.id)
  assert.deepEqual([res.status, leaked(res)], [409, false])

  // Files nobody touched still come.
  const third = await sendToDave()
  res = await piece(d, c, third.id)
  assert.deepEqual([res.status, res.buffer.equals(secret)], [200, true])
})

test("tampering: messages swapped, copied into a new row, or given each other's files fail verification", async (t) => {
  const clock = Date.parse('2026-11-20T10:00:00.000Z')
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open(), now: () => clock })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const send = async (body, attachmentId) => (await a.post(`/api/chats/${b.id}`, { body, ...(attachmentId && { attachmentId }) })).json.message
  // All in the same millisecond (two tabs, say): the same sender, recipient and time.
  const yes = await send('Yes, approve it')
  const no = await send('No, reject it')
  const transfer = await send('Transfer 100')
  const files = []
  for (const size of [3000, 3001]) files.push((await upload(a, b.id, { name: `${size}.png`, type: 'image/png', data: fakeFile('image/png', size) })).json.attachmentId)
  const signed = await send('Here is the signed copy', files[0])
  const draft = await send('And the draft', files[1])

  const raw = db.raw()
  const body = async (id) => String((await raw.execute({ sql: 'SELECT body FROM messages WHERE id = ?', args: [id] })).rows[0].body)
  const [yesBody, noBody] = [await body(yes.id), await body(no.id)]
  await raw.batch(
    [
      // Their texts swapped,
      { sql: 'UPDATE messages SET body = ? WHERE id = ?', args: [noBody, yes.id] },
      { sql: 'UPDATE messages SET body = ? WHERE id = ?', args: [yesBody, no.id] },
      // a message copied into a new row (so it shows twice),
      {
        sql: `INSERT INTO messages (sender_id, recipient_id, body, enc, created_at, version)
              SELECT sender_id, recipient_id, body, enc, created_at, (SELECT max(version) + 1 FROM messages) FROM messages WHERE id = ?`,
        args: [transfer.id],
      },
      // and two files swapped between their messages.
      { sql: 'UPDATE messages SET attachment_id = NULL WHERE id IN (?, ?)', args: [signed.id, draft.id] },
      { sql: 'UPDATE messages SET attachment_id = ? WHERE id = ?', args: [files[1], signed.id] },
      { sql: 'UPDATE messages SET attachment_id = ? WHERE id = ?', args: [files[0], draft.id] },
    ],
    'write',
  )

  const view = (await b.get(`/api/chats/${a.id}`)).json.messages
  assert.deepEqual(view.map((m) => [m.id, m.body, m.unverified ?? false, m.attachment?.name ?? null]), [
    [yes.id, '', true, null], [no.id, '', true, null], [transfer.id, 'Transfer 100', false, null],
    [signed.id, '', true, null], [draft.id, '', true, null], [draft.id + 1, '', true, null],
  ])
  for (const id of files) assert.equal((await b.bytes(`/api/chats/${a.id}/attachments/${id}/parts/0`)).status, 409, `file ${id}`)
})

test('messages: each is stored and sealed in one write transaction, so a failure stores nothing; many at once each wait their turn', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const failing = { ...box, sealText: () => { throw new Error('sealing failed') } }
  await assert.rejects(s.repo.sendMessage(a.id, b.id, 'never stored', new Date().toISOString(), { box: failing }), /sealing failed/)
  assert.deepEqual((await b.get(`/api/chats/${a.id}`)).json.messages, [], 'rolled back')
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'stored' })).status, 200, 'and the database is free again')

  // Sends and reads at the same moment, with every database call taking a little while.
  addLatency(t)
  const replies = await Promise.all([
    ...Array.from({ length: 8 }, (_, i) => a.post(`/api/chats/${b.id}`, { body: `at once ${i}` })),
    ...Array.from({ length: 8 }, () => b.get(`/api/chats/${a.id}`)),
  ])
  assert.deepEqual(replies.map((r) => r.status), Array(16).fill(200))
  const texts = (await b.get(`/api/chats/${a.id}`)).json.messages.map((m) => [m.body, m.unverified ?? false])
  assert.deepEqual(texts.sort(), [['stored', false], ...Array.from({ length: 8 }, (_, i) => [`at once ${i}`, false])].sort())
})

test('upgrade record: deleting or changing it, or planting a new note, never gets a forgery accepted or encrypted', async (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  const db = fileDatabase(t)
  const legacy = await versionNineDatabase(db)
  const first = await startServer({ repo: db.open() })
  t.after(first.close)
  await first.app.locals.encryptStoredData // the upgrade, done
  const raw = db.raw()
  const record = async () => (await raw.execute("SELECT value FROM meta WHERE key = 'plainBeforeSealed'")).rows[0]?.value ?? null
  const upgraded = JSON.parse(await record())

  // After the upgrade, someone rewrites an old message unencrypted, brings a deleted one back with words of
  // their own, and swaps an old file's piece for unencrypted bytes.
  await raw.batch(
    [
      "UPDATE messages SET body = 'Forged: pay to account 6666', enc = 0 WHERE id = 1",
      "UPDATE messages SET body = 'Forged: I take it all back', deleted_at = NULL WHERE id = 5",
      { sql: 'UPDATE attachment_parts SET data = ?, enc = 0 WHERE attachment_id = 1 AND part = 1', args: [new Uint8Array(100).fill(0x41)] },
    ],
    'write',
  )
  /** A new instance on the database (a restart): the forgeries show as unverified, and stay unencrypted. */
  const restart = async () => {
    const s = await startServer({ repo: db.open() })
    t.after(s.close)
    assert.equal(await s.app.locals.encryptStoredData, null, 'the upgrade has nothing to do')
    const bob = s.browser({ cookie: legacyCookie(2) })
    const view = (await bob.get('/api/chats/1')).json.messages.map((m) => [m.id, m.body, m.unverified ?? false])
    assert.deepEqual(view, [[1, '', true], [2, legacy.texts[1], false], [3, '', false], [5, '', true]])
    assert.equal((await bob.bytes('/api/chats/1/attachments/1/parts/1')).status, 409)
    const enc = (await raw.execute('SELECT id, enc FROM messages WHERE id IN (1, 5) ORDER BY id')).rows.map((r) => [Number(r.id), Number(r.enc)])
    assert.deepEqual(enc, [[1, 0], [5, 0]], 'never encrypted, so never made to look genuine')
  }
  await restart()

  // The record deleted:
  await raw.execute("DELETE FROM meta WHERE key = 'plainBeforeSealed'")
  await restart()
  // and a new note planted, as if the upgrade were only starting: not believed, since messages are encrypted already.
  await raw.execute(`INSERT INTO meta (key, value) VALUES ('plainBefore', '{"messages":100,"attachments":100}')`)
  await restart()
  assert.deepEqual([await record(), (await raw.execute("SELECT count(*) AS n FROM meta WHERE key = 'plainBefore'")).rows[0].n], [null, 0])
  assert.match(String(errors.mock.calls.at(-1)?.arguments[0]), /not written by the upgrade/)
  // The record set back to "running" (its signature no longer matches), or signed with another pepper's key:
  const running = { ...upgraded, done: false }
  for (const value of [JSON.stringify(running), signUpgradeRecord(createMessageBox(randomBytes(32)), running)]) {
    await raw.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('plainBeforeSealed', ?)", args: [value] })
    await restart()
  }
  // A genuine copy of the record from while the upgrade ran, put back once the upgrade's window is over.
  const since = new Date(Date.now() - UPGRADE_WINDOW_MS - 60_000).toISOString()
  await raw.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('plainBeforeSealed', ?)", args: [signUpgradeRecord(box, { ...running, since })] })
  await restart()
})

test('upgrade: a database file is compacted even with nothing to encrypt, so nothing deleted before the upgrade lingers in it', async (t) => {
  const secret = 'ResidueSecret-Kilimanjaro-4471'
  const marker = 'ResidueFileMarker-Serengeti-9921'
  const traces = (file) => [secret, marker].map((text) => readFileSync(file).includes(Buffer.from(text)))
  // A version 9 database where a message was deleted for everyone (or every message went with its account)
  // and an upload was thrown away: gone from its tables, but still in the file's free space.
  for (const everythingGone of [false, true]) {
    const db = fileDatabase(t)
    const raw = createClient({ url: db.url })
    await raw.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    for (const statements of MIGRATIONS.slice(0, 9)) await raw.batch(statements, 'write')
    const at = '2026-11-19T10:00:00.000Z'
    const piece = fakeFile('application/pdf', 200_000)
    piece.write(marker, 5000)
    await raw.batch(
      [
        "INSERT INTO meta (key, value) VALUES ('schemaVersion', '9')",
        { sql: "INSERT INTO meta (key, value) VALUES ('setting:pepperFingerprint', ?)", args: [pepperFingerprint(pepper)] },
        `INSERT INTO users (id, email, password_hash, created_at, username, name) VALUES
           (1, 'a@example.com', 'x', '${at}', 'alice', 'Alice'), (2, 'b@example.com', 'x', '${at}', 'bob', 'Bob')`,
        // A long message, so its words sit on pages of their own (a short one may be overwritten in place).
        { sql: `INSERT INTO messages (id, sender_id, recipient_id, body, created_at, version) VALUES (1, 1, 2, ?, '${at}', 1)`, args: [`${'x'.repeat(3000)} ${secret} ${'y'.repeat(3000)}`] },
        `INSERT INTO attachments (id, uploader_id, recipient_id, name, type, size, parts, created_at) VALUES (1, 1, 2, 'a.pdf', 'application/pdf', 200000, 1, '${at}')`,
        { sql: 'INSERT INTO attachment_parts (attachment_id, part, data) VALUES (1, 0, ?)', args: [new Uint8Array(piece)] },
      ],
      'write',
    )
    await raw.batch(
      [
        everythingGone ? 'DELETE FROM messages' : `UPDATE messages SET body = '', deleted_at = '${at}' WHERE id = 1`,
        'DELETE FROM attachment_parts',
        'DELETE FROM attachments',
      ],
      'write',
    )
    raw.close()
    assert.deepEqual(traces(db.file), [true, true], 'still in the free space before the upgrade')
    const s = await startServer({ repo: db.open() })
    t.after(s.close)
    assert.deepEqual(await s.app.locals.encryptStoredData, everythingGone ? null : { messages: 0, parts: 0 })
    assert.deepEqual(traces(db.file), [false, false], everythingGone ? 'nothing before the upgrade' : 'nothing to encrypt')
  }
})

test('blocking: two people blocking each other at once end up with one block; a Blocked list never shows the details of someone who blocked you', async (t) => {
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open() })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  await b.post('/api/account/profile', { company: 'Secret Employer', jobTitle: 'Undercover', college: 'Hidden U' })
  // The check is in the insert itself: once Alice has blocked Bob, a block of his that got past the earlier
  // checks at that same moment is refused.
  assert.equal((await a.post('/api/friends/block', { userId: b.id })).status, 200)
  assert.equal(await s.repo.block(b.id, a.id, new Date().toISOString()), false)
  assert.equal((await b.post('/api/friends/block', { userId: a.id })).status, 404)
  const raw = db.raw()
  const blocks = async () => (await raw.execute('SELECT blocker_id, blocked_id FROM blocks ORDER BY blocker_id')).rows.map((r) => [Number(r.blocker_id), Number(r.blocked_id)])
  assert.deepEqual(await blocks(), [[a.id, b.id]])
  // Through the API at the same moment (every database call taking a while, so the two interleave): one
  // gets the block, the other is told there's no such person.
  const x = await s.user('xavier@example.com')
  const y = await s.user('yolanda@example.com')
  addLatency(t)
  const raced = await Promise.all([x.post('/api/friends/block', { userId: y.id }), y.post('/api/friends/block', { userId: x.id })])
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 404])
  assert.equal((await blocks()).filter((pair) => pair.includes(x.id) && pair.includes(y.id)).length, 1)

  // A mutual block from before this check: the Blocked list keeps the other's name, so they can be
  // unblocked, but not the details (nor the photo) they hide from you, even ones changed since.
  await raw.execute({ sql: 'INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)', args: [b.id, a.id, new Date().toISOString()] })
  await b.post('/api/account/profile', { company: 'New Secret Employer' })
  await b.request('/api/account/avatar', { method: 'PUT', body: { type: 'image/png', data: fakeFile('image/png', 3000).toString('base64') } })
  const entry = (await a.get('/api/friends')).json.blocked.find((p) => p.userId === b.id)
  assert.deepEqual([entry.username, entry.company, entry.jobTitle, entry.college, entry.avatarVersion], ['bob', '', '', '', 0])
})

test("rate limits: photos are limited per person, and a look at a stranger's conversation counts like a profile view", async (t) => {
  const s = await startServer({ limits: { avatar: { windowMs: 60_000, max: 3 }, people: { windowMs: 60_000, max: 3 } } })
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com') // a stranger to both
  const v = (await b.request('/api/account/avatar', { method: 'PUT', body: { type: 'image/png', data: fakeFile('image/png', 3000).toString('base64') } })).json.avatarVersion
  // Otherwise anyone could fetch every id in turn and collect everyone's photo.
  for (let i = 0; i < 3; i++) assert.equal((await c.bytes(`/api/avatars/${b.id}?v=${v}`)).status, 200)
  const over = await c.bytes(`/api/avatars/${b.id}?v=${v}`)
  assert.deepEqual([over.status, Number(over.headers.get('retry-after')) > 0], [429, true])
  assert.equal((await a.bytes(`/api/avatars/${b.id}?v=${v}`)).status, 200, 'per person')

  // A conversation with a stranger shows nothing but their name and details, so each look counts like a
  // profile view (together with searches and profiles)...
  for (let i = 0; i < 3; i++) assert.equal((await c.get(`/api/chats/${a.id}`)).status, 200)
  assert.equal((await c.get(`/api/chats/${b.id}`)).status, 429)
  assert.equal((await c.get('/api/people?q=alice')).status, 429)
  // ...but never one with someone you're connected to, or have talked to before.
  for (let i = 0; i < 5; i++) assert.equal((await a.get(`/api/chats/${b.id}`)).status, 200)
  assert.equal((await a.post(`/api/chats/${b.id}`, { body: 'hello' })).status, 200)
  await a.post('/api/friends/unfollow', { userId: b.id })
  for (let i = 0; i < 5; i++) assert.equal((await a.get(`/api/chats/${b.id}`)).status, 200)
  assert.equal((await a.get('/api/people?q=bob')).status, 200)
})

/** Run `request` and record libSQL batches meanwhile: the batch with a statement matching `pattern`, and the client that ran it. */
async function recordBatch(request, pattern) {
  const probe = createClient({ url: ':memory:' })
  const proto = Object.getPrototypeOf(probe)
  probe.close()
  const batch = proto.batch
  const recorded = []
  proto.batch = async function (statements, mode) {
    recorded.push({ client: this, statements })
    return batch.call(this, statements, mode)
  }
  let reply
  try {
    reply = await request()
  } finally {
    proto.batch = batch
  }
  return { reply, ...recorded.find((r) => r.statements.some((x) => pattern.test(x.sql ?? x))) }
}

test('messages: a poll reads only this chat\'s "delete for me" hides, never the ones in your other chats', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com')
  await a.post('/api/friends/request', { userId: c.id })
  await c.post('/api/friends/respond', { userId: a.id, accept: true })
  await b.post(`/api/chats/${a.id}`, { body: 'hello alice' })
  const opened = (await a.get(`/api/chats/${b.id}`)).json
  // Afterwards Alice deletes a lot for herself in her chat with Carol: all of it newer than the Bob chat's cursor.
  for (let i = 0; i < 20; i++) {
    const note = (await c.post(`/api/chats/${a.id}`, { body: `note ${i}` })).json.message
    assert.equal((await a.request(`/api/chats/${c.id}/messages/${note.id}?for=me`, { method: 'DELETE' })).status, 200)
  }

  const poll = await recordBatch(() => a.get(`/api/chats/${b.id}?since=${opened.version}`), /m\.version > \?/)
  assert.deepEqual([poll.reply.json.hidden, poll.reply.json.version], [[], opened.version], 'none of them shows up here')
  const steps = []
  for (const statement of poll.statements.filter((x) => /message_hides/.test(x.sql ?? x))) {
    const { sql, args = [] } = typeof statement === 'string' ? { sql: statement } : statement
    steps.push(...(await poll.client.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows.map((r) => String(r.detail)))
  }
  const plans = steps.join('\n')
  assert.match(plans, /SEARCH message_hides USING INDEX message_hides_chat \(user_id=\? AND other_id=\? AND version>\?\)/, 'the hides since the cursor')
  assert.match(plans, /SEARCH message_hides USING COVERING INDEX message_hides_chat \(user_id=\? AND other_id=\?\)/, "the cursor's newest hide")
  assert.ok(steps.every((step) => !step.startsWith('SCAN ') || step === 'SCAN CONSTANT ROW'), plans)
})

// ---------------------------------------------------------------- online status

test('online status: shown only between connected people who both share it, never across a block; judged by the app clock', async (t) => {
  let clock = Date.parse('2026-11-20T10:00:00.000Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const t0 = clock
  const [a, b] = await chatPair(s) // Alice follows Bob; both active at 10:00
  const c = await s.user('carol@example.com')
  const iso = (ms) => new Date(ms).toISOString()
  /** Bob's online status everywhere Alice sees him. */
  const bobForAlice = async () => ({
    friends: (await a.get('/api/friends')).json.following.find((p) => p.userId === b.id)?.presence,
    profile: (await a.get('/api/people/bob')).json.presence,
    chats: (await a.get('/api/chats')).json.chats.find((x) => x.userId === b.id)?.presence,
    chat: (await a.get(`/api/chats/${b.id}`)).json.person.presence,
    poll: (await a.get(`/api/chats/${b.id}?since=0`)).json.person.presence,
  })
  const everywhere = (presence) => ({ friends: presence, profile: presence, chats: presence, chat: presence, poll: presence })

  clock += 60_000 // a minute later: still online
  assert.deepEqual(await bobForAlice(), everywhere({ online: true, lastSeenAt: iso(t0) }))
  clock = t0 + 3 * 60_000 // two minutes and more without a request from Bob: offline, last seen at 10:00
  assert.deepEqual(await bobForAlice(), everywhere({ online: false, lastSeenAt: iso(t0) }))
  // Any request of his counts (here: he looks at his followers, and sees Alice online too).
  assert.equal((await b.get('/api/friends')).json.followers.find((p) => p.userId === a.id).presence.online, true)
  assert.deepEqual(await bobForAlice(), everywhere({ online: true, lastSeenAt: iso(clock) }))

  // Strangers, and people who only asked to follow, see nothing.
  assert.equal((await c.get('/api/people/bob')).json.presence, null)
  await c.post('/api/friends/request', { userId: b.id })
  assert.deepEqual([(await b.get('/api/friends')).json.requests[0].presence, (await c.get('/api/friends')).json.requested[0].presence], [null, null])

  // Either of them turning it off hides it both ways.
  assert.deepEqual((await b.post('/api/account/presence', { show: false })).json, { showPresence: false })
  assert.equal((await b.get('/api/session')).json.user.showPresence, false)
  assert.deepEqual(await bobForAlice(), everywhere(null))
  assert.equal((await b.get('/api/people/alice')).json.presence, null, "while he hides his, he sees no one's")
  await b.post('/api/account/presence', { show: true })
  await a.post('/api/account/presence', { show: false })
  assert.deepEqual(await bobForAlice(), everywhere(null))
  assert.equal((await b.get('/api/people/alice')).json.presence, null)
  await a.post('/api/account/presence', { show: true })
  assert.equal((await b.get('/api/people/alice')).json.presence.online, true)
  assert.equal((await a.post('/api/account/presence', { show: 'no' })).status, 400)

  // A block hides it both ways.
  await b.post('/api/friends/block', { userId: a.id })
  assert.deepEqual([(await b.get('/api/people/alice')).json.presence, (await b.get('/api/friends')).json.blocked[0].presence], [null, null])
  assert.equal((await a.get('/api/people/bob')).status, 404)
  assert.deepEqual((await a.get('/api/chats')).json.chats.map((x) => x.userId), [])
})

/** Record every libSQL execute() in this process (sql and rows changed) until the test ends. */
function watchExecutes(t) {
  const probe = createClient({ url: ':memory:' })
  const proto = Object.getPrototypeOf(probe)
  probe.close()
  const execute = proto.execute
  const seen = []
  proto.execute = async function (statement, args) {
    const result = await execute.call(this, statement, args)
    seen.push({ sql: typeof statement === 'string' ? statement : statement.sql, rowsAffected: result.rowsAffected })
    return result
  }
  t.after(() => {
    proto.execute = execute
  })
  return seen
}

test('online status: activity is written at most once a minute, however many requests an open tab makes', async (t) => {
  let clock = Date.parse('2026-11-20T10:00:00.000Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const t0 = clock
  const a = await s.user('alice@example.com') // seen at 10:00
  const seen = watchExecutes(t)
  const writes = () => seen.filter((x) => /UPDATE users SET last_seen_at/.test(x.sql))
  const lastSeen = async () => (await s.repo.getUserById(a.id)).lastSeenAt

  for (let i = 0; i < 10; i++) {
    clock += 5_000 // a request every 5 seconds for 50 seconds
    assert.equal((await a.get('/api/chats/unread')).status, 200)
  }
  assert.deepEqual([writes().length, await lastSeen()], [0, new Date(t0).toISOString()], 'no writes within the minute')
  clock = t0 + 60_000
  await a.get('/api/chats/unread')
  assert.deepEqual([writes().length, await lastSeen()], [1, new Date(clock).toISOString()], 'a minute on: one write')

  // Several requests at once when a minute is up: the update itself checks, so only one of them changes it.
  clock += 60_000
  seen.length = 0
  await Promise.all(Array.from({ length: 5 }, () => a.get('/api/chats/unread')))
  assert.deepEqual([writes().reduce((n, x) => n + x.rowsAffected, 0), await lastSeen()], [1, new Date(clock).toISOString()])
})

// ---------------------------------------------------------------- profile details and photos

test('profile details: company, role and college are cleaned and checked, and shown wherever the person appears', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const admin = await s.user('owner@example.com', { role: 'admin' })
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com')

  const saved = await b.post('/api/account/profile', { company: '  Globex   Corp ', jobTitle: 'Senior\n\tSDE', college: 'State University of Springfield' })
  assert.deepEqual(saved.json, { company: 'Globex Corp', jobTitle: 'Senior SDE', college: 'State University of Springfield' })
  for (const [body, field] of [
    [{ company: 'x'.repeat(101) }, 'company'],
    [{ jobTitle: 'Engineer‮' }, 'jobTitle'],
    [{ jobTitle: '​' }, 'jobTitle'],
    [{ college: 42 }, 'college'],
    [{ company: 'Fine', college: null }, 'college'],
  ]) {
    const res = await b.post('/api/account/profile', body)
    assert.deepEqual([res.status, res.json.field], [400, field], JSON.stringify(body))
  }
  assert.equal((await b.post('/api/account/profile', { company: 'y'.repeat(100) })).status, 200, '100 characters are fine')
  // Details left out stay as they are; '' removes one.
  assert.deepEqual((await b.post('/api/account/profile', { company: 'Globex Corp', jobTitle: '' })).json, {
    company: 'Globex Corp', jobTitle: '', college: 'State University of Springfield',
  })

  const details = { avatarVersion: 0, company: 'Globex Corp', jobTitle: '', college: 'State University of Springfield' }
  const pick = (p) => ({ avatarVersion: p.avatarVersion, company: p.company, jobTitle: p.jobTitle, college: p.college })
  assert.deepEqual(pick((await b.get('/api/session')).json.user), details, 'the session')
  assert.deepEqual(pick((await c.get('/api/people/bob')).json), details, 'the profile, for anyone signed in')
  assert.deepEqual(pick((await c.get('/api/people?q=bob')).json.people[0]), details, 'search results')
  assert.deepEqual(pick((await a.get('/api/friends')).json.following[0]), details, 'follow lists')
  assert.deepEqual(pick((await a.get('/api/chats')).json.chats[0]), details, 'the chat list')
  assert.deepEqual(pick((await a.get(`/api/chats/${b.id}`)).json.person), details, 'the conversation')
  assert.deepEqual(pick((await a.get(`/api/friends/${b.id}/applications`)).json.owner), details, 'their applications')
  assert.deepEqual(pick((await admin.get('/api/admin/users')).json.users.find((u) => u.id === b.id)), details, 'the admin list')
  // Someone Bob blocked can't see them: for her, he doesn't exist.
  await b.post('/api/friends/block', { userId: c.id })
  assert.equal((await c.get('/api/people/bob')).status, 404)
  assert.deepEqual((await c.get('/api/people?q=globex')).json.people, [])
})

test('people search also finds people by company and college', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const a = await s.user('alice@example.com')
  const b = await s.user('bob@example.com')
  const c = await s.user('carol@example.com')
  await b.post('/api/account/profile', { company: 'Initech', jobTitle: 'Analyst', college: 'Shelbyville Institute of Technology' })
  await c.post('/api/account/profile', { company: 'Initrode', college: 'Ogdenville College' })
  const find = async (who, q) => (await who.get(`/api/people?q=${encodeURIComponent(q)}`)).json.people.map((p) => p.username)
  assert.deepEqual(await find(a, 'INITECH'), ['bob'], 'company, in any case')
  assert.deepEqual(await find(a, 'init'), ['bob', 'carol'])
  assert.deepEqual(await find(a, 'ville'), ['bob', 'carol'], 'college, anywhere in it')
  assert.deepEqual(await find(a, 'ogdenville college'), ['carol'])
  assert.deepEqual(await find(a, 'tech%'), [], '% is still no wildcard')
  await b.post('/api/friends/block', { userId: a.id })
  assert.deepEqual(await find(a, 'init'), ['carol'], 'never someone who blocked you')
})

test('profile photos: JPG, PNG or WebP up to 512 KB; replaced or removed; cached by version; hidden from people the owner blocked', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const [a, b] = await chatPair(s)
  const c = await s.user('carol@example.com')
  const put = (who, type, bytes) => who.request('/api/account/avatar', { method: 'PUT', body: { type, data: Buffer.from(bytes).toString('base64') } })
  const png = fakeFile('image/png', 512 * 1024)

  for (const [type, bytes, why] of [
    ['image/gif', Buffer.from('GIF89a and the rest'), 'a GIF'],
    ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'an SVG'],
    ['image/jpeg', png.subarray(0, 2000), 'a PNG called a JPEG'],
    ['image/png', asWebPage(png.subarray(0, 2000)), 'a web page called a PNG'],
  ]) {
    assert.equal((await put(b, type, bytes)).status, 400, why)
  }
  assert.equal((await b.request('/api/account/avatar', { method: 'PUT', body: { type: 'image/png', data: 'not base64!' } })).status, 400)
  assert.equal((await put(b, 'image/png', fakeFile('image/png', 512 * 1024 + 1))).status, 413, 'over 512 KB')
  assert.equal((await b.get('/api/session')).json.user.avatarVersion, 0, 'nothing stored')

  // Stored (512 KB exactly): a version, shown to anyone signed in, served as its type and cached for a year.
  const first = (await put(b, 'image/png', png)).json.avatarVersion
  assert.ok(Number.isSafeInteger(first) && first > 0, String(first))
  assert.equal((await c.get('/api/people/bob')).json.avatarVersion, first)
  const photo = await c.bytes(`/api/avatars/${b.id}?v=${first}`)
  assert.deepEqual([photo.status, photo.buffer.equals(png)], [200, true])
  assert.deepEqual(
    ['content-type', 'x-content-type-options', 'content-disposition', 'cache-control'].map((h) => photo.headers.get(h)),
    ['image/png', 'nosniff', 'inline', 'private, max-age=31536000, immutable'],
  )
  assert.equal((await c.bytes(`/api/avatars/${b.id}?v=1`)).headers.get('cache-control'), 'no-store', 'under an old version: sent, not cached')

  // Replaced: a new version with the new picture.
  const jpeg = fakeFile('image/jpeg', 3000)
  const second = (await put(b, 'image/jpeg', jpeg)).json.avatarVersion
  assert.notEqual(second, first)
  const replaced = await a.bytes(`/api/avatars/${b.id}?v=${second}`)
  assert.deepEqual([replaced.headers.get('content-type'), replaced.buffer.equals(jpeg)], ['image/jpeg', true])
  assert.equal((await put(a, 'image/webp', fakeFile('image/webp', 1000))).status, 200, 'WebP too')

  // Signed-in people only; nobody's photo for someone they blocked; 404 without one.
  assert.equal((await s.browser().bytes(`/api/avatars/${b.id}?v=${second}`)).status, 401)
  await b.post('/api/friends/block', { userId: c.id })
  assert.equal((await c.bytes(`/api/avatars/${b.id}?v=${second}`)).status, 404, 'blocked')
  assert.equal((await a.bytes(`/api/avatars/${b.id}?v=${second}`)).status, 200)
  assert.deepEqual((await b.del('/api/account/avatar')).json, { avatarVersion: 0 })
  assert.equal((await a.bytes(`/api/avatars/${b.id}?v=${second}`)).status, 404, 'removed')
  assert.equal((await a.get('/api/people/bob')).json.avatarVersion, 0)
})

// ---------------------------------------------------------------- notifications, email and suggestions

/** A mailer that keeps what it is asked to send; `failures` sends fail first. */
function fakeMailer() {
  const mailer = { sent: [], tries: 0, failures: 0 }
  mailer.send = async (mail) => {
    mailer.tries++
    if (mailer.failures > 0) {
      mailer.failures--
      throw new Error('SMTP is down')
    }
    mailer.sent.push(mail)
  }
  return mailer
}
const APP_URL = 'https://referbuddy.example'
/** The token in the newest confirmation email to `email`. */
const confirmToken = (mailer, email) =>
  /#verify=([A-Za-z0-9_-]+)/.exec(mailer.sent.filter((m) => m.to === email && /Confirm/.test(m.subject)).at(-1)?.text ?? '')?.[1]
const awayEmails = (mailer) => mailer.sent.filter((m) => !/Confirm/.test(m.subject))

test('notifications: the bell lists unread messages by sender, waiting requests and accepted ones, never message text; opening it marks them seen', async (t) => {
  let clock = Date.parse('2026-12-01T10:00:00.000Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  const [a, b] = await chatPair(s) // Alice follows Bob
  const c = await s.user('carol@example.com')
  clock += 60_000
  await b.post(`/api/chats/${a.id}`, { body: 'secret plans one' })
  await b.post(`/api/chats/${a.id}`, { body: 'secret plans two' })
  clock += 60_000
  await c.post('/api/friends/request', { userId: a.id }) // Carol asks to follow Alice
  await a.post('/api/friends/request', { userId: c.id }) // and Alice asks Carol, who accepts
  clock += 60_000
  await c.post('/api/friends/respond', { userId: a.id, accept: true })

  let n = (await a.get('/api/notifications')).json
  assert.equal(JSON.stringify(n).includes('secret plans'), false, 'the bell never carries message text')
  assert.deepEqual(
    n.items.map((i) => [i.type, i.person.username, i.count]),
    [['accepted', 'carol', undefined], ['request', 'carol', undefined], ['message', 'bob', 2], ['accepted', 'bob', undefined]],
    'newest first',
  )
  assert.deepEqual([n.enabled, n.unseen, n.unreadMessages, n.requests], [true, 4, 2, 1])

  // Opening the bell: all seen. Something new afterwards counts again.
  assert.equal((await a.post('/api/notifications/seen')).status, 200)
  n = (await a.get('/api/notifications')).json
  assert.deepEqual([n.items.length, n.unseen], [4, 0])
  clock += 60_000
  await b.post(`/api/chats/${a.id}`, { body: 'one more' })
  n = (await a.get('/api/notifications')).json
  assert.deepEqual([n.items.find((i) => i.type === 'message').count, n.unseen], [3, 1])

  // Read the chat: its item goes. Answer the request: its item goes.
  await a.get(`/api/chats/${b.id}`)
  await a.post('/api/friends/respond', { userId: c.id, accept: true })
  n = (await a.get('/api/notifications')).json
  assert.deepEqual(n.items.map((i) => i.type), ['accepted', 'accepted'])
  assert.deepEqual([n.unreadMessages, n.requests], [0, 0])

  // Turned off: no items, but the counts for the navigation badges stay.
  assert.deepEqual((await a.post('/api/account/notifications', { bell: false })).json, { notifyBell: false, notifyEmail: true })
  await b.post(`/api/chats/${a.id}`, { body: 'are you there?' })
  n = (await a.get('/api/notifications')).json
  assert.deepEqual([n.enabled, n.items, n.unseen, n.unreadMessages], [false, [], 0, 1])
  assert.equal((await a.get('/api/session')).json.user.notifyBell, false)
  assert.equal((await a.post('/api/account/notifications', { bell: 'off' })).status, 400)
  assert.equal((await a.post('/api/account/notifications', {})).status, 400)

  // A block hides that person's messages from the bell.
  await a.post('/api/account/notifications', { bell: true })
  await a.post('/api/friends/block', { userId: b.id })
  assert.deepEqual((await a.get('/api/notifications')).json.items.filter((i) => i.type === 'message'), [])
})

test('confirming an email: a link is sent at sign-up; it works once, for a day; only the newest link works', async (t) => {
  let clock = Date.parse('2026-12-01T10:00:00.000Z')
  const mailer = fakeMailer()
  const s = await startServer({ now: () => clock, mailer, appUrl: APP_URL })
  t.after(s.close)
  const a = await s.user('alice@example.com')
  await s.app.locals.idle()
  assert.equal((await a.get('/api/session')).json.canEmail, true)
  const first = confirmToken(mailer, 'alice@example.com')
  assert.ok(first, 'a confirmation email at sign-up')
  assert.ok(mailer.sent[0].text.includes(`${APP_URL}/#verify=`))

  // Asking again sends a new link; the first stops working.
  assert.deepEqual((await a.post('/api/account/email/verify')).json, { sent: true, email: 'alice@example.com' })
  const second = confirmToken(mailer, 'alice@example.com')
  assert.notEqual(second, first)
  const stranger = s.browser() // the link works without signing in
  assert.equal((await stranger.post('/api/verify-email', { token: first })).status, 400)
  assert.deepEqual((await stranger.post('/api/verify-email', { token: second })).json, { ok: true, email: 'alice@example.com' })
  assert.equal((await stranger.post('/api/verify-email', { token: second })).status, 400, 'only once')
  assert.equal((await a.get('/api/session')).json.user.emailVerified, true)
  assert.deepEqual((await a.post('/api/account/email/verify')).json, { verified: true, email: 'alice@example.com' })

  // A link expires after a day.
  const b = await s.user('bob@example.com')
  await s.app.locals.idle()
  clock += 25 * 60 * 60 * 1000
  assert.equal((await stranger.post('/api/verify-email', { token: confirmToken(mailer, 'bob@example.com') })).status, 400)
  assert.equal((await b.get('/api/session')).json.user.emailVerified, false)
  assert.equal((await stranger.post('/api/verify-email', { token: 'x'.repeat(43) })).status, 400)
  assert.equal((await stranger.post('/api/verify-email', { token: 5 })).status, 400)

  // Without email set up, nothing can be confirmed (and nothing is sent).
  const plain = await startServer()
  t.after(plain.close)
  const c = await plain.user('carol@example.com')
  assert.equal((await c.get('/api/session')).json.canEmail, false)
  assert.equal((await c.post('/api/account/email/verify')).status, 503)
})

test('away emails: one email when someone has been away 15 minutes with new messages, then none until they are back; never the text', async (t) => {
  const t0 = Date.parse('2026-12-01T10:00:00.000Z')
  let clock = t0
  const minutes = (m) => t0 + m * 60_000
  const mailer = fakeMailer()
  const s = await startServer({ now: () => clock, mailer, appUrl: APP_URL })
  t.after(s.close)
  const [a, b] = await chatPair(s) // both active at 10:00
  await s.app.locals.idle()
  const bobToken = confirmToken(mailer, 'bob@example.com')
  const send = async (body) => {
    await a.post(`/api/chats/${b.id}`, { body })
    await s.app.locals.idle()
  }

  // Bob is away, but hasn't confirmed his address: nothing is sent to it.
  clock = minutes(20)
  await send('secret plans')
  assert.equal(await s.app.locals.sendAwayEmails(), 0)
  assert.deepEqual(awayEmails(mailer), [])

  // Once confirmed (here without signing in, so he is still away), the next check emails him.
  await s.browser().post('/api/verify-email', { token: bobToken })
  assert.equal(await s.app.locals.sendAwayEmails(), 1)
  let [mail] = awayEmails(mailer)
  assert.equal(mail.to, 'bob@example.com')
  assert.equal(mail.subject, 'Alice sent you a message on ReferBuddy')
  assert.ok(mail.text.includes('Alice (@alice): 1 message') && mail.text.includes(APP_URL))
  assert.equal(`${mail.text}${mail.html}`.includes('secret plans'), false, 'never the text')

  // More messages while he is still away: no more emails.
  await send('and another')
  assert.equal(await s.app.locals.sendAwayEmails(), 0)
  assert.equal(awayEmails(mailer).length, 1)

  // He comes back; away again, a message after 5 minutes waits; at 15 minutes away the check sends it.
  clock = minutes(30)
  await b.get('/api/session')
  clock = minutes(35)
  await send('back yet?')
  assert.equal(awayEmails(mailer).length, 1, 'only 5 minutes away')
  clock = minutes(46)
  assert.equal(await s.app.locals.sendAwayEmails(), 1)
  ;[, mail] = awayEmails(mailer)
  assert.ok(mail.text.includes('Alice (@alice): 1 message'), 'only what came while he was away')

  // A message to someone already away 15 minutes is emailed at once, when it is sent.
  clock = minutes(50)
  await b.get('/api/session')
  clock = minutes(70)
  await send('right away')
  assert.equal(awayEmails(mailer).length, 3)

  // If sending fails, a later check tries again.
  clock = minutes(75)
  await b.get('/api/session')
  clock = minutes(95)
  mailer.failures = 1
  await send('try, try again')
  await s.app.locals.sendAwayEmails()
  assert.deepEqual([awayEmails(mailer).length, mailer.tries - mailer.sent.length], [4, 1])

  // Turned off: no more emails.
  clock = minutes(100)
  await b.post('/api/account/notifications', { email: false })
  clock = minutes(130)
  await send('hello?')
  assert.equal(await s.app.locals.sendAwayEmails(), 0)
  assert.equal(awayEmails(mailer).length, 4)
})

test('away emails: a scheduler can ask for them with the secret; without one the address does not exist', async (t) => {
  const secret = 'a-long-enough-cron-secret'
  const s = await startServer({ mailer: fakeMailer(), appUrl: APP_URL, cronSecret: secret })
  t.after(s.close)
  const b = s.browser()
  assert.equal((await b.get('/api/cron/notifications')).status, 401)
  assert.equal((await b.request('/api/cron/notifications', { headers: { Authorization: 'Bearer wrong' } })).status, 401)
  assert.deepEqual((await b.request('/api/cron/notifications', { headers: { Authorization: `Bearer ${secret}` } })).json, { emailed: 0 })
  const plain = await startServer()
  t.after(plain.close)
  assert.equal((await plain.browser().get('/api/cron/notifications')).status, 404)
})

test("suggestions: never you, people you follow or asked, people you dismissed, anyone across a block, or anyone who opted out", async (t) => {
  const s = await startServer({ limits: { signup: { windowMs: 60_000, max: 100 } } })
  t.after(s.close)
  const people = {}
  for (const name of ['dave', 'alice', 'bob', 'carol', 'erin', 'frank', 'gina']) people[name] = await s.user(`${name}@example.com`)
  const suggested = async (who) => {
    const res = await who.get('/api/suggestions')
    assert.equal(res.status, 200)
    return Object.fromEntries(res.json.people.map((p) => [p.username, p]))
  }
  const d = people.dave
  await d.post('/api/account/profile', { company: 'Acme' })
  await people.alice.post('/api/account/profile', { company: 'Acme', jobTitle: 'SDE' })

  let found = await suggested(d)
  assert.deepEqual(Object.keys(found).sort(), ['alice', 'bob', 'carol', 'erin', 'frank', 'gina'])
  assert.equal(found.alice.reason, 'Also at Acme')
  assert.equal(found.bob.reason, 'New to ReferBuddy')
  assert.deepEqual(Object.keys(found.alice).sort(), ['avatarVersion', 'college', 'company', 'jobTitle', 'name', 'reason', 'userId', 'username'])

  await d.post('/api/friends/request', { userId: people.alice.id }) // asked: never again, even after cancelling
  await d.post('/api/friends/cancel', { userId: people.alice.id })
  assert.deepEqual((await d.post('/api/suggestions/dismiss', { userId: people.bob.id })).json, { ok: true })
  await people.carol.post('/api/friends/block', { userId: d.id })
  await d.post('/api/friends/block', { userId: people.erin.id })
  assert.deepEqual((await people.frank.post('/api/account/suggest-me', { show: false })).json, { suggestMe: false })
  await people.gina.post('/api/friends/request', { userId: d.id }) // waiting in Dave's requests
  assert.deepEqual(Object.keys(await suggested(d)), [])

  // Once Dave accepts Gina, she follows him: suggested to him, to follow back.
  await d.post('/api/friends/respond', { userId: people.gina.id, accept: true })
  found = await suggested(d)
  assert.deepEqual(Object.keys(found), ['gina'])
  assert.equal(found.gina.reason, 'Follows you')
  // A block works both ways; and Gina, who asked to follow Dave, never sees him suggested.
  for (const who of ['carol', 'erin', 'gina']) assert.equal('dave' in (await suggested(people[who])), false, who)
  assert.equal('frank' in (await suggested(people.bob)), false, 'Frank opted out')

  assert.equal((await d.post('/api/suggestions/dismiss', { userId: 999999 })).status, 200, 'the same answer for anyone')
  assert.equal((await d.post('/api/suggestions/dismiss', { userId: 'x' })).status, 400)
  assert.equal((await people.bob.post('/api/account/suggest-me', { show: 'no' })).status, 400)
})

test('suggestions: picked at random, the more relevant more often', async () => {
  const { pickSuggestions } = await import('./suggest.js')
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const candidate = (username, extra = {}) => ({
    userId: username.length, username, name: '', avatarVersion: 0, company: '', jobTitle: '', college: '',
    createdAt: '2025-01-01T00:00:00.000Z', lastSeenAt: null, followsYou: false, mutual: 0, sameCompany: false, sameCollege: false, ...extra,
  })
  const pool = [candidate('plain'), candidate('follower', { followsYou: true }), candidate('colleague', { sameCompany: true, company: 'Acme' })]
  const half = () => 0.5
  assert.deepEqual(pickSuggestions(pool, { count: 3, now, random: half }).map((p) => [p.username, p.reason]), [
    ['follower', 'Follows you'],
    ['colleague', 'Also at Acme'],
    ['plain', 'Suggested for you'],
  ])
  assert.equal(pickSuggestions(pool, { count: 2, now }).length, 2)
  // Over many picks of one, everyone comes up, the follower most often.
  const counts = { plain: 0, follower: 0, colleague: 0 }
  for (let i = 0; i < 2000; i++) counts[pickSuggestions(pool, { count: 1, now })[0].username]++
  assert.ok(counts.plain > 0 && counts.follower > counts.colleague && counts.colleague > counts.plain, JSON.stringify(counts))
})

test('migration 11: an existing database keeps everything; everyone starts with notifications on and an unconfirmed address', async (t) => {
  const db = fileDatabase(t)
  await versionNineDatabase(db)
  const raw = db.raw()
  const rows = async (sql) => (await raw.execute(sql)).rows.map((r) => Object.values(r))
  const tables = ['users', 'connections', 'messages', 'attachments', 'attachment_parts', 'message_hides', 'sessions']
  const before = {}
  for (const table of tables) before[table] = await rows(`SELECT * FROM ${table} ORDER BY rowid`)
  await db.open().init()
  assert.deepEqual(await rows("SELECT value FROM meta WHERE key = 'schemaVersion'"), [[String(MIGRATIONS.length)]])
  // Rows that existed are all still there (new columns only add values at the end of each row).
  for (const table of tables) {
    const after = await rows(`SELECT * FROM ${table} ORDER BY rowid`)
    assert.equal(after.length, before[table].length, table)
    if (table !== 'messages' && table !== 'attachment_parts') {
      after.forEach((row, i) => assert.deepEqual(row.slice(0, before[table][i].length).slice(0, 10), before[table][i].slice(0, 10), table))
    }
  }
  assert.deepEqual(
    await rows('SELECT id, notify_bell, notify_email, email_verified, notifications_seen_at, away_emailed_at, suggest_me FROM users ORDER BY id'),
    [1, 2, 3].map((id) => [id, 1, 1, null, null, null, 1]),
  )
  assert.deepEqual(await rows('SELECT count(*) FROM suggestion_hides'), [[0]])
  assert.deepEqual(await rows('SELECT count(*) FROM email_tokens'), [[0]])
})

// ---------------------------------------------------------------- API keys and /api/v1

const DAY_MS = 24 * 60 * 60 * 1000
/** Calls the API the way a script does: with an API key, and no cookie. */
function apiClient(s, key) {
  const b = s.browser()
  const auth = { Authorization: `Bearer ${key}` }
  return {
    get: (url) => b.request(url, { headers: auth }),
    post: (url, body) => b.request(url, { method: 'POST', body, headers: auth }),
    patch: (url, body) => b.request(url, { method: 'PATCH', body, headers: auth }),
    del: (url) => b.request(url, { method: 'DELETE', headers: auth }),
    raw: (url, { headers = {}, ...options }) => b.request(url, { ...options, headers: { ...auth, ...headers } }),
  }
}
const createKey = (b, body = {}) => b.post('/api/account/api-keys', { name: 'Laptop script', access: 'write', days: 90, ...body })

test('API keys: shown once, kept only as a keyed fingerprint, read-only or read and write, expiring, deletable, limited', async (t) => {
  let clock = Date.parse('2026-12-17T10:00:00.000Z')
  const db = fileDatabase(t)
  const s = await startServer({ repo: db.open(), now: () => clock })
  t.after(s.close)
  const alice = await s.user('alice@example.com')

  // The key is in this reply and nowhere else.
  const made = await createKey(alice)
  assert.equal(made.status, 201)
  const key = made.json.key
  assert.match(key, /^rb_[A-Za-z0-9_-]{43}$/)
  const info = made.json.apiKey
  assert.deepEqual(info, {
    id: info.id, name: 'Laptop script', hint: key.slice(-4), access: 'write',
    createdAt: '2026-12-17T10:00:00.000Z', expiresAt: '2027-03-17T10:00:00.000Z', lastUsedAt: null,
  })
  const listed = await alice.get('/api/account/api-keys')
  assert.deepEqual(listed.json, { keys: [info], max: 10 })
  // The database keeps a fingerprint keyed from the pepper: neither the key nor a plain hash of it.
  const stored = String((await db.raw().execute('SELECT key_hash FROM api_keys')).rows[0].key_hash)
  assert.notEqual(stored, key)
  assert.notEqual(stored, createHash('sha256').update(key).digest('hex'))

  // A script: the key, no cookie.
  const script = apiClient(s, key)
  assert.deepEqual((await script.get('/api/v1/jobs')).json, { jobs: [] })
  assert.equal((await alice.get('/api/account/api-keys')).json.keys[0].lastUsedAt, '2026-12-17T10:00:00.000Z')
  const wrong = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')
  for (const bad of [apiClient(s, wrong), apiClient(s, 'not-a-key'), s.browser()]) {
    const res = await bad.get('/api/v1/jobs')
    assert.equal(res.status, 401)
    assert.match(res.json.error, /API key/)
  }
  // A session cookie doesn't open the API, and a key doesn't open the rest of the site.
  assert.equal((await alice.get('/api/v1/jobs')).status, 401)
  assert.equal((await script.get('/api/data')).status, 401)
  assert.equal((await script.get('/api/notifications')).status, 401)
  assert.equal((await script.raw('/api/account/api-keys', { method: 'POST', body: { name: 'x', access: 'write', days: 30 } })).status, 401)

  // A read-only key can look but not change anything.
  const readOnly = apiClient(s, (await createKey(alice, { name: 'Dashboard', access: 'read', days: null })).json.key)
  assert.equal((await readOnly.get('/api/v1/statuses')).status, 200)
  const refused = await readOnly.post('/api/v1/jobs', { company: 'Acme', role: 'SDE' })
  assert.equal(refused.status, 403)
  assert.match(refused.json.error, /read-only/)
  assert.equal((await alice.get('/api/data')).json.jobs.length, 0)

  // A 30-day key stops after 30 days; one that never expires keeps working.
  const monthly = apiClient(s, (await createKey(alice, { name: 'Monthly', days: 30 })).json.key)
  assert.equal((await monthly.get('/api/v1/jobs')).status, 200)
  clock += 31 * DAY_MS
  assert.equal((await monthly.get('/api/v1/jobs')).status, 401)
  assert.equal((await readOnly.get('/api/v1/jobs')).status, 200)
  assert.equal((await alice.login('alice@example.com')).status, 200) // the session itself lasts 14 days

  // Deleting a key stops it at once; nobody else can delete yours.
  const bob = await s.user('bob@example.com')
  assert.equal((await bob.del(`/api/account/api-keys/${info.id}`)).status, 404)
  assert.equal((await script.get('/api/v1/jobs')).status, 200)
  assert.equal((await alice.del(`/api/account/api-keys/${info.id}`)).status, 200)
  assert.equal((await script.get('/api/v1/jobs')).status, 401)

  // At most 10 each (expired ones count until deleted).
  for (let i = 0; i < 8; i++) assert.equal((await createKey(alice, { name: `Key ${i}` })).status, 201)
  const tooMany = await createKey(alice, { name: 'One more' })
  assert.equal(tooMany.status, 409)
  assert.match(tooMany.json.error, /Delete one/)

  // Names and choices are checked.
  for (const body of [{ name: '  ' }, { name: 'x'.repeat(61) }, { access: 'admin' }, { days: 7 }, { days: '30' }]) {
    assert.equal((await createKey(bob, body)).status, 400, JSON.stringify(body))
  }

  // After an admin resets your password, keys wait until you choose a new one; deleting an account deletes its keys.
  const bobApi = apiClient(s, (await createKey(bob)).json.key)
  assert.equal((await bobApi.get('/api/v1/jobs')).status, 200)
  await s.repo.setPassword(bob.id, await hashPassword('a temporary password 123', pepper), { mustChangePassword: true })
  const waiting = await bobApi.get('/api/v1/jobs')
  assert.equal(waiting.status, 403)
  assert.match(waiting.json.error, /new password/)
  await s.repo.deleteUser(bob.id)
  assert.equal((await bobApi.get('/api/v1/jobs')).status, 401)
  assert.equal(Number((await db.raw().execute({ sql: 'SELECT count(*) AS n FROM api_keys WHERE user_id = ?', args: [bob.id] })).rows[0].n), 0)
})

test('API: each key is rate-limited, with Retry-After', async (t) => {
  const s = await startServer({ limits: { api: { windowMs: 60_000, max: 3 } } })
  t.after(s.close)
  const alice = await s.user('alice@example.com')
  const api = apiClient(s, (await createKey(alice)).json.key)
  for (let i = 0; i < 3; i++) assert.equal((await api.get('/api/v1/jobs')).status, 200)
  const limited = await api.get('/api/v1/jobs')
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
  // Another key of yours has its own allowance.
  assert.equal((await apiClient(s, (await createKey(alice, { name: 'Other' })).json.key).get('/api/v1/jobs')).status, 200)
})

test('API: add one job or a batch, skip or update duplicates, change fields, check and list; never delete', async (t) => {
  let clock = Date.parse('2026-12-17T10:00:00.000Z')
  const s = await startServer({ now: () => clock, limits: { api: { windowMs: 60_000, max: 1000 } } })
  t.after(s.close)
  const alice = await s.user('alice@example.com')
  const api = apiClient(s, (await createKey(alice)).json.key)
  const state = async () => (await alice.get('/api/data')).json
  const count = async () => (await state()).jobs.length

  assert.deepEqual((await api.get('/api/v1/statuses')).json.statuses.map((x) => x.label).slice(0, 3), ['Directly applied', 'Asked for referral', 'Got referral'])

  // One job; a status by its label in any letter case. Applied today unless it says otherwise.
  const revision = (await state()).revision
  const added = await api.post('/api/v1/jobs', { company: 'Acme', role: 'SDE', jobLink: 'acme.example/jobs/1', status: 'GOT REFERRAL' })
  assert.equal(added.status, 201)
  assert.equal(added.json.result, 'created')
  const first = added.json.job
  assert.deepEqual(
    [first.jobLink, first.status, first.statusLabel, first.appliedOn, first.history.length],
    ['https://acme.example/jobs/1', 'got-referral', 'Got referral', '2026-12-17', 1],
  )
  // An ordinary job: the app has it, and open tabs see the change.
  assert.deepEqual((await state()).jobs.map((j) => j.id), [first.id])
  assert.equal((await state()).revision, revision + 1)

  // The same link again (tracking parameters don't matter): skipped, with the job you have.
  const again = await api.post('/api/v1/jobs', { company: 'Acme Inc', role: 'Software Engineer', jobLink: 'https://acme.example/jobs/1?utm_source=feed' })
  assert.equal(again.status, 200)
  assert.deepEqual([again.json.result, again.json.job.id, again.json.matchedBy], ['duplicate', first.id, ['Same job link']])
  assert.equal(await count(), 1)

  // Updated instead, when asked: only the fields sent change; a new status goes into the history.
  clock += 60_000
  const updated = await api.post('/api/v1/jobs', { jobLink: 'https://acme.example/jobs/1', status: 'Rejected', onDuplicate: 'update' })
  assert.equal(updated.status, 200)
  assert.deepEqual([updated.json.result, updated.json.job.id, updated.json.job.company], ['updated', first.id, 'Acme'])
  assert.deepEqual(updated.json.job.history.map((h) => h.label), ['Got referral', 'Rejected'])
  assert.equal(await count(), 1)

  // Same company and role: the same job when one of them has no link or job ID; two postings when both differ.
  const noLink = await api.post('/api/v1/jobs', { company: 'acme', role: 'sde' })
  assert.deepEqual([noLink.json.result, noLink.json.matchedBy], ['duplicate', ['Same company & role']])
  const secondPosting = await api.post('/api/v1/jobs', { company: 'Acme', role: 'SDE', jobLink: 'https://acme.example/jobs/2' })
  assert.equal(secondPosting.json.result, 'created')
  assert.equal((await api.post('/api/v1/jobs', { company: 'Acme', role: 'SDE', onDuplicate: 'add' })).json.result, 'created')
  assert.equal(await count(), 3)

  // A batch is all or nothing, and can't add the same job twice.
  const bad = await api.post('/api/v1/jobs', { jobs: [{ company: 'Globex', role: 'PM' }, { company: 'Initech', status: 'Interviewing' }] })
  assert.equal(bad.status, 400)
  assert.match(bad.json.error, /^Job 2: There's no status "Interviewing"\. Your statuses: Directly applied, Asked for referral/)
  assert.equal(await count(), 3)
  const batch = await api.post('/api/v1/jobs', {
    jobs: [
      { company: 'Globex', role: 'PM', jobId: 'GX-1001', appliedOn: '2026-12-01' },
      { company: 'Initech', role: 'QA', jobLink: 'https://initech.example/careers/42' },
      { company: 'Globex', role: 'Product Manager', jobId: 'gx1001' },
    ],
  })
  assert.equal(batch.status, 201)
  assert.deepEqual(batch.json.results.map((r) => r.result), ['created', 'created', 'duplicate'])
  assert.equal(batch.json.results[2].job.id, batch.json.results[0].job.id)
  assert.equal(batch.json.results[0].job.appliedOn, '2026-12-01')
  assert.equal(await count(), 5)

  // What a script sends is checked, and nothing is stored when it's wrong.
  const problems = [
    [{ company: 'A', link: 'https://a.example' }, /Unknown field "link"/],
    [{ company: 'A', appliedOn: '17/12/2026' }, /appliedOn/],
    [{ company: 'A', appliedOn: '2026-02-30' }, /appliedOn/],
    [{ company: { name: 'A' } }, /"company" must be text/],
    [{ notes: 'only notes' }, /needs a company, role, jobId or jobLink/],
    [{ company: 'A'.repeat(301) }, /too long/],
    [{ company: 'A', onDuplicate: 'merge' }, /onDuplicate/],
    [{ jobs: 'nope' }, /either one job/],
    [{ jobs: [] }, /no jobs/],
    [[{ company: 'A' }], /JSON object/],
  ]
  for (const [body, error] of problems) {
    const res = await api.post('/api/v1/jobs', body)
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.match(res.json.error, error)
  }
  assert.equal((await api.post('/api/v1/jobs', { jobs: Array.from({ length: 51 }, (_, i) => ({ company: `C${i}` })) })).status, 413)
  const form = await api.raw('/api/v1/jobs', { method: 'POST', raw: 'company=Acme', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
  assert.equal(form.status, 415)
  assert.equal(await count(), 5)

  // Changing a job: only what's sent; a new status joins the history.
  clock += 60_000
  const id = secondPosting.json.job.id
  const patched = await api.patch(`/api/v1/jobs/${id}`, { status: 'applied with referral', referrer: 'Priya' })
  assert.equal(patched.status, 200)
  assert.deepEqual([patched.json.job.referrer, patched.json.job.company, patched.json.job.updatedAt], ['Priya', 'Acme', new Date(clock).toISOString()])
  assert.deepEqual(patched.json.job.history.map((h) => h.label), ['Directly applied', 'Applied with referral'])
  assert.equal((await api.patch('/api/v1/jobs/no-such-job', { notes: 'x' })).status, 404)
  for (const body of [{}, { status: '' }, { company: '', role: '', jobLink: '' }, { id: 'other' }]) {
    assert.equal((await api.patch(`/api/v1/jobs/${id}`, body)).status, 400, JSON.stringify(body))
  }

  // Reading: one job, the jobs in one status, and "already applied?".
  assert.equal((await api.get(`/api/v1/jobs/${first.id}`)).json.job.statusLabel, 'Rejected')
  assert.deepEqual((await api.get('/api/v1/jobs?status=rejected')).json.jobs.map((j) => j.id), [first.id])
  assert.equal((await api.get('/api/v1/jobs?status=Nope')).status, 400)
  const check = await api.get(`/api/v1/jobs/check?link=${encodeURIComponent('https://acme.example/jobs/1?ref=feed')}`)
  assert.equal(check.json.tracked, true)
  assert.deepEqual(check.json.matches.map((m) => [m.job.id, m.matchedBy]), [[first.id, ['Same job link']]])
  assert.equal((await api.get('/api/v1/jobs/check?jobId=GX1001')).json.tracked, true)
  assert.equal((await api.get('/api/v1/jobs/check?link=https://nowhere.example/x')).json.tracked, false)
  assert.equal((await api.get('/api/v1/jobs/check')).status, 400)
  const all = (await api.get('/api/v1/jobs')).json.jobs
  assert.equal(all.length, 5)
  assert.ok(all.every((j, i) => i === 0 || all[i - 1].createdAt >= j.createdAt))

  // Never deleting, and unknown addresses say so.
  const del = await api.del(`/api/v1/jobs/${first.id}`)
  assert.equal(del.status, 405)
  assert.match(del.json.error, /can't be deleted/)
  assert.equal(await count(), 5)
  assert.equal((await api.get('/api/v1/nothing')).status, 404)

  // Someone else's key never reaches your jobs.
  const bob = await s.user('bob@example.com')
  const bobApi = apiClient(s, (await createKey(bob)).json.key)
  assert.deepEqual((await bobApi.get('/api/v1/jobs')).json.jobs, [])
  assert.equal((await bobApi.get(`/api/v1/jobs/${first.id}`)).status, 404)
  assert.equal((await bobApi.patch(`/api/v1/jobs/${first.id}`, { notes: 'mine now' })).status, 404)
  assert.equal((await bobApi.post('/api/v1/jobs', { jobLink: 'https://acme.example/jobs/1' })).json.result, 'created')
  assert.equal(await count(), 5)
})

test('migration 12: an existing database keeps everything and starts with no API keys', async (t) => {
  const db = fileDatabase(t)
  await versionNineDatabase(db)
  const raw = db.raw()
  const usersBefore = (await raw.execute('SELECT id, email, username FROM users ORDER BY id')).rows.map((r) => Object.values(r))
  await db.open().init()
  assert.equal(String((await raw.execute("SELECT value FROM meta WHERE key = 'schemaVersion'")).rows[0].value), String(MIGRATIONS.length))
  assert.deepEqual((await raw.execute('SELECT id, email, username FROM users ORDER BY id')).rows.map((r) => Object.values(r)), usersBefore)
  assert.equal(Number((await raw.execute('SELECT count(*) AS n FROM api_keys')).rows[0].n), 0)
})
