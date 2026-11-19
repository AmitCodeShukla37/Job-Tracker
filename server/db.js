// SQLite storage through libSQL: a local file on your computer, or Turso (hosted SQLite) on Vercel.
// One database holds the account, sessions, sign-in attempts, statuses and jobs.
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { STATUSES_VERSION, upgradeStatuses } from '../src/lib/constants.js'

/**
 * Local files (and :memory:) need libSQL's native SQLite build; Turso is reached over HTTPS with
 * the pure-JavaScript web client. On Vercel that matters: the native build is loaded through a
 * computed require() that Vercel's bundler can't follow, so it must never be loaded there.
 */
async function createLibsqlClient({ url, authToken }) {
  const local = url === ':memory:' || url.startsWith('file:')
  const { createClient } = local ? await import('@libsql/client') : await import('@libsql/client/web')
  return createClient({ url, authToken })
}

// Migrations run in order and are recorded in meta.schemaVersion. Every statement is idempotent,
// so two server instances starting at once (serverless) cannot trip over each other.
// Never edit a shipped entry; append a new one.
const MIGRATIONS = [
  [
    `CREATE TABLE IF NOT EXISTS account (
       id            INTEGER PRIMARY KEY CHECK (id = 1),
       email         TEXT NOT NULL,
       password_hash TEXT NOT NULL,
       updated_at    TEXT NOT NULL
     ) STRICT`,
    `CREATE TABLE IF NOT EXISTS sessions (
       token_hash TEXT PRIMARY KEY,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     ) STRICT`,
    `CREATE TABLE IF NOT EXISTS statuses (
       id       TEXT PRIMARY KEY,
       label    TEXT NOT NULL,
       color    TEXT NOT NULL,
       position INTEGER NOT NULL
     ) STRICT`,
    `CREATE TABLE IF NOT EXISTS jobs (
       id                TEXT PRIMARY KEY,
       company           TEXT NOT NULL DEFAULT '',
       role              TEXT NOT NULL DEFAULT '',
       job_id            TEXT NOT NULL DEFAULT '',
       job_link          TEXT NOT NULL DEFAULT '',
       location          TEXT NOT NULL DEFAULT '',
       source            TEXT NOT NULL DEFAULT '',
       referrer          TEXT NOT NULL DEFAULT '',
       referrer_linkedin TEXT NOT NULL DEFAULT '',
       notes             TEXT NOT NULL DEFAULT '',
       applied_on        TEXT NOT NULL DEFAULT '',
       status            TEXT NOT NULL DEFAULT '',
       history           TEXT NOT NULL DEFAULT '[]',
       created_at        TEXT NOT NULL,
       updated_at        TEXT NOT NULL
     ) STRICT`,
  ],
  [
    // Failed sign-in attempts, kept in the database so the limit holds across serverless instances.
    `CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT NOT NULL, at INTEGER NOT NULL) STRICT`,
    `CREATE INDEX IF NOT EXISTS login_attempts_ip_at ON login_attempts (ip, at)`,
  ],
]

// Job object field -> column.
const COLUMNS = {
  id: 'id', company: 'company', role: 'role', jobId: 'job_id', jobLink: 'job_link', location: 'location',
  source: 'source', referrer: 'referrer', referrerLinkedIn: 'referrer_linkedin', notes: 'notes',
  appliedOn: 'applied_on', status: 'status', createdAt: 'created_at', updatedAt: 'updated_at',
}
const JOB_COLUMNS = [...Object.values(COLUMNS), 'history']
const UPSERT_JOB = `INSERT INTO jobs (${JOB_COLUMNS.join(', ')}) VALUES (${JOB_COLUMNS.map((c) => `:${c}`).join(', ')})
  ON CONFLICT (id) DO UPDATE SET ${JOB_COLUMNS.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ')}`
const SET_META = 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'
const BUMP_REVISION = `INSERT INTO meta (key, value) VALUES ('revision', '1')
  ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`

function rowToJob(row) {
  const job = {}
  for (const [field, column] of Object.entries(COLUMNS)) job[field] = String(row[column] ?? '')
  try {
    job.history = JSON.parse(row.history)
  } catch {
    job.history = []
  }
  if (!Array.isArray(job.history)) job.history = []
  return job
}

function jobToRow(job) {
  const row = {}
  for (const [field, column] of Object.entries(COLUMNS)) row[column] = String(job[field] ?? '')
  row.history = JSON.stringify(Array.isArray(job.history) ? job.history : [])
  return row
}

async function setUp(client, { remote }) {
  if (!remote) {
    // A single file with no -wal side file, so copying job-tracker.db is a complete backup.
    await client.execute('PRAGMA journal_mode = DELETE')
    await client.execute('PRAGMA busy_timeout = 5000')
  }
  await client.execute('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
  const row = (await client.execute("SELECT value FROM meta WHERE key = 'schemaVersion'")).rows[0]
  const current = Number(row?.value ?? 0)
  for (let v = current; v < MIGRATIONS.length; v++) {
    await client.batch([...MIGRATIONS[v], { sql: SET_META, args: ['schemaVersion', String(v + 1)] }], 'write')
  }
}

/** Open the database ({ url, authToken, remote } from config.databaseConfig(), or { url: ':memory:' }). */
export function openDatabase({ url, authToken, remote = false, file }) {
  if (file) mkdirSync(path.dirname(file), { recursive: true })
  let client = null
  const ready = createLibsqlClient({ url, authToken }).then((c) => {
    client = c
    return setUp(c, { remote })
  })
  ready.catch(() => {}) // reported by the first call that awaits it
  const run = (fn) => ready.then(fn)

  return {
    ready,

    /** Everything the dashboard shows: { revision, statuses, jobs }. */
    readState: () =>
      run(async () => {
        const [statuses, meta, jobs] = await client.batch(
          [
            'SELECT id, label, color FROM statuses ORDER BY position',
            "SELECT key, value FROM meta WHERE key IN ('revision', 'statusesVersion')",
            'SELECT * FROM jobs',
          ],
          'read',
        )
        const metaValue = (key, fallback) => meta.rows.find((r) => r.key === key)?.value ?? fallback
        const saved = statuses.rows.map((r) => ({ id: String(r.id), label: String(r.label), color: String(r.color) }))
        return {
          revision: Number(metaValue('revision', '0')),
          statuses: upgradeStatuses(saved, Number(metaValue('statusesVersion', '1'))),
          jobs: jobs.rows.map(rowToJob),
        }
      }),

    /** Apply { upsert, remove, statuses } atomically (inputs must already be validated). */
    applyChanges: ({ upsert = [], remove = [], statuses }) =>
      run(async () => {
        const statements = [
          ...remove.map((id) => ({ sql: 'DELETE FROM jobs WHERE id = ?', args: [id] })),
          ...upsert.map((job) => ({ sql: UPSERT_JOB, args: jobToRow(job) })),
        ]
        if (statuses) {
          statements.push('DELETE FROM statuses')
          statuses.forEach((s, i) => statements.push({ sql: 'INSERT INTO statuses (id, label, color, position) VALUES (?, ?, ?, ?)', args: [s.id, s.label, s.color, i] }))
          statements.push({ sql: SET_META, args: ['statusesVersion', String(STATUSES_VERSION)] })
        }
        statements.push(BUMP_REVISION)
        await client.batch(statements, 'write')
      }),

    getAccount: () =>
      run(async () => {
        const row = (await client.execute('SELECT email, password_hash FROM account WHERE id = 1')).rows[0]
        return row ? { email: String(row.email), passwordHash: String(row.password_hash) } : null
      }),

    /** Create or replace the single account; signs out every session. */
    setAccount: (email, passwordHash) =>
      run(() =>
        client.batch(
          [
            {
              sql: `INSERT INTO account (id, email, password_hash, updated_at) VALUES (1, ?, ?, ?)
                    ON CONFLICT (id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
              args: [email, passwordHash, new Date().toISOString()],
            },
            'DELETE FROM sessions',
            'DELETE FROM login_attempts',
          ],
          'write',
        ),
      ),

    /** First-time setup: create the account only if none exists yet. Resolves to true if created. */
    createAccountIfMissing: (email, passwordHash) =>
      run(async () => {
        const result = await client.execute({
          sql: 'INSERT INTO account (id, email, password_hash, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
          args: [email, passwordHash, new Date().toISOString()],
        })
        return result.rowsAffected === 1
      }),

    /** Replace the hash only if it is still `expected` (a password change in between wins). */
    upgradePasswordHash: (expected, passwordHash) =>
      run(() =>
        client.execute({
          sql: 'UPDATE account SET password_hash = ?, updated_at = ? WHERE id = 1 AND password_hash = ?',
          args: [passwordHash, new Date().toISOString(), expected],
        }),
      ),

    /**
     * Start a session, but only if the password hash that was checked is still the current one,
     * so a sign-in that was in progress during a password change cannot succeed. Returns true/false.
     */
    createSession: (tokenHash, now, expiresAt, checkedHash) =>
      run(async () => {
        const [, inserted] = await client.batch(
          [
            { sql: 'DELETE FROM sessions WHERE expires_at <= ?', args: [now] },
            {
              sql: `INSERT INTO sessions (token_hash, created_at, expires_at)
                    SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM account WHERE id = 1 AND password_hash = ?)`,
              args: [tokenHash, now, expiresAt, checkedHash],
            },
          ],
          'write',
        )
        return inserted.rowsAffected === 1
      }),

    sessionValid: (tokenHash, now) =>
      run(async () => {
        const row = (await client.execute({ sql: 'SELECT expires_at FROM sessions WHERE token_hash = ?', args: [tokenHash] })).rows[0]
        return Number(row?.expires_at ?? 0) > now
      }),

    deleteSession: (tokenHash) => run(() => client.execute({ sql: 'DELETE FROM sessions WHERE token_hash = ?', args: [tokenHash] })),

    /**
     * Record a sign-in attempt for `ip` unless it already has `limit` failures within the window.
     * The check and the insert are one atomic write, so parallel requests cannot exceed the limit.
     * Returns { allowed: true } or { allowed: false, retryAfterMs }.
     */
    beginLoginAttempt: (ip, now, windowMs, limit) =>
      run(async () => {
        const since = now - windowMs
        const [, inserted, oldest] = await client.batch(
          [
            { sql: 'DELETE FROM login_attempts WHERE at <= ?', args: [since] },
            {
              sql: 'INSERT INTO login_attempts (ip, at) SELECT ?, ? WHERE (SELECT count(*) FROM login_attempts WHERE ip = ?) < ?',
              args: [ip, now, ip, limit],
            },
            { sql: 'SELECT min(at) AS first FROM login_attempts WHERE ip = ?', args: [ip] },
          ],
          'write',
        )
        if (inserted.rowsAffected === 1) return { allowed: true }
        return { allowed: false, retryAfterMs: Math.max(1000, Number(oldest.rows[0].first) + windowMs - now) }
      }),

    /** A successful sign-in clears the address's recorded attempts. */
    clearLoginAttempts: (ip) => run(() => client.execute({ sql: 'DELETE FROM login_attempts WHERE ip = ?', args: [ip] })),

    close: () => {
      if (client) client.close()
      else ready.then(() => client?.close(), () => {})
    },
  }
}
