import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { hash } from '@node-rs/argon2'
import express from 'express'
import { createApp, createMisconfiguredApp, privateFileGuard } from './app.js'
import { parseTrustProxy, readEnvFile, tursoFromEnv } from './config.js'
import { openDatabase } from './db.js'
import { hashPassword, needsRehash, passwordProblem, verifyPassword } from './password.js'
import { jobsCsv } from '../src/lib/io.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const EMAIL = 'me@example.com'
const PASSWORD = 'correct horse battery staple'
const pepper = randomBytes(32)
const memoryDb = () => openDatabase({ url: ':memory:' })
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

async function startServer({ withAccount = true, repo = memoryDb(), ...options } = {}) {
  if (withAccount && !(await repo.getAccount())) await repo.setAccount(EMAIL, await hashPassword(PASSWORD, pepper))
  const { server, base } = await listen(createApp({ repo, getPepper: () => pepper, ...options }))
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
    const json = res.status === 204 ? null : await res.json().catch(() => null)
    return { status: res.status, json, headers: res.headers, setCookie: res.headers.get('set-cookie') }
  }
  const login = async (email = EMAIL, password = PASSWORD) => {
    const r = await request('/api/login', { method: 'POST', body: { email, password } })
    if (r.status === 200) cookie = r.setCookie.split(';')[0]
    return r
  }
  const useCookie = (setCookie) => {
    cookie = setCookie.split(';')[0]
  }
  return { base, repo, request, login, useCookie, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('passwords: Argon2id, fresh salt per hash, pepper required, Unicode-normalised', async () => {
  const a = await hashPassword(PASSWORD, pepper)
  const b = await hashPassword(PASSWORD, pepper)
  assert.match(a, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/)
  assert.notEqual(a, b, 'same password must hash differently (random salt)')
  assert.equal(await verifyPassword(a, PASSWORD, pepper), true)
  assert.equal(await verifyPassword(a, 'not the password', pepper), false)
  assert.equal(await verifyPassword(a, PASSWORD, randomBytes(32)), false, 'wrong pepper must fail')
  assert.equal(await verifyPassword('garbage', PASSWORD, pepper), false)

  const composed = await hashPassword('café au lait 2026!', pepper)
  assert.equal(await verifyPassword(composed, 'café au lait 2026!', pepper), true)

  assert.equal(needsRehash(a), false)
  assert.equal(needsRehash('$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaA'), true)
  assert.equal(needsRehash('$2b$10$abcdefghijklmnopqrstuv'), true)
})

test('password policy', () => {
  assert.match(passwordProblem('short'), /at least 12/)
  assert.match(passwordProblem('aaaaaaaaaaaaaaaa'), /repetitive/)
  assert.match(passwordProblem('Password1234'), /most common/)
  assert.match(passwordProblem('me@example.com', 'ME@example.com'), /email/)
  assert.equal(passwordProblem(PASSWORD, EMAIL), null)
})

test('.env reader ignores inline comments and quotes; TRUST_PROXY parsing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-env-'))
  try {
    const file = path.join(dir, '.env')
    writeFileSync(
      file,
      [
        '# comment line',
        'COOKIE_SECURE=true   # set when served over HTTPS',
        'PORT=3000#not-a-comment',
        'QUOTED="a value # with hash" # trailing comment',
        "SINGLE='x'",
        'export EXPORTED=yes',
        'JOB_TRACKER_PEPPER=abc+/=',
        'EMPTY=',
      ].join('\r\n'),
    )
    assert.deepEqual(readEnvFile(file), {
      COOKIE_SECURE: 'true', PORT: '3000#not-a-comment', QUOTED: 'a value # with hash', SINGLE: 'x', EXPORTED: 'yes', JOB_TRACKER_PEPPER: 'abc+/=', EMPTY: '',
    })
  } finally {
    removeDir(dir)
  }
  assert.equal(parseTrustProxy(undefined), false)
  assert.equal(parseTrustProxy('true'), true)
  assert.equal(parseTrustProxy('FALSE'), false)
  assert.equal(parseTrustProxy('1'), 1)
  assert.equal(parseTrustProxy('loopback'), 'loopback')
})

test('Turso settings are found under the default names or a custom Vercel prefix', () => {
  const url = 'libsql://job-tracker-me.aws-us-east-1.turso.io'
  assert.deepEqual(tursoFromEnv({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: 't1' }), { url, authToken: 't1' })
  assert.deepEqual(tursoFromEnv({ STORAGE_URL: url, STORAGE_AUTH_TOKEN: 't2', OTHER_URL: 'https://x' }), { url, authToken: 't2' })
  assert.deepEqual(tursoFromEnv({ STORAGE_TURSO_DATABASE_URL: url, STORAGE_TURSO_AUTH_TOKEN: 't3' }), { url, authToken: 't3' })
  assert.deepEqual(tursoFromEnv({ MYDB_URL: ` ${url} `, MYDB_TOKEN: 't4' }), { url, authToken: 't4' })
  assert.equal(tursoFromEnv({ DATABASE_URL: 'postgres://x', SOME_URL: 'https://example.com' }), null)
})

test('no account yet: the app asks for setup; browser setup is off without a token', async (t) => {
  const s = await startServer({ withAccount: false })
  t.after(s.close)
  assert.deepEqual((await s.request('/api/session')).json, { authenticated: false, setupRequired: true, hosted: false, webSetup: false })
  assert.equal((await s.login()).status, 409)
  assert.equal((await s.request('/api/setup', { method: 'POST', body: { email: EMAIL, password: PASSWORD, token: 'x'.repeat(20) } })).status, 404)
})

test('one-time browser setup: needs the token, checks the password, works once, is rate limited', async (t) => {
  const TOKEN = 'a-long-random-setup-token'
  const s = await startServer({ withAccount: false, setupToken: TOKEN, loginLimit: { windowMs: 60_000, perIp: 3 } })
  t.after(s.close)
  const setup = (body) => s.request('/api/setup', { method: 'POST', body })
  assert.equal((await s.request('/api/session')).json.webSetup, true)
  assert.equal((await setup({ email: EMAIL, password: PASSWORD, token: 'not-the-setup-token!!' })).status, 403)
  assert.match((await setup({ email: EMAIL, password: 'short', token: TOKEN })).json.error, /at least 12/)
  const ok = await setup({ email: ` ${EMAIL} `, password: PASSWORD, token: TOKEN })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { authenticated: true, email: EMAIL, hosted: false })
  assert.match(ok.setCookie, /^jt_session=.*HttpOnly; SameSite=Strict/)
  s.useCookie(ok.setCookie)
  assert.equal((await s.request('/api/data')).status, 200, 'signed in right away')
  assert.equal((await setup({ email: 'intruder@example.com', password: PASSWORD, token: TOKEN })).status, 409, 'only once')
  assert.equal((await s.repo.getAccount()).email, EMAIL)

  const fresh = await startServer({ withAccount: false, setupToken: TOKEN, loginLimit: { windowMs: 60_000, perIp: 2 } })
  t.after(fresh.close)
  for (let i = 0; i < 2; i++) assert.equal((await fresh.request('/api/setup', { method: 'POST', body: { email: EMAIL, password: PASSWORD, token: `guess-number-${i}-xxxxxx` } })).status, 403)
  assert.equal((await fresh.request('/api/setup', { method: 'POST', body: { email: EMAIL, password: PASSWORD, token: TOKEN } })).status, 429, 'guessing the token is rate limited too')
})

test('sign-in: same error for wrong email or password; hardened session cookie', async (t) => {
  const s = await startServer()
  t.after(s.close)
  assert.deepEqual((await s.request('/api/session')).json, { authenticated: false })
  assert.equal((await s.request('/api/data')).status, 401)

  const wrongPassword = await s.login(EMAIL, 'not the password')
  const wrongEmail = await s.login('someone@example.com', PASSWORD)
  assert.equal(wrongPassword.status, 401)
  assert.equal(wrongEmail.status, 401)
  assert.deepEqual(wrongPassword.json, wrongEmail.json)
  assert.equal(wrongPassword.setCookie, null)

  const ok = await s.login('  Me@Example.com ', PASSWORD)
  assert.equal(ok.status, 200)
  assert.match(ok.setCookie, /^jt_session=[A-Za-z0-9_-]{43}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=1209600$/)
  assert.deepEqual((await s.request('/api/session')).json, { authenticated: true, email: EMAIL, hosted: false })

  const data = await s.request('/api/data')
  assert.equal(data.status, 200)
  assert.ok(data.json.statuses.some((st) => st.label === 'Nobody gave referral'))
  assert.equal(data.headers.get('cache-control'), 'no-store')
})

test('security headers', async (t) => {
  const s = await startServer()
  t.after(s.close)
  const r = await s.request('/api/session')
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/)
  assert.equal(r.headers.get('x-frame-options'), 'DENY')
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(r.headers.get('x-powered-by'), null)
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
  assert.equal(await rawGet(port, '/api/session', `evil.example:${port}`), 403)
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
  for (const url of [
    '/data/job-tracker.db', '/DATA/Job-Tracker.DB', '/%64ata/notes.txt', '/data/x.txt?raw', '/.env', '/server/app.js',
    `/@fs${fsRoot}/data/job-tracker.db`, `/@fs${fsRoot}/SERVER/config.js`, '/src/../data/x', '/elsewhere/backup.sqlite', '/a.db-wal',
    '/data./notes.txt', '/server./app.js', '/data%20/notes.txt', '/server/app.js.', '/data/job-tracker.db::$DATA', '/x.db%3A%3A%24DATA',
  ]) {
    assert.equal(await status(url), 404, url)
  }
  for (const url of ['/', '/src/main.jsx', '/@vite/client', '/@id/virtual:thing', '/node_modules/.vite/deps/react.js', '/database-notes']) {
    assert.equal(await status(url), 200, url)
  }
  assert.equal(await status('/%E0%A4%A'), 400)
})

test('sessions expire, and logout ends them', async (t) => {
  let clock = Date.parse('2026-11-19T10:00:00Z')
  const s = await startServer({ now: () => clock })
  t.after(s.close)
  await s.login()
  assert.equal((await s.request('/api/data')).status, 200)
  clock += 15 * 24 * 60 * 60 * 1000
  assert.equal((await s.request('/api/data')).status, 401)

  clock = Date.parse('2026-11-19T10:00:00Z')
  await s.login()
  const out = await s.request('/api/logout', { method: 'POST', body: {} })
  assert.equal(out.status, 204)
  assert.match(out.setCookie, /^jt_session=; .*Max-Age=0/)
  assert.equal((await s.request('/api/data')).status, 401)
})

test('cross-site and non-JSON writes are refused', async (t) => {
  const s = await startServer()
  t.after(s.close)
  await s.login()
  const write = (headers, extra = {}) => s.request('/api/write', { method: 'POST', body: {}, headers, ...extra })
  assert.equal((await write({ Origin: 'https://evil.example' })).status, 403)
  assert.equal((await write({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await write({ 'Content-Type': 'text/plain' }, { body: undefined, raw: '{}' })).status, 415)
  assert.equal((await write({ Origin: s.base, 'Sec-Fetch-Site': 'same-origin' })).status, 200)
})

test('writes are validated, stored atomically, and versioned', async (t) => {
  const s = await startServer()
  t.after(s.close)
  await s.login()
  const job = {
    id: 'j1', company: 'Acme', role: 'SDE', status: 'directly-applied', referrer: 'Priya',
    referrerLinkedIn: 'linkedin.com/in/priya-sharma/?trk=x', notes: 'line 1\nline 2',
    history: [{ status: 'directly-applied', label: 'Directly applied', at: '2026-11-19T00:00:00.000Z' }],
    createdAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z', injected: 'dropped',
  }
  const r1 = await s.request('/api/write', { method: 'POST', body: { upsert: [job] } })
  assert.equal(r1.status, 200)
  assert.equal(r1.json.revision, 1)
  const [saved] = r1.json.jobs
  assert.equal(saved.referrerLinkedIn, 'https://www.linkedin.com/in/priya-sharma')
  assert.equal(saved.notes, 'line 1\nline 2')
  assert.equal(saved.injected, undefined)
  assert.deepEqual(saved.history, job.history)

  const statuses = [{ id: 'a', label: 'Applied', color: 'blue' }, { id: 'b', label: 'Rejected', color: 'red' }]
  const r2 = await s.request('/api/write', { method: 'POST', body: { statuses } })
  assert.deepEqual(r2.json.statuses, statuses)
  assert.equal(r2.json.revision, 2)

  const r3 = await s.request('/api/write', { method: 'POST', body: { remove: ['j1'] } })
  assert.equal(r3.json.jobs.length, 0)

  for (const body of [{ upsert: [{}] }, { upsert: 'x' }, { statuses: [] }, { statuses: [statuses[0], statuses[0]] }, { remove: [42] }, []]) {
    assert.equal((await s.request('/api/write', { method: 'POST', body })).status, 400, JSON.stringify(body))
  }
  assert.equal((await s.request('/api/write', { method: 'POST', raw: '{not json', headers: { 'Content-Type': 'application/json' } })).status, 400)
  assert.equal((await s.request('/api/data')).json.revision, 3, 'rejected writes change nothing')

  const longId = await s.request('/api/write', { method: 'POST', body: { upsert: [{ ...job, id: 'x'.repeat(500) }] } })
  assert.ok(longId.json.jobs.every((j) => j.id.length <= 200), 'over-long ids are replaced, so the job can still be deleted')
})

test('failed sign-ins are limited per address, even when sent in parallel', async (t) => {
  const s = await startServer({ loginLimit: { windowMs: 60_000, perIp: 3 } })
  t.after(s.close)
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => s.login(EMAIL, `wrong password ${i}`)))
  const statuses = results.map((r) => r.status).sort()
  assert.equal(statuses.filter((st) => st === 401).length, 3, statuses.join(','))
  assert.equal(statuses.filter((st) => st === 429).length, 7, statuses.join(','))
  const blocked = await s.login() // even the right password waits until the window passes
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
})

test('the limit is per address: other addresses are not locked out', async () => {
  const repo = memoryDb()
  const t0 = 1_000_000
  for (let i = 0; i < 3; i++) assert.equal((await repo.beginLoginAttempt('attacker', t0 + i, 60_000, 3)).allowed, true)
  assert.equal((await repo.beginLoginAttempt('attacker', t0 + 5, 60_000, 3)).allowed, false)
  assert.equal((await repo.beginLoginAttempt('owner', t0 + 6, 60_000, 3)).allowed, true)
  assert.equal((await repo.beginLoginAttempt('attacker', t0 + 60_001, 60_000, 3)).allowed, true, 'window passed')
  await repo.clearLoginAttempts('owner')
  repo.close()
})

test('a sign-in checked against an old password cannot start a session after a password change', async () => {
  const repo = memoryDb()
  const oldHash = await hashPassword(PASSWORD, pepper)
  await repo.setAccount(EMAIL, oldHash)
  await repo.setAccount(EMAIL, await hashPassword('a brand new password!', pepper))
  assert.equal(await repo.createSession('token-hash', 1, 2, oldHash), false)
  repo.close()
})

test('weaker stored hashes are upgraded at the next sign-in', async (t) => {
  const repo = memoryDb()
  await repo.setAccount(EMAIL, await hash(PASSWORD, { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1, secret: pepper }))
  const s = await startServer({ repo })
  t.after(s.close)
  assert.equal((await s.login()).status, 200)
  assert.match((await repo.getAccount()).passwordHash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/)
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
  assert.ok(row.includes(`'- note`) && row.includes(`'@x`), row)
})

test('set-password command: creates the pepper in .env and the account in the SQLite file', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-tracker-test-'))
  try {
    const envFile = path.join(dir, '.env')
    const env = { ...process.env, DATA_DIR: dir, JOB_TRACKER_ENV_FILE: envFile }
    for (const key of ['JOB_TRACKER_PEPPER', 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'MSYSTEM']) delete env[key]
    const run = (input, args = []) =>
      spawnSync(process.execPath, ['server/set-password.js', ...args], { cwd: ROOT, env, input, encoding: 'utf8' })

    const tooShort = run(`${EMAIL}\nshort\nshort\n`)
    assert.notEqual(tooShort.status, 0)
    assert.match(tooShort.stderr, /at least 12/)
    assert.equal(existsSync(envFile), false, 'no pepper written for a rejected password')

    const mismatch = run(`${EMAIL}\n${PASSWORD}\nsomething else entirely\n`)
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /did not match/)

    const ok = run(`${EMAIL}\n${PASSWORD}\n${PASSWORD}\n`)
    assert.equal(ok.status, 0, ok.stderr)
    const pepperValue = readFileSync(envFile, 'utf8').match(/^JOB_TRACKER_PEPPER=(.+)$/m)?.[1]
    assert.ok(pepperValue)
    assert.equal(Buffer.from(pepperValue, 'base64').length, 32)

    const dbFile = path.join(dir, 'job-tracker.db')
    const repo = openDatabase({ url: `file:${dbFile}`, file: dbFile })
    const account = await repo.getAccount()
    repo.close()
    assert.equal(account.email, EMAIL)
    assert.equal(await verifyPassword(account.passwordHash, PASSWORD, Buffer.from(pepperValue, 'base64')), true)
    assert.equal(readFileSync(dbFile).includes(pepperValue), false, 'the pepper must never be stored in the database')
    assert.equal(existsSync(`${dbFile}-wal`), false, 'single-file database (complete when copied)')

    const again = run(`${EMAIL}\nanother good password 2026\n`)
    assert.equal(again.status, 0, again.stderr)
    assert.equal(readFileSync(envFile, 'utf8').match(/JOB_TRACKER_PEPPER=/g).length, 1, 'existing pepper is reused')

    // Pointing at a settings file without Turso details refuses instead of writing locally.
    writeFileSync(path.join(dir, 'vercel.env'), 'SOMETHING=else\n')
    const noRemote = run(`${EMAIL}\n${PASSWORD}\n`, [`--env=${path.join(dir, 'vercel.env')}`])
    assert.notEqual(noRemote.status, 0)
    assert.match(noRemote.stderr, /No Turso database address/)
  } finally {
    removeDir(dir)
  }
})
