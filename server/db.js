// SQLite storage through libSQL: a local file on your computer, or Turso (hosted SQLite) on Vercel.
// One database holds the users, sessions, sign-in attempts, follows, blocks, messages, statuses and jobs.
// Every query that touches someone's data is scoped by their user id.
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

const JOB_DATA_COLUMNS = `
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
  updated_at        TEXT NOT NULL`
const JOB_COPY_COLUMNS =
  'id, company, role, job_id, job_link, location, source, referrer, referrer_linkedin, notes, applied_on, status, history, created_at, updated_at'

// Migrations run in order and are recorded in meta.schemaVersion; each one is a single atomic batch.
// Never edit a shipped entry; append a new one.
export const MIGRATIONS = [
  // 1: single-user schema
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
    `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, ${JOB_DATA_COLUMNS}) STRICT`,
  ],
  // 2: failed sign-in attempts, kept in the database so the limit holds across serverless instances
  [
    `CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT NOT NULL, at INTEGER NOT NULL) STRICT`,
    `CREATE INDEX IF NOT EXISTS login_attempts_ip_at ON login_attempts (ip, at)`,
  ],
  // 3: many users. The single account becomes user 1 (the admin) and keeps its jobs and statuses.
  [
    // Lock: a second instance running this at the same moment fails here, before changing anything.
    "INSERT INTO meta (key, value) VALUES ('migration:3', datetime('now'))",
    `CREATE TABLE users (
       id                   INTEGER PRIMARY KEY AUTOINCREMENT,
       email                TEXT NOT NULL UNIQUE,
       password_hash        TEXT NOT NULL,
       role                 TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
       must_change_password INTEGER NOT NULL DEFAULT 0,
       revision             INTEGER NOT NULL DEFAULT 0,
       statuses_version     INTEGER NOT NULL DEFAULT 1,
       created_at           TEXT NOT NULL,
       last_login_at        TEXT
     ) STRICT`,
    `INSERT INTO users (id, email, password_hash, role, revision, statuses_version, created_at)
       SELECT 1, lower(trim(email)), password_hash, 'admin',
              COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'revision'), 0),
              COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'statusesVersion'), 1),
              updated_at
       FROM account WHERE id = 1`,
    `CREATE TABLE jobs_v3 (user_id INTEGER NOT NULL, id TEXT NOT NULL, ${JOB_DATA_COLUMNS}, PRIMARY KEY (user_id, id)) STRICT`,
    `INSERT INTO jobs_v3 (user_id, ${JOB_COPY_COLUMNS})
       SELECT 1, ${JOB_COPY_COLUMNS} FROM jobs WHERE EXISTS (SELECT 1 FROM users WHERE id = 1)`,
    'DROP TABLE jobs',
    'ALTER TABLE jobs_v3 RENAME TO jobs',
    `CREATE TABLE statuses_v3 (
       user_id  INTEGER NOT NULL,
       id       TEXT NOT NULL,
       label    TEXT NOT NULL,
       color    TEXT NOT NULL,
       position INTEGER NOT NULL,
       PRIMARY KEY (user_id, id)
     ) STRICT`,
    `INSERT INTO statuses_v3 (user_id, id, label, color, position)
       SELECT 1, id, label, color, position FROM statuses WHERE EXISTS (SELECT 1 FROM users WHERE id = 1)`,
    'DROP TABLE statuses',
    'ALTER TABLE statuses_v3 RENAME TO statuses',
    'DROP TABLE sessions',
    `CREATE TABLE sessions (
       token_hash TEXT PRIMARY KEY,
       user_id    INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     ) STRICT`,
    'CREATE INDEX sessions_user ON sessions (user_id)',
    // viewer_id asks to see the applications of the account with owner_email (which may not exist yet).
    `CREATE TABLE connections (
       viewer_id    INTEGER NOT NULL,
       owner_email  TEXT NOT NULL,
       status       TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
       created_at   TEXT NOT NULL,
       responded_at TEXT,
       PRIMARY KEY (viewer_id, owner_email)
     ) STRICT`,
    'CREATE INDEX connections_owner ON connections (owner_email, status)',
    'DROP TABLE account',
    "DELETE FROM meta WHERE key IN ('revision', 'statusesVersion')",
  ],
  // 4: usernames (unique; everyone chooses their own), and follows ("connections") keyed by the
  // owner's user id instead of their email, so changing a username never affects them.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:4', datetime('now'))",
    'ALTER TABLE users ADD COLUMN username TEXT',
    'CREATE UNIQUE INDEX users_username ON users (username)',
    `CREATE TABLE connections_v4 (
       viewer_id    INTEGER NOT NULL,
       owner_id     INTEGER NOT NULL,
       status       TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
       created_at   TEXT NOT NULL,
       responded_at TEXT,
       PRIMARY KEY (viewer_id, owner_id)
     ) STRICT`,
    `INSERT INTO connections_v4 (viewer_id, owner_id, status, created_at, responded_at)
       SELECT c.viewer_id, u.id, c.status, c.created_at, c.responded_at
       FROM connections c JOIN users u ON u.email = c.owner_email WHERE u.id <> c.viewer_id`,
    'DROP TABLE connections',
    'ALTER TABLE connections_v4 RENAME TO connections',
    'CREATE INDEX connections_owner ON connections (owner_id, status)',
  ],
  // 5: display names; at most 5 username changes in any 365 days (choosing a first username doesn't
  // count; the trigger is the hard rule, the app only explains it); blocking.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:5', datetime('now'))",
    'ALTER TABLE users ADD COLUMN name TEXT',
    `CREATE TABLE username_changes (
       user_id      INTEGER NOT NULL,
       old_username TEXT NOT NULL,
       new_username TEXT NOT NULL,
       changed_at   TEXT NOT NULL
     ) STRICT`,
    'CREATE INDEX username_changes_user ON username_changes (user_id, changed_at)',
    `CREATE TRIGGER users_username_change BEFORE UPDATE OF username ON users
     WHEN OLD.username IS NOT NULL AND NEW.username IS NOT OLD.username
     BEGIN
       SELECT RAISE(ABORT, 'username change limit reached')
       WHERE (SELECT count(*) FROM username_changes
              WHERE user_id = OLD.id AND changed_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-365 days')) >= 5;
       INSERT INTO username_changes (user_id, old_username, new_username, changed_at)
       VALUES (OLD.id, OLD.username, NEW.username, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
     END`,
    `CREATE TABLE blocks (
       blocker_id INTEGER NOT NULL,
       blocked_id INTEGER NOT NULL,
       created_at TEXT NOT NULL,
       PRIMARY KEY (blocker_id, blocked_id)
     ) STRICT`,
    'CREATE INDEX blocks_blocked ON blocks (blocked_id)',
  ],
  // 6: messages between two people while one of them follows the other.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:6', datetime('now'))",
    `CREATE TABLE messages (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       sender_id    INTEGER NOT NULL,
       recipient_id INTEGER NOT NULL,
       body         TEXT NOT NULL,
       created_at   TEXT NOT NULL,
       read_at      TEXT
     ) STRICT`,
    'CREATE INDEX messages_pair ON messages (sender_id, recipient_id, id)',
    'CREATE INDEX messages_unread ON messages (recipient_id, read_at)',
  ],
]

// Two people may message each other while one follows the other (accepted) and neither has blocked
// the other. Arguments: canMessageArgs(a, b).
const CAN_MESSAGE = `EXISTS (SELECT 1 FROM connections WHERE status = 'accepted' AND ((viewer_id = ? AND owner_id = ?) OR (viewer_id = ? AND owner_id = ?)))
  AND NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?))`
const canMessageArgs = (a, b) => [a, b, b, a, a, b, b, a]
const PREVIEW_MAX = 140 // characters of the last message shown in the conversation list

const BUMP_USERNAMES = `INSERT INTO meta (key, value) VALUES ('usernamesVersion', '1')
  ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`

// The trigger's error is a constraint error too, so tell the two apart by its message.
const isUsernameLimit = (err) => /username change limit reached/i.test(String(err?.message))
const isUniqueViolation = (err) => !isUsernameLimit(err) && /UNIQUE|SQLITE_CONSTRAINT/i.test(`${err?.code} ${err?.message}`)

// Job object field -> column.
const COLUMNS = {
  id: 'id', company: 'company', role: 'role', jobId: 'job_id', jobLink: 'job_link', location: 'location',
  source: 'source', referrer: 'referrer', referrerLinkedIn: 'referrer_linkedin', notes: 'notes',
  appliedOn: 'applied_on', status: 'status', createdAt: 'created_at', updatedAt: 'updated_at',
}
const JOB_COLUMNS = ['user_id', ...Object.values(COLUMNS), 'history']
const UPSERT_JOB = `INSERT INTO jobs (${JOB_COLUMNS.join(', ')}) VALUES (${JOB_COLUMNS.map((c) => `:${c}`).join(', ')})
  ON CONFLICT (user_id, id) DO UPDATE SET ${JOB_COLUMNS.filter((c) => c !== 'id' && c !== 'user_id').map((c) => `${c} = excluded.${c}`).join(', ')}`
const SET_META = 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'

// What a follower may see of someone's job: no notes, no history.
const SHARED_FIELDS = ['id', 'company', 'role', 'jobId', 'jobLink', 'location', 'source', 'status', 'appliedOn', 'referrer', 'referrerLinkedIn', 'createdAt', 'updatedAt']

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

function jobToRow(userId, job) {
  const row = { user_id: userId }
  for (const [field, column] of Object.entries(COLUMNS)) row[column] = String(job[field] ?? '')
  row.history = JSON.stringify(Array.isArray(job.history) ? job.history : [])
  return row
}

function rowToUser(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    email: String(row.email),
    name: row.name == null ? '' : String(row.name),
    username: row.username == null ? '' : String(row.username),
    passwordHash: String(row.password_hash),
    role: String(row.role),
    mustChangePassword: Number(row.must_change_password) === 1,
    createdAt: String(row.created_at),
    lastLoginAt: row.last_login_at == null ? null : String(row.last_login_at),
  }
}

const USER_COLUMNS = 'id, email, name, username, password_hash, role, must_change_password, created_at, last_login_at'

async function schemaVersion(client) {
  const row = (await client.execute("SELECT value FROM meta WHERE key = 'schemaVersion'")).rows[0]
  return Number(row?.value ?? 0)
}

/**
 * The batch that takes the database from version `current` to current + 1. Its first statement
 * fails, and the whole batch rolls back, if another instance changed the version since `current`
 * was read, so a slow instance can never re-run an old migration over a newer schema.
 */
export function migrationBatch(current) {
  return [
    {
      sql: "INSERT INTO meta (key, value) SELECT 'schemaVersion', 'stale' WHERE (SELECT value FROM meta WHERE key = 'schemaVersion') IS NOT ?",
      args: [current ? String(current) : null],
    },
    ...MIGRATIONS[current],
    { sql: SET_META, args: ['schemaVersion', String(current + 1)] },
  ]
}

async function setUp(client, { remote }) {
  if (!remote) {
    // A single file with no -wal side file, so copying job-tracker.db is a complete backup.
    await client.execute('PRAGMA journal_mode = DELETE')
    await client.execute('PRAGMA busy_timeout = 5000')
  }
  await client.execute('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
  for (;;) {
    const current = await schemaVersion(client)
    if (current >= MIGRATIONS.length) return
    try {
      await client.batch(migrationBatch(current), 'write')
    } catch (err) {
      // Another instance may have run the same migration at the same moment; if so, carry on.
      if ((await schemaVersion(client)) > current) continue
      throw err
    }
  }
}

/** Open the database ({ url, authToken, remote, file } from config.databaseConfig(), or { url: ':memory:' }). */
export function openDatabase({ url, authToken, remote = false, file }) {
  if (file) mkdirSync(path.dirname(file), { recursive: true })
  let client = null
  let starting = null
  /** Connect and migrate once; a failed start (e.g. a network blip) is retried by the next call. */
  function init() {
    if (!starting) {
      starting = (async () => {
        client ??= await createLibsqlClient({ url, authToken })
        await setUp(client, { remote })
      })()
      starting.catch(() => {
        starting = null
      })
    }
    return starting
  }
  const run = (fn) => init().then(fn)
  const one = async (sql, args = []) => (await client.execute({ sql, args })).rows[0]

  return {
    init,

    // ----- users -----
    countAdmins: () => run(async () => Number((await one("SELECT count(*) AS n FROM users WHERE role = 'admin'")).n)),
    getAdmin: () => run(async () => rowToUser(await one(`SELECT ${USER_COLUMNS} FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`))),
    getUserByEmail: (email) => run(async () => rowToUser(await one(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, [email]))),
    getUserById: (id) => run(async () => rowToUser(await one(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, [id]))),

    getUserByUsername: (username) =>
      run(async () => rowToUser(await one(`SELECT ${USER_COLUMNS} FROM users WHERE username = ?`, [username]))),

    /** Create a user; null if the email or the username is taken. No username yet: they choose one at sign-in. */
    createUser: ({ email, name = null, username = null, passwordHash, role = 'user', mustChangePassword = false }) =>
      run(async () => {
        const [inserted] = await client.batch(
          [
            {
              sql: `INSERT INTO users (email, name, username, password_hash, role, must_change_password, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT DO NOTHING RETURNING ${USER_COLUMNS}`,
              args: [email, name || null, username || null, passwordHash, role, mustChangePassword ? 1 : 0, new Date().toISOString()],
            },
            BUMP_USERNAMES,
          ],
          'write',
        )
        return rowToUser(inserted.rows[0])
      }),

    /** First admin (browser setup link): only while no admin exists. null if not created. */
    createFirstAdmin: ({ email, name, username, passwordHash }) =>
      run(async () => {
        const [inserted] = await client.batch(
          [
            {
              sql: `INSERT INTO users (email, name, username, password_hash, role, created_at)
                    SELECT ?, ?, ?, ?, 'admin', ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')
                    ON CONFLICT DO NOTHING RETURNING ${USER_COLUMNS}`,
              args: [email, name || null, username || null, passwordHash, new Date().toISOString()],
            },
            BUMP_USERNAMES,
          ],
          'write',
        )
        return rowToUser(inserted.rows[0])
      }),

    /**
     * Command-line admin set-up/reset: make this email the admin with this password. Name and
     * username are left alone (a new admin chooses them at first sign-in). Signs that account out everywhere.
     */
    setAdminAccount: (email, passwordHash) =>
      run(async () => {
        const now = new Date().toISOString()
        await client.batch(
          [
            {
              sql: `INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)
                    ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash, role = 'admin', must_change_password = 0`,
              args: [email, passwordHash, now],
            },
            { sql: 'DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)', args: [email] },
          ],
          'write',
        )
      }),

    /**
     * Move the admin login (account `id`) to a new email and password, signing it out everywhere.
     * 'ok'; 'taken' when another account has that email (nothing changes); 'missing' if `id` is no admin.
     */
    changeAdminLogin: (id, email, passwordHash) =>
      run(async () => {
        try {
          const [updated] = await client.batch(
            [
              { sql: "UPDATE users SET email = ?, password_hash = ?, must_change_password = 0 WHERE id = ? AND role = 'admin'", args: [email, passwordHash, id] },
              { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [id] },
            ],
            'write',
          )
          return updated.rowsAffected === 1 ? 'ok' : 'missing'
        } catch (err) {
          if (isUniqueViolation(err)) return 'taken'
          throw err
        }
      }),

    // ----- usernames (for the Bloom filter in bloom.js) -----
    /** The username version and every username, read in one transaction so they match. */
    usernameSnapshot: () =>
      run(async () => {
        const [version, names] = await client.batch(
          ["SELECT value FROM meta WHERE key = 'usernamesVersion'", 'SELECT username FROM users WHERE username IS NOT NULL'],
          'read',
        )
        return { version: Number(version.rows[0]?.value ?? 0), names: names.rows.map((r) => String(r.username)) }
      }),
    usernameExists: (username) => run(async () => Boolean(await one('SELECT 1 AS ok FROM users WHERE username = ?', [username]))),
    allUsernames: () => run(async () => (await client.execute('SELECT username FROM users WHERE username IS NOT NULL')).rows.map((r) => String(r.username))),
    usernamesVersion: () => run(async () => String((await one("SELECT value FROM meta WHERE key = 'usernamesVersion'"))?.value ?? '0')),

    /**
     * Choose or change a username: 'ok', 'taken' (someone else has it) or 'limit' (already changed
     * 5 times in the past 365 days; the database trigger refuses it).
     */
    setUsername: (userId, username) =>
      run(async () => {
        try {
          await client.batch([{ sql: 'UPDATE users SET username = ? WHERE id = ?', args: [username, userId] }, BUMP_USERNAMES], 'write')
          return 'ok'
        } catch (err) {
          if (isUsernameLimit(err)) return 'limit'
          if (isUniqueViolation(err)) return 'taken'
          throw err
        }
      }),

    /** Username changes in the past 365 days, by the database's clock (the one the trigger uses). */
    usernameChangeWindow: (userId) =>
      run(async () => {
        const row = await one(
          `SELECT count(*) AS n, min(changed_at) AS oldest FROM username_changes
           WHERE user_id = ? AND changed_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-365 days')`,
          [userId],
        )
        return { count: Number(row.n), oldest: row.oldest == null ? null : String(row.oldest) }
      }),

    setName: (userId, name) => run(() => client.execute({ sql: 'UPDATE users SET name = ? WHERE id = ?', args: [name, userId] })),

    /** New password; signs the user out everywhere except the session `keepTokenHash` (if given). */
    setPassword: (userId, passwordHash, { mustChangePassword = false, keepTokenHash = null } = {}) =>
      run(() =>
        client.batch(
          [
            { sql: 'UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?', args: [passwordHash, mustChangePassword ? 1 : 0, userId] },
            { sql: 'DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?', args: [userId, keepTokenHash] },
          ],
          'write',
        ),
      ),

    /** Replace the hash only if it is still `expected` (a password change in between wins). */
    upgradePasswordHash: (userId, expected, passwordHash) =>
      run(() => client.execute({ sql: 'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', args: [passwordHash, userId, expected] })),

    touchLogin: (userId, at) => run(() => client.execute({ sql: 'UPDATE users SET last_login_at = ? WHERE id = ?', args: [at, userId] })),

    /** Delete a user and everything that belongs to them. */
    deleteUser: (userId) =>
      run(async () => {
        if (!(await one('SELECT 1 AS ok FROM users WHERE id = ?', [userId]))) return false
        await client.batch(
          [
            { sql: 'DELETE FROM jobs WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM statuses WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM connections WHERE viewer_id = ? OR owner_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM username_changes WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM messages WHERE sender_id = ? OR recipient_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM users WHERE id = ?', args: [userId] },
            BUMP_USERNAMES,
          ],
          'write',
        )
        return true
      }),

    /** Admin overview (no job contents). */
    listUsers: () =>
      run(async () => {
        const { rows } = await client.execute(`
          SELECT u.id, u.email, u.name, u.username, u.role, u.created_at, u.last_login_at, u.must_change_password,
                 (SELECT count(*) FROM jobs j WHERE j.user_id = u.id) AS jobs,
                 (SELECT count(*) FROM connections c WHERE c.status = 'accepted' AND c.owner_id = u.id) AS followers,
                 (SELECT count(*) FROM connections c WHERE c.status = 'accepted' AND c.viewer_id = u.id) AS following
          FROM users u ORDER BY u.id`)
        return rows.map((r) => ({
          id: Number(r.id),
          email: String(r.email),
          name: r.name == null ? '' : String(r.name),
          username: r.username == null ? '' : String(r.username),
          role: String(r.role),
          createdAt: String(r.created_at),
          lastLoginAt: r.last_login_at == null ? null : String(r.last_login_at),
          mustChangePassword: Number(r.must_change_password) === 1,
          jobs: Number(r.jobs),
          followers: Number(r.followers),
          following: Number(r.following),
        }))
      }),

    // ----- sessions -----
    /**
     * Start a session, but only if the user's password hash is still the one that was checked,
     * so a sign-in that was in progress during a password change cannot succeed.
     */
    createSession: (tokenHash, userId, now, expiresAt, checkedHash) =>
      run(async () => {
        const [, inserted] = await client.batch(
          [
            { sql: 'DELETE FROM sessions WHERE expires_at <= ?', args: [now] },
            {
              sql: `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
                    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`,
              args: [tokenHash, userId, now, expiresAt, userId, checkedHash],
            },
          ],
          'write',
        )
        return inserted.rowsAffected === 1
      }),

    /** The signed-in user for a session token hash, or null. */
    sessionUser: (tokenHash, now) =>
      run(async () =>
        rowToUser(
          await one(
            `SELECT u.id, u.email, u.name, u.username, u.password_hash, u.role, u.must_change_password, u.created_at, u.last_login_at
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`,
            [tokenHash, now],
          ),
        ),
      ),

    deleteSession: (tokenHash) => run(() => client.execute({ sql: 'DELETE FROM sessions WHERE token_hash = ?', args: [tokenHash] })),

    // ----- a user's own data -----
    /** Everything the dashboard shows: { revision, statuses, jobs }. */
    readState: (userId) =>
      run(async () => {
        const [user, statuses, jobs] = await client.batch(
          [
            { sql: 'SELECT revision, statuses_version FROM users WHERE id = ?', args: [userId] },
            { sql: 'SELECT id, label, color FROM statuses WHERE user_id = ? ORDER BY position', args: [userId] },
            { sql: 'SELECT * FROM jobs WHERE user_id = ?', args: [userId] },
          ],
          'read',
        )
        const saved = statuses.rows.map((r) => ({ id: String(r.id), label: String(r.label), color: String(r.color) }))
        return {
          revision: Number(user.rows[0]?.revision ?? 0),
          statuses: upgradeStatuses(saved, Number(user.rows[0]?.statuses_version ?? 1)),
          jobs: jobs.rows.map(rowToJob),
        }
      }),

    /** Apply { upsert, remove, statuses } to the user's own data atomically (inputs already validated). */
    applyChanges: (userId, { upsert = [], remove = [], statuses }) =>
      run(async () => {
        const statements = [
          ...remove.map((id) => ({ sql: 'DELETE FROM jobs WHERE user_id = ? AND id = ?', args: [userId, id] })),
          ...upsert.map((job) => ({ sql: UPSERT_JOB, args: jobToRow(userId, job) })),
        ]
        if (statuses) {
          statements.push({ sql: 'DELETE FROM statuses WHERE user_id = ?', args: [userId] })
          statuses.forEach((s, i) =>
            statements.push({ sql: 'INSERT INTO statuses (user_id, id, label, color, position) VALUES (?, ?, ?, ?, ?)', args: [userId, s.id, s.label, s.color, i] }),
          )
          statements.push({ sql: 'UPDATE users SET statuses_version = ? WHERE id = ?', args: [STATUSES_VERSION, userId] })
        }
        statements.push({ sql: 'UPDATE users SET revision = revision + 1 WHERE id = ?', args: [userId] })
        await client.batch(statements, 'write')
      }),

    // ----- follows ("connections": viewer follows owner, once owner accepts) and blocks -----
    // Everything is keyed by user id, so a username change never touches follows or blocks.
    /**
     * viewer asks to follow owner: 'requested' (new request), 'pending' (asked before), 'following'
     * (already accepted) or 'blocked' (one has blocked the other; nothing is created).
     */
    requestAccess: (viewerId, ownerId, now) =>
      run(async () => {
        const [inserted, current] = await client.batch(
          [
            {
              sql: `INSERT INTO connections (viewer_id, owner_id, status, created_at)
                    SELECT ?, ?, 'pending', ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
                      AND NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?))
                    ON CONFLICT (viewer_id, owner_id) DO NOTHING`,
              args: [viewerId, ownerId, now, ownerId, ownerId, viewerId, viewerId, ownerId],
            },
            { sql: 'SELECT status FROM connections WHERE viewer_id = ? AND owner_id = ?', args: [viewerId, ownerId] },
          ],
          'write',
        )
        if (inserted.rowsAffected === 1) return 'requested'
        const status = current.rows[0]?.status
        return status === 'accepted' ? 'following' : status === 'pending' ? 'pending' : 'blocked'
      }),

    /** { followers, following, requests, requested, blocked } for the user: other people by id, username and name. */
    listConnections: (userId) =>
      run(async () => {
        const person = (otherColumn, where) => ({
          sql: `SELECT u.id AS user_id, u.username, u.name, COALESCE(c.responded_at, c.created_at) AS since
                FROM connections c JOIN users u ON u.id = c.${otherColumn} WHERE ${where} ORDER BY since DESC, u.id`,
          args: [userId],
        })
        const [followers, following, requests, requested, blocked] = await client.batch(
          [
            person('viewer_id', "c.owner_id = ? AND c.status = 'accepted'"),
            person('owner_id', "c.viewer_id = ? AND c.status = 'accepted'"),
            person('viewer_id', "c.owner_id = ? AND c.status = 'pending'"),
            person('owner_id', "c.viewer_id = ? AND c.status = 'pending'"),
            {
              sql: `SELECT u.id AS user_id, u.username, u.name, b.created_at AS since
                    FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY since DESC, u.id`,
              args: [userId],
            },
          ],
          'read',
        )
        const people = (r) => ({ userId: Number(r.user_id), username: String(r.username ?? ''), name: String(r.name ?? ''), since: String(r.since) })
        return {
          followers: followers.rows.map(people),
          following: following.rows.map(people),
          requests: requests.rows.map(people),
          requested: requested.rows.map(people),
          blocked: blocked.rows.map(people),
        }
      }),

    /** The owner accepts or declines a pending request from viewerId. Returns true if there was one. */
    respondToRequest: (ownerId, viewerId, accept, now) =>
      run(async () => {
        const result = accept
          ? await client.execute({
              sql: "UPDATE connections SET status = 'accepted', responded_at = ? WHERE viewer_id = ? AND owner_id = ? AND status = 'pending'",
              args: [now, viewerId, ownerId],
            })
          : await client.execute({
              sql: "DELETE FROM connections WHERE viewer_id = ? AND owner_id = ? AND status = 'pending'",
              args: [viewerId, ownerId],
            })
        return result.rowsAffected === 1
      }),

    cancelRequest: (viewerId, ownerId) =>
      run(() =>
        client.execute({ sql: "DELETE FROM connections WHERE viewer_id = ? AND owner_id = ? AND status = 'pending'", args: [viewerId, ownerId] }),
      ),

    /** End "viewer follows owner", accepted or still pending. True if there was one. */
    deleteConnection: (viewerId, ownerId) =>
      run(async () => (await client.execute({ sql: 'DELETE FROM connections WHERE viewer_id = ? AND owner_id = ?', args: [viewerId, ownerId] })).rowsAffected === 1),

    /** blocker blocks blocked: any following between them (either way, accepted or pending) ends at once. */
    block: (blockerId, blockedId, now) =>
      run(() =>
        client.batch(
          [
            {
              sql: `INSERT INTO blocks (blocker_id, blocked_id, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
                    ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
              args: [blockerId, blockedId, now, blockedId],
            },
            {
              sql: 'DELETE FROM connections WHERE (viewer_id = ? AND owner_id = ?) OR (viewer_id = ? AND owner_id = ?)',
              args: [blockerId, blockedId, blockedId, blockerId],
            },
          ],
          'write',
        ),
      ),

    /** True if blocker had blocked blocked. */
    unblock: (blockerId, blockedId) =>
      run(async () => (await client.execute({ sql: 'DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?', args: [blockerId, blockedId] })).rowsAffected === 1),

    /** { followers, following }: accepted follows only. */
    followCounts: (userId) =>
      run(async () => {
        const row = await one(
          `SELECT (SELECT count(*) FROM connections WHERE owner_id = ? AND status = 'accepted') AS followers,
                  (SELECT count(*) FROM connections WHERE viewer_id = ? AND status = 'accepted') AS following`,
          [userId, userId],
        )
        return { followers: Number(row.followers), following: Number(row.following) }
      }),

    hasBlocked: (blockerId, blockedId) =>
      run(async () => Boolean(await one('SELECT 1 AS ok FROM blocks WHERE blocker_id = ? AND blocked_id = ?', [blockerId, blockedId]))),

    /** How meId stands with otherId: { following: 'yes'|'requested'|'no', followsYou, requestedYou, blocked, blockedYou }. */
    relationship: (meId, otherId) =>
      run(async () => {
        const [mine, theirs, blocks] = await client.batch(
          [
            { sql: 'SELECT status FROM connections WHERE viewer_id = ? AND owner_id = ?', args: [meId, otherId] },
            { sql: 'SELECT status FROM connections WHERE viewer_id = ? AND owner_id = ?', args: [otherId, meId] },
            {
              sql: 'SELECT blocker_id FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)',
              args: [meId, otherId, otherId, meId],
            },
          ],
          'read',
        )
        const status = (result) => result.rows[0]?.status
        const blockers = blocks.rows.map((r) => Number(r.blocker_id))
        return {
          following: status(mine) === 'accepted' ? 'yes' : status(mine) === 'pending' ? 'requested' : 'no',
          followsYou: status(theirs) === 'accepted',
          requestedYou: status(theirs) === 'pending',
          blocked: blockers.includes(meId),
          blockedYou: blockers.includes(otherId),
        }
      }),

    /**
     * Find people for meId: username starting with the text, or name containing it. Leaves out meId,
     * accounts that have not chosen a username yet, and anyone who has blocked meId.
     */
    searchPeople: (meId, text, max = 20) =>
      run(async () => {
        const escape = (value) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
        const handle = text.normalize('NFKC').trim().replace(/^@+/, '').toLowerCase()
        const name = text.normalize('NFKC').replace(/\s+/g, ' ').trim()
        const { rows } = await client.execute({
          sql: `SELECT u.id, u.username, u.name,
                       (SELECT c.status FROM connections c WHERE c.viewer_id = :me AND c.owner_id = u.id) AS mine,
                       EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = :me AND b.blocked_id = u.id) AS blocked
                FROM users u
                WHERE u.id <> :me AND u.username IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = u.id AND b.blocked_id = :me)
                  AND (u.username LIKE :prefix ESCAPE '\\' OR u.name LIKE :contains ESCAPE '\\')
                ORDER BY (u.username = :exact) DESC, (u.username LIKE :prefix ESCAPE '\\') DESC, u.username
                LIMIT :max`,
          args: { me: meId, exact: handle, prefix: `${escape(handle)}%`, contains: `%${escape(name)}%`, max },
        })
        return rows.map((r) => ({
          userId: Number(r.id),
          username: String(r.username),
          name: String(r.name ?? ''),
          following: r.mine === 'accepted' ? 'yes' : r.mine === 'pending' ? 'requested' : 'no',
          blocked: Number(r.blocked) === 1,
        }))
      }),

    // ----- messages -----
    /** May a and b message each other right now? */
    canMessage: (a, b) => run(async () => Number((await one(`SELECT ${CAN_MESSAGE} AS ok`, canMessageArgs(a, b))).ok) === 1),

    /** Store a message, but only if `from` may message `to` at this moment (one atomic statement). null if not. */
    sendMessage: (from, to, body, at) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `INSERT INTO messages (sender_id, recipient_id, body, created_at) SELECT ?, ?, ?, ? WHERE ${CAN_MESSAGE} RETURNING id`,
          args: [from, to, body, at, ...canMessageArgs(from, to)],
        })
        return rows[0] ? { id: Number(rows[0].id), fromMe: true, body, at } : null
      }),

    /**
     * The conversation between me and other: the newest `limit` messages (or older ones, before an id),
     * or every message after an id (for polling). Marks the ones they sent me as read.
     * { messages: [{ id, fromMe, body, at }] oldest first, hasMore, seenUpTo: the last of mine they've read }
     */
    readConversation: (me, other, { after = null, before = null, at, limit = 50 }) =>
      run(async () => {
        const pair = '((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))'
        const columns = 'SELECT id, sender_id, body, created_at FROM messages'
        let select
        if (after != null) select = { sql: `${columns} WHERE ${pair} AND id > ? ORDER BY id LIMIT 500`, args: [me, other, other, me, after] }
        else if (before != null) select = { sql: `${columns} WHERE ${pair} AND id < ? ORDER BY id DESC LIMIT ?`, args: [me, other, other, me, before, limit + 1] }
        else select = { sql: `${columns} WHERE ${pair} ORDER BY id DESC LIMIT ?`, args: [me, other, other, me, limit + 1] }
        const [, found, seen] = await client.batch(
          [
            { sql: 'UPDATE messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL', args: [at, me, other] },
            select,
            { sql: 'SELECT max(id) AS id FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NOT NULL', args: [me, other] },
          ],
          'write',
        )
        let messages = found.rows.map((r) => ({ id: Number(r.id), fromMe: Number(r.sender_id) === me, body: String(r.body), at: String(r.created_at) }))
        let hasMore = false
        if (after == null) {
          hasMore = messages.length > limit
          messages = messages.slice(0, limit).reverse()
        }
        return { messages, hasMore, seenUpTo: seen.rows[0]?.id == null ? null : Number(seen.rows[0].id) }
      }),

    /**
     * Everyone `me` can message, plus anyone they have messages with; never anyone blocked either way.
     * [{ userId, username, name, canMessage, unread, last: { body, at, fromMe } | null }], newest first.
     */
    listChats: (me) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `WITH partners AS (
                   SELECT owner_id AS other FROM connections WHERE viewer_id = :me AND status = 'accepted'
                   UNION SELECT viewer_id FROM connections WHERE owner_id = :me AND status = 'accepted'
                   UNION SELECT recipient_id FROM messages WHERE sender_id = :me
                   UNION SELECT sender_id FROM messages WHERE recipient_id = :me
                 )
                 SELECT u.id, u.username, u.name,
                        EXISTS (SELECT 1 FROM connections c WHERE c.status = 'accepted'
                                  AND ((c.viewer_id = :me AND c.owner_id = u.id) OR (c.viewer_id = u.id AND c.owner_id = :me))) AS connected,
                        (SELECT count(*) FROM messages m WHERE m.sender_id = u.id AND m.recipient_id = :me AND m.read_at IS NULL) AS unread,
                        lm.body AS last_body, lm.created_at AS last_at, lm.sender_id AS last_sender
                 FROM partners p
                 JOIN users u ON u.id = p.other
                 LEFT JOIN messages lm ON lm.id = (SELECT max(m.id) FROM messages m
                                                   WHERE (m.sender_id = :me AND m.recipient_id = u.id) OR (m.sender_id = u.id AND m.recipient_id = :me))
                 WHERE u.id <> :me AND u.username IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = :me AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = :me))`,
          args: { me },
        })
        const chats = rows.map((r) => ({
          userId: Number(r.id),
          username: String(r.username),
          name: String(r.name ?? ''),
          canMessage: Number(r.connected) === 1,
          unread: Number(r.unread),
          last: r.last_at == null ? null : { body: [...String(r.last_body)].slice(0, PREVIEW_MAX).join(''), at: String(r.last_at), fromMe: Number(r.last_sender) === me },
        }))
        // Newest conversation first; people you haven't messaged yet after them, by name.
        const label = (c) => (c.name || c.username).toLocaleLowerCase()
        return chats.sort((a, b) => (b.last?.at ?? '').localeCompare(a.last?.at ?? '') || label(a).localeCompare(label(b)))
      }),

    /** Messages waiting for `me` to read (from anyone not blocked either way). */
    unreadMessages: (me) =>
      run(async () =>
        Number(
          (
            await one(
              `SELECT count(*) AS n FROM messages m WHERE m.recipient_id = ? AND m.read_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = m.recipient_id AND b.blocked_id = m.sender_id)
                                                        OR (b.blocker_id = m.sender_id AND b.blocked_id = m.recipient_id))`,
              [me],
            )
          ).n,
        ),
      ),

    /** May viewerId see ownerId's applications right now? */
    canView: (viewerId, ownerId) =>
      run(async () =>
        Boolean(await one("SELECT 1 AS ok FROM connections WHERE viewer_id = ? AND owner_id = ? AND status = 'accepted'", [viewerId, ownerId])),
      ),

    /** What a follower may see of ownerId's applications: statuses and jobs without notes or history. */
    readShared: (ownerId) =>
      run(async () => {
        const [user, statuses, jobs] = await client.batch(
          [
            { sql: 'SELECT statuses_version FROM users WHERE id = ?', args: [ownerId] },
            { sql: 'SELECT id, label, color FROM statuses WHERE user_id = ? ORDER BY position', args: [ownerId] },
            { sql: 'SELECT * FROM jobs WHERE user_id = ?', args: [ownerId] },
          ],
          'read',
        )
        const saved = statuses.rows.map((r) => ({ id: String(r.id), label: String(r.label), color: String(r.color) }))
        return {
          statuses: upgradeStatuses(saved, Number(user.rows[0]?.statuses_version ?? 1)),
          jobs: jobs.rows.map((row) => {
            const job = rowToJob(row)
            return Object.fromEntries(SHARED_FIELDS.map((f) => [f, job[f]]))
          }),
        }
      }),

    // ----- settings (site-wide) -----
    getSetting: (key, fallback = null) => run(async () => (await one('SELECT value FROM meta WHERE key = ?', [`setting:${key}`]))?.value ?? fallback),
    setSetting: (key, value) => run(() => client.execute({ sql: SET_META, args: [`setting:${key}`, String(value)] })),

    /**
     * Record the pepper fingerprint after a sign-up, but only if none is stored and that account is the
     * only one: then no other password exists that a wrong pepper could lock out.
     */
    recordFirstFingerprint: (fingerprint) =>
      run(() =>
        client.execute({
          sql: "INSERT INTO meta (key, value) SELECT 'setting:pepperFingerprint', ? WHERE (SELECT count(*) FROM users) = 1 ON CONFLICT (key) DO NOTHING",
          args: [fingerprint],
        }),
      ),

    // ----- attempt limits (sign-in, sign-up, requests...) -----
    /**
     * Record an attempt for `key` unless it already has `limit` within the window. The check and the
     * insert are one atomic write, so parallel requests cannot exceed the limit.
     * Returns { allowed: true } or { allowed: false, retryAfterMs }.
     */
    beginAttempt: (key, now, windowMs, limit) =>
      run(async () => {
        const [, , inserted, oldest] = await client.batch(
          [
            { sql: 'DELETE FROM login_attempts WHERE at <= ?', args: [now - 24 * 60 * 60 * 1000] },
            { sql: 'DELETE FROM login_attempts WHERE ip = ? AND at <= ?', args: [key, now - windowMs] },
            {
              sql: 'INSERT INTO login_attempts (ip, at) SELECT ?, ? WHERE (SELECT count(*) FROM login_attempts WHERE ip = ?) < ?',
              args: [key, now, key, limit],
            },
            { sql: 'SELECT min(at) AS first FROM login_attempts WHERE ip = ?', args: [key] },
          ],
          'write',
        )
        if (inserted.rowsAffected === 1) return { allowed: true, id: inserted.lastInsertRowid == null ? null : Number(inserted.lastInsertRowid) }
        return { allowed: false, retryAfterMs: Math.max(1000, Number(oldest.rows[0].first) + windowMs - now) }
      }),

    clearAttempts: (key) => run(() => client.execute({ sql: 'DELETE FROM login_attempts WHERE ip = ?', args: [key] })),

    /** Forget one counted attempt: a successful sign-in forgets only its own, never the failures before it. */
    forgetAttempt: (id) => run(() => client.execute({ sql: 'DELETE FROM login_attempts WHERE rowid = ?', args: [id] })),

    close: () => {
      if (client) client.close()
      else if (starting) starting.then(() => client?.close(), () => {})
    },
  }
}
