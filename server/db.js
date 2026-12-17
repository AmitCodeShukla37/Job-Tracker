// SQLite storage through libSQL: a local file on your computer, or Turso (hosted SQLite) on Vercel.
// One database holds the users, sessions, sign-in attempts, follows, blocks, messages and their files
// (encrypted: see crypto.js), profile photos, statuses and jobs.
// Every query that touches someone's data is scoped by their user id.
import { randomInt } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { STATUSES_VERSION, upgradeStatuses } from '../src/lib/constants.js'
import { presenceAt } from '../src/lib/presence.js'
import { SEAL_OVERHEAD } from './crypto.js'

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

// Messages m with a file that neither person can see any more: each of them cleared the chat past it
// or hid it ("delete for me"). Nobody can ever open that file again, so it is deleted. A block doesn't
// count: it can be undone, and then the file is visible again. (Migration 9 runs this over every chat
// once, so any change must also work on the schema as it was then.)
const UNSEEN_FILES = `m.attachment_id IS NOT NULL
  AND (m.id <= coalesce((SELECT up_to FROM chat_clears c WHERE c.user_id = m.sender_id AND c.other_id = m.recipient_id), 0)
       OR EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = m.sender_id AND h.message_id = m.id))
  AND (m.id <= coalesce((SELECT up_to FROM chat_clears c WHERE c.user_id = m.recipient_id AND c.other_id = m.sender_id), 0)
       OR EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = m.recipient_id AND h.message_id = m.id))`

/** Statements that delete the files of the messages m matching `where` (args) that nobody can see any more. */
function dropUnseenFiles(where, args) {
  const unseen = (column) => `SELECT m.${column} FROM messages m WHERE ${where} AND ${UNSEEN_FILES}`
  return [
    { sql: `DELETE FROM attachment_parts WHERE attachment_id IN (${unseen('attachment_id')})`, args },
    { sql: `DELETE FROM attachments WHERE id IN (${unseen('attachment_id')})`, args },
    { sql: `UPDATE messages SET attachment_id = NULL WHERE id IN (${unseen('id')})`, args },
  ]
}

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
  // 7: editing and deleting messages, and clearing a conversation on one side. Every change to a
  // message gets a new, higher version, so an open conversation can ask for "everything since".
  [
    "INSERT INTO meta (key, value) VALUES ('migration:7', datetime('now'))",
    'ALTER TABLE messages ADD COLUMN edited_at TEXT',
    'ALTER TABLE messages ADD COLUMN deleted_at TEXT',
    'ALTER TABLE messages ADD COLUMN version INTEGER NOT NULL DEFAULT 0',
    'UPDATE messages SET version = id',
    'CREATE INDEX messages_version ON messages (version)',
    `CREATE TABLE message_hides (
       user_id    INTEGER NOT NULL,
       message_id INTEGER NOT NULL,
       PRIMARY KEY (user_id, message_id)
     ) STRICT`,
    `CREATE TABLE chat_clears (
       user_id  INTEGER NOT NULL,
       other_id INTEGER NOT NULL,
       up_to    INTEGER NOT NULL,
       PRIMARY KEY (user_id, other_id)
     ) STRICT`,
  ],
  // 8: files attached to messages (PDFs and images up to 5 MB), kept in 1 MB pieces. A file is
  // uploaded first and becomes part of a message when that message is sent (sent_at).
  [
    "INSERT INTO meta (key, value) VALUES ('migration:8', datetime('now'))",
    `CREATE TABLE attachments (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       uploader_id  INTEGER NOT NULL,
       recipient_id INTEGER NOT NULL,
       name         TEXT NOT NULL,
       type         TEXT NOT NULL,
       size         INTEGER NOT NULL,
       parts        INTEGER NOT NULL,
       created_at   TEXT NOT NULL,
       sent_at      TEXT
     ) STRICT`,
    'CREATE INDEX attachments_uploader ON attachments (uploader_id, sent_at)',
    `CREATE TABLE attachment_parts (
       attachment_id INTEGER NOT NULL,
       part          INTEGER NOT NULL,
       data          BLOB NOT NULL,
       PRIMARY KEY (attachment_id, part)
     ) STRICT`,
    'ALTER TABLE messages ADD COLUMN attachment_id INTEGER',
    'CREATE UNIQUE INDEX messages_attachment ON messages (attachment_id) WHERE attachment_id IS NOT NULL',
  ],
  // 9: "delete for me" takes a version from the same counter as message changes, so your other tabs and
  // devices hear about it (hides from before this have version 0, which no poll asks about). Indexes so
  // a poll reads only what changed, not the whole conversation. And files that nobody can see any more
  // are deleted (from now on that happens when the second person hides or clears them).
  [
    "INSERT INTO meta (key, value) VALUES ('migration:9', datetime('now'))",
    'ALTER TABLE message_hides ADD COLUMN version INTEGER NOT NULL DEFAULT 0',
    'CREATE INDEX message_hides_version ON message_hides (version)',
    'CREATE INDEX message_hides_user ON message_hides (user_id, version)',
    'CREATE INDEX messages_pair_version ON messages (sender_id, recipient_id, version)',
    'CREATE INDEX messages_unread_pair ON messages (recipient_id, sender_id) WHERE read_at IS NULL',
    'CREATE INDEX attachments_unsent ON attachments (created_at) WHERE sent_at IS NULL',
    ...dropUnseenFiles('1', []),
  ],
  // 10: encryption at rest: enc = 1 once a message text or file piece is encrypted (server/crypto.js); the
  // ones stored before are encrypted when the app starts. Online status (last_seen_at, and whether you share
  // it), profile details and photos. And the other person's id on each "delete for me", so a poll reads only
  // that chat's hides instead of walking all of yours.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:10', datetime('now'))",
    'ALTER TABLE messages ADD COLUMN enc INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE attachment_parts ADD COLUMN enc INTEGER NOT NULL DEFAULT 0',
    // Where encryption starts: the newest message and file stored before it. Only those may still be stored
    // unencrypted, until the app has encrypted them; the app replaces this note with a signed upgrade record
    // (see UPGRADE_NOTE below). No such record can exist before this migration: one found now was planted.
    `INSERT OR REPLACE INTO meta (key, value) SELECT 'plainBefore', json_object(
       'messages', (SELECT coalesce(max(id), 0) FROM messages),
       'attachments', max((SELECT coalesce(max(id), 0) FROM attachments), (SELECT coalesce(max(attachment_id), 0) FROM attachment_parts)))`,
    "DELETE FROM meta WHERE key = 'plainBeforeSealed'",
    'ALTER TABLE users ADD COLUMN last_seen_at TEXT',
    'ALTER TABLE users ADD COLUMN show_presence INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE users ADD COLUMN company TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE users ADD COLUMN job_title TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE users ADD COLUMN college TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE users ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0',
    `CREATE TABLE avatars (
       user_id    INTEGER PRIMARY KEY,
       type       TEXT NOT NULL,
       data       BLOB NOT NULL,
       updated_at TEXT NOT NULL
     ) STRICT`,
    'ALTER TABLE message_hides ADD COLUMN other_id INTEGER NOT NULL DEFAULT 0',
    `UPDATE message_hides SET other_id = coalesce(
       (SELECT CASE WHEN m.sender_id = message_hides.user_id THEN m.recipient_id ELSE m.sender_id END
        FROM messages m WHERE m.id = message_hides.message_id), 0)`,
    'CREATE INDEX message_hides_chat ON message_hides (user_id, other_id, version)',
    'DROP INDEX IF EXISTS message_hides_user', // replaced by message_hides_chat
  ],
  // 11: notifications and suggestions. Only adds: new columns with defaults and new tables, so nothing
  // stored before changes. Per person: whether they want the bell and the away-email, which address they
  // confirmed (email_verified, compared with email: a changed address needs confirming again), when they last
  // opened the bell, when they were last emailed (one email per time away), and whether they may be suggested
  // to others. People someone doesn't want suggested again (they sent a request, or said "Not interested").
  // Email confirmation links, stored only as hashes.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:11', datetime('now'))",
    'ALTER TABLE users ADD COLUMN notify_bell INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE users ADD COLUMN email_verified TEXT',
    'ALTER TABLE users ADD COLUMN notifications_seen_at TEXT',
    'ALTER TABLE users ADD COLUMN away_emailed_at TEXT',
    'ALTER TABLE users ADD COLUMN suggest_me INTEGER NOT NULL DEFAULT 1',
    `CREATE TABLE suggestion_hides (
       user_id    INTEGER NOT NULL,
       other_id   INTEGER NOT NULL,
       reason     TEXT NOT NULL CHECK (reason IN ('requested', 'dismissed')),
       created_at TEXT NOT NULL,
       PRIMARY KEY (user_id, other_id)
     ) STRICT`,
    'CREATE INDEX suggestion_hides_other ON suggestion_hides (other_id)',
    `CREATE TABLE email_tokens (
       token_hash TEXT PRIMARY KEY,
       user_id    INTEGER NOT NULL,
       email      TEXT NOT NULL,
       created_at TEXT NOT NULL,
       expires_at TEXT NOT NULL
     ) STRICT`,
    'CREATE INDEX email_tokens_user ON email_tokens (user_id)',
    // Who might get an away-email: only people who want one and confirmed their address.
    'CREATE INDEX users_away ON users (last_seen_at) WHERE notify_email = 1 AND email_verified IS NOT NULL',
  ],
  // 12: API keys, for your own scripts to read and add your jobs (/api/v1). Only adds a table, so nothing stored
  // before changes. A key is kept only as a fingerprint keyed from the pepper (crypto.js apiKeyHash), never the
  // key itself; `hint` is its last 4 characters, to tell keys apart. access: 'read' or 'write' (list, add and
  // update jobs; never delete). expires_at: null for a key that doesn't expire.
  [
    "INSERT INTO meta (key, value) VALUES ('migration:12', datetime('now'))",
    `CREATE TABLE api_keys (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id      INTEGER NOT NULL,
       name         TEXT NOT NULL,
       key_hash     TEXT NOT NULL UNIQUE,
       hint         TEXT NOT NULL,
       access       TEXT NOT NULL CHECK (access IN ('read', 'write')),
       created_at   TEXT NOT NULL,
       expires_at   TEXT,
       last_used_at TEXT
     ) STRICT`,
    'CREATE INDEX api_keys_user ON api_keys (user_id)',
  ],
]

// Two people may message each other while one follows the other (accepted) and neither has blocked
// the other. Arguments: canMessageArgs(a, b).
const CAN_MESSAGE = `EXISTS (SELECT 1 FROM connections WHERE status = 'accepted' AND ((viewer_id = ? AND owner_id = ?) OR (viewer_id = ? AND owner_id = ?)))
  AND NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?))`
const canMessageArgs = (a, b) => [a, b, b, a, a, b, b, a]
const PREVIEW_MAX = 140 // characters of the last message shown in the conversation list

/**
 * Message m is unread by `who` (a column or parameter: its recipient), and they can see it: not deleted,
 * not cleared or hidden on their side, and neither has blocked the other (as GET /api/chats/unread counts).
 */
const UNREAD_BY = (who) => `m.recipient_id = ${who} AND m.read_at IS NULL AND m.deleted_at IS NULL
  AND m.id > coalesce((SELECT up_to FROM chat_clears c WHERE c.user_id = ${who} AND c.other_id = m.sender_id), 0)
  AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = ${who} AND h.message_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ${who} AND b.blocked_id = m.sender_id)
                                         OR (b.blocker_id = m.sender_id AND b.blocked_id = ${who}))`

// Messages between two people (args: pairArgs(a, b)), and the ones `me` can see: not cleared from their
// side of the chat and not hidden with "delete for me" (args: visibleArgs(me, other)).
const PAIR = '((m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?))'
const pairArgs = (a, b) => [a, b, b, a]
const VISIBLE = `m.id > coalesce((SELECT up_to FROM chat_clears WHERE user_id = ? AND other_id = ?), 0)
  AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = ? AND h.message_id = m.id)`
const visibleArgs = (me, other) => [me, other, me]
const MESSAGE_COLUMNS = `m.id, m.sender_id, m.recipient_id, m.body, m.enc, m.created_at, m.edited_at, m.deleted_at, m.version,
  m.attachment_id, a.id AS att_id, a.name AS att_name, a.type AS att_type, a.size AS att_size, a.parts AS att_parts`
// A message's file is only its file if it was uploaded by its sender for its recipient.
const MESSAGES_FROM = 'messages m LEFT JOIN attachments a ON a.id = m.attachment_id AND a.uploader_id = m.sender_id AND a.recipient_id = m.recipient_id'
// RETURNING can't use a table alias.
const RETURNED_COLUMNS = 'id, sender_id, recipient_id, body, enc, created_at, edited_at, deleted_at, version, attachment_id'
// Every change to a message, and every "delete for me", takes the next number from one counter, so
// "everything since version V" covers both and no two changes share a version.
const NEXT_VERSION = `(SELECT max((SELECT coalesce(max(version), 0) FROM messages), (SELECT coalesce(max(version), 0) FROM message_hides)) + 1)`
// Changes per ?since= poll. A client further behind gets `more` and asks again from where this page
// stopped. Small enough that 200 of the longest messages stay well under Vercel's 4.5 MB reply limit.
const CHANGES_PAGE = 200

// ---------- encryption at rest: what a stored text or piece must verify against ----------
/** Message row r as its text is sealed: its id, people, time and file (crypto.js messageAad). */
const sealedAs = (r) => ({
  id: Number(r.id),
  senderId: Number(r.sender_id),
  recipientId: Number(r.recipient_id),
  createdAt: String(r.created_at),
  attachmentId: r.attachment_id == null ? null : Number(r.attachment_id),
})

/**
 * The text of message row r ({ id, body, enc, sender_id, recipient_id, created_at, attachment_id }),
 * decrypted with `box`; null if it fails verification. Every message is stored encrypted, a file's empty
 * caption too, so unencrypted text only counts in a row from before encryption while the upgrade is still
 * running (`legacy`, from upgradeState: the newest such ids). Anywhere else it was written by someone
 * without the key.
 */
function messageText(r, box, legacy = null) {
  if (Number(r.enc) === 1) {
    if (!box) throw new Error('Reading an encrypted message needs the message key.')
    return box.openText(sealedAs(r), String(r.body))
  }
  return legacy && Number(r.id) <= legacy.messages ? String(r.body) : null
}

/**
 * The bytes of file piece `piece` ({ attachmentId, uploaderId, recipientId, part }: the file's own people),
 * stored as `data` with `enc`, decrypted with `box`; null if it fails verification. Unencrypted bytes only
 * count in a file from before encryption while the upgrade runs (`legacy`, as for messageText).
 */
function pieceBytes(box, legacy, piece, data, enc) {
  const bytes = Buffer.from(data)
  if (Number(enc) === 1) return box.openPart(piece, bytes)
  return legacy && piece.attachmentId <= legacy.attachments ? bytes : null
}

/** A message as `me` sees it. A deleted one keeps its place but has no text or file; nor has one that fails verification. */
const toMessage = (me, box = null, legacy = null) => (r) => {
  const text = r.deleted_at == null ? messageText(r, box, legacy) : ''
  return {
    id: Number(r.id),
    fromMe: Number(r.sender_id) === me,
    body: text ?? '',
    ...(text === null && { unverified: true }),
    at: String(r.created_at),
    editedAt: r.edited_at == null ? null : String(r.edited_at),
    deleted: r.deleted_at != null,
    version: Number(r.version),
    // A message that fails verification doesn't vouch for any file either (its text is sealed with the file's id).
    attachment:
      r.att_id == null || r.deleted_at != null || text === null
        ? null
        : { id: Number(r.att_id), name: String(r.att_name), type: String(r.att_type), size: Number(r.att_size), parts: Number(r.att_parts) },
  }
}

// ---------- encryption at rest: the messages and files stored before it ----------
// Migration 10 notes the newest message and file stored before encryption (UPGRADE_NOTE). Only rows up to
// those ids may still be unencrypted, and only until the app has encrypted them. But anyone who can write to
// the database could plant or change such a note, so the app turns it into an upgrade record signed with a
// key from the pepper (UPGRADE_RECORD) and from then on believes only a valid record: none, or a broken one,
// means that nothing unencrypted is accepted (and nothing is encrypted that could be a forgery).
const UPGRADE_NOTE = 'plainBefore'
const UPGRADE_RECORD = 'plainBeforeSealed'
/**
 * How long after it starts the upgrade may still accept and encrypt unencrypted rows from before encryption.
 * It needs seconds; the limit means even an old copy of the record put back later can't reopen it for good.
 */
export const UPGRADE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** Nothing from before encryption is accepted unencrypted, and nothing waits for the upgrade. */
const UPGRADED = Object.freeze({ legacy: null, waiting: false })

/** What the upgrade record's signature covers. */
const recordText = ({ messages, attachments, since, done }) => `upgrade:v1:${messages}:${attachments}:${since}:${done ? 'done' : 'running'}`
/** The record { messages, attachments, since, done } as stored: JSON with its signature. */
export const signUpgradeRecord = (box, record) => {
  const { messages, attachments, since, done } = record
  return JSON.stringify({ messages, attachments, since, done, mac: box.signRecord(recordText(record)) })
}
const isId = (n) => Number.isSafeInteger(n) && n >= 0
/** The stored upgrade record, if its signature checks out with `box`'s key; otherwise null. */
function readUpgradeRecord(box, value) {
  let r
  try {
    r = JSON.parse(value)
  } catch {
    return null
  }
  if (!isId(r?.messages) || !isId(r.attachments) || typeof r.since !== 'string' || typeof r.done !== 'boolean') return null
  return box.checkRecord(recordText(r), r.mac) ? { messages: r.messages, attachments: r.attachments, since: r.since, done: r.done } : null
}
/** Migration 10's note: { messages, attachments }, or null if it doesn't read as one. */
function readUpgradeNote(value) {
  try {
    const { messages, attachments } = JSON.parse(value)
    return isId(messages) && isId(attachments) ? { messages, attachments } : null
  } catch {
    return null
  }
}
const upgradeExpired = (record) => !(Date.now() - Date.parse(record.since) < UPGRADE_WINDOW_MS)

// ---------- people ----------
// What everyone signed in sees of a person u besides name and username (people who blocked you don't
// exist for you, so they never get this far).
const DETAIL_COLUMNS = 'u.company, u.job_title, u.college, u.avatar_version'
const detailsOf = (r) => ({
  avatarVersion: Number(r.avatar_version ?? 0),
  company: String(r.company ?? ''),
  jobTitle: String(r.job_title ?? ''),
  college: String(r.college ?? ''),
})
// Whether :me may see u's online status: both share their own, they are connected (an accepted follow
// either way) and neither has blocked the other.
const PRESENCE_COLUMNS = `u.last_seen_at,
  (u.show_presence = 1 AND (SELECT show_presence FROM users WHERE id = :me) = 1
   AND EXISTS (SELECT 1 FROM connections pc WHERE pc.status = 'accepted'
                 AND ((pc.viewer_id = :me AND pc.owner_id = u.id) OR (pc.viewer_id = u.id AND pc.owner_id = :me)))
   AND NOT EXISTS (SELECT 1 FROM blocks pb WHERE (pb.blocker_id = :me AND pb.blocked_id = u.id)
                                            OR (pb.blocker_id = u.id AND pb.blocked_id = :me))) AS presence_visible`
/** { online, lastSeenAt } judged at `now`, or null when that person's status is hidden from you. */
const presenceOf = (r, now) => (Number(r.presence_visible) === 1 ? presenceAt(r.last_seen_at == null ? null : String(r.last_seen_at), now) : null)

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

const textOrNull = (v) => (v == null ? null : String(v))
function rowToApiKey(row) {
  return {
    id: Number(row.id),
    name: String(row.name),
    hint: String(row.hint),
    access: String(row.access),
    createdAt: String(row.created_at),
    expiresAt: textOrNull(row.expires_at),
    lastUsedAt: textOrNull(row.last_used_at),
  }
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
    lastSeenAt: row.last_seen_at == null ? null : String(row.last_seen_at),
    showPresence: Number(row.show_presence) === 1,
    ...detailsOf(row),
    notifyBell: Number(row.notify_bell ?? 1) === 1,
    notifyEmail: Number(row.notify_email ?? 1) === 1,
    // Confirmed only for the address it was confirmed for.
    emailVerified: row.email_verified != null && String(row.email_verified) === String(row.email),
    notificationsSeenAt: row.notifications_seen_at == null ? null : String(row.notifications_seen_at),
    suggestMe: Number(row.suggest_me ?? 1) === 1,
  }
}

const USER_COLUMN_NAMES = [
  'id', 'email', 'name', 'username', 'password_hash', 'role', 'must_change_password', 'created_at', 'last_login_at',
  'last_seen_at', 'show_presence', 'company', 'job_title', 'college', 'avatar_version',
  'notify_bell', 'notify_email', 'email_verified', 'notifications_seen_at', 'suggest_me',
]
const USER_COLUMNS = USER_COLUMN_NAMES.join(', ')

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

/**
 * A database on this computer runs each statement synchronously, so operations can only overlap around an
 * interactive transaction, which stays open across awaits. Everything else waits for it to end instead of
 * failing: an in-memory database has no connection but the transaction's, and a second connection to a file
 * would get SQLITE_BUSY at once. (Code inside a transaction uses only the transaction.)
 */
function oneTransactionAtATime(client) {
  let open = null // settles when the open transaction ends; null when none is open
  // Each waits in a loop and then calls straight away, in the same synchronous step as the last check, so no
  // transaction can start in between.
  return {
    async execute(...args) {
      while (open) await open
      return client.execute(...args)
    },
    async batch(...args) {
      while (open) await open
      return client.batch(...args)
    },
    async transaction(mode) {
      while (open) await open
      let resolveEnd
      const mine = new Promise((resolve) => (resolveEnd = resolve))
      open = mine
      /** Called on commit, rollback and close; only the first call counts (by then another may be open). */
      const end = () => {
        if (open === mine) open = null
        resolveEnd()
      }
      let tx
      try {
        tx = await client.transaction(mode)
      } catch (err) {
        end()
        throw err
      }
      const ending = (fn) => async () => {
        try {
          return await fn()
        } finally {
          end()
        }
      }
      return {
        execute: (stmt) => tx.execute(stmt),
        batch: (stmts) => tx.batch(stmts),
        commit: ending(() => tx.commit()),
        rollback: ending(() => tx.rollback()),
        close() {
          try {
            tx.close()
          } finally {
            end()
          }
        },
      }
    },
    close: () => client.close(),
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
        if (!client) {
          const connected = await createLibsqlClient({ url, authToken })
          client = remote ? connected : oneTransactionAtATime(connected)
        }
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
  const metaValue = async (key) => (await one('SELECT value FROM meta WHERE key = ?', [key]))?.value ?? null

  // This instance's view of the upgrade (see UPGRADE_NOTE), kept once it can't change any more.
  let upgradeSeen = { box: undefined, state: null }
  const warned = new Set()
  const warnOnce = (message) => {
    if (!warned.has(message)) console.error(message)
    warned.add(message)
  }

  /**
   * Which rows from before encryption may still be stored unencrypted, judged with `box` (whose key checks the
   * upgrade record): { legacy: { messages, attachments } (the newest such ids) or null for none, waiting: true
   * if they wait for the upgrade to begin (a pepper proven right is needed for that) }.
   */
  async function upgradeState(box) {
    if (upgradeSeen.box === box && upgradeSeen.state) return upgradeSeen.state
    const { rows } = await client.execute({ sql: 'SELECT key, value FROM meta WHERE key IN (?, ?)', args: [UPGRADE_RECORD, UPGRADE_NOTE] })
    const stored = (key) => rows.find((r) => r.key === key)?.value
    let state = UPGRADED
    let final = true
    if (stored(UPGRADE_RECORD) != null) {
      const record = box ? readUpgradeRecord(box, String(stored(UPGRADE_RECORD))) : null
      if (!box) final = false // can't be checked without the key
      else if (!record) warnOnce('The upgrade record in the database is not valid (changed by someone without the pepper?): messages stored unencrypted are not accepted.')
      else if (!record.done && !upgradeExpired(record)) {
        state = { legacy: { messages: record.messages, attachments: record.attachments }, waiting: false }
        final = false // until the upgrade is done
      }
    } else {
      const note = stored(UPGRADE_NOTE) == null ? null : readUpgradeNote(String(stored(UPGRADE_NOTE)))
      if (note && note.messages + note.attachments > 0) {
        state = { legacy: null, waiting: true }
        final = false
      }
    }
    if (final) upgradeSeen = { box, state }
    return state
  }

  /** Encrypt the messages up to id `upTo` stored unencrypted (empty file captions too), `batch` at a time. Returns how many. */
  async function encryptOldMessages(box, upTo, batch) {
    let count = 0
    for (let after = 0; ; ) {
      const { rows } = await client.execute({
        sql: `SELECT id, sender_id, recipient_id, created_at, body, attachment_id FROM messages
              WHERE id > ? AND id <= ? AND enc = 0 AND deleted_at IS NULL ORDER BY id LIMIT ?`,
        args: [after, upTo, batch],
      })
      if (!rows.length) return count
      const results = await client.batch(
        rows.map((r) => ({
          // Only while it is still as it was read: never over another pass's work, a newer edit or a deletion.
          sql: `UPDATE messages SET body = ?, enc = 1 WHERE id = ? AND enc = 0 AND deleted_at IS NULL AND body = ?
                  AND sender_id = ? AND recipient_id = ? AND created_at = ? AND attachment_id IS ?`,
          args: [box.sealText(sealedAs(r), String(r.body)), r.id, r.body, r.sender_id, r.recipient_id, r.created_at, r.attachment_id],
        })),
        'write',
      )
      count += results.reduce((n, result) => n + result.rowsAffected, 0)
      after = Number(rows.at(-1).id)
    }
  }

  /** Encrypt the pieces of the files up to id `upTo` stored unencrypted, one at a time (each can be 1 MB). Returns how many. */
  async function encryptOldParts(box, upTo) {
    // A piece whose file is gone can never be fetched again (file ids are never reused): deleted, not kept readable.
    await client.execute({
      sql: `DELETE FROM attachment_parts WHERE attachment_id <= ? AND enc = 0
              AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = attachment_parts.attachment_id)`,
      args: [upTo],
    })
    let count = 0
    for (let after = [0, -1]; ; ) {
      const r = await one(
        `SELECT p.attachment_id, p.part, p.data, a.uploader_id, a.recipient_id FROM attachment_parts p JOIN attachments a ON a.id = p.attachment_id
         WHERE p.enc = 0 AND p.attachment_id <= ? AND (p.attachment_id, p.part) > (?, ?) ORDER BY p.attachment_id, p.part LIMIT 1`,
        [upTo, ...after],
      )
      if (!r) return count
      const piece = { attachmentId: Number(r.attachment_id), uploaderId: Number(r.uploader_id), recipientId: Number(r.recipient_id), part: Number(r.part) }
      after = [piece.attachmentId, piece.part]
      const { rowsAffected } = await client.execute({
        sql: `UPDATE attachment_parts SET data = ?, enc = 1 WHERE attachment_id = ? AND part = ? AND enc = 0
                AND EXISTS (SELECT 1 FROM attachments WHERE id = ? AND uploader_id = ? AND recipient_id = ?)`,
        args: [new Uint8Array(box.sealPart(piece, Buffer.from(r.data))), piece.attachmentId, piece.part, piece.attachmentId, piece.uploaderId, piece.recipientId],
      })
      count += rowsAffected
    }
  }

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

    // ----- online status, profile details and photos -----
    /**
     * Record that the user was active at `at`, unless that was already recorded after `notBefore` (checked
     * in the update itself, so parallel requests write it once).
     */
    noteSeen: (userId, at, notBefore) =>
      run(() =>
        client.execute({
          sql: 'UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)',
          args: [at, userId, notBefore],
        }),
      ),

    setShowPresence: (userId, show) =>
      run(() => client.execute({ sql: 'UPDATE users SET show_presence = ? WHERE id = ?', args: [show ? 1 : 0, userId] })),

    /** Change the given details ({ company, jobTitle, college }; undefined ones stay). Returns all three. */
    setProfileDetails: (userId, { company, jobTitle, college }) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `UPDATE users SET company = coalesce(?, company), job_title = coalesce(?, job_title), college = coalesce(?, college)
                WHERE id = ? RETURNING company, job_title, college`,
          args: [company ?? null, jobTitle ?? null, college ?? null, userId],
        })
        const r = rows[0] ?? {}
        return { company: String(r.company ?? ''), jobTitle: String(r.job_title ?? ''), college: String(r.college ?? '') }
      }),

    /**
     * Store or replace the user's photo. Returns its new version: random, so a photo never reuses the
     * number of an earlier one, whose bytes browsers may still have cached under it.
     */
    setAvatar: (userId, type, data, at) =>
      run(async () => {
        const version = randomInt(1, 2 ** 47)
        await client.batch(
          [
            {
              sql: `INSERT INTO avatars (user_id, type, data, updated_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT (user_id) DO UPDATE SET type = excluded.type, data = excluded.data, updated_at = excluded.updated_at`,
              args: [userId, type, new Uint8Array(data), at],
            },
            { sql: 'UPDATE users SET avatar_version = ? WHERE id = ?', args: [version, userId] },
          ],
          'write',
        )
        return version
      }),

    deleteAvatar: (userId) =>
      run(() =>
        client.batch(
          [
            { sql: 'DELETE FROM avatars WHERE user_id = ?', args: [userId] },
            { sql: 'UPDATE users SET avatar_version = 0 WHERE id = ?', args: [userId] },
          ],
          'write',
        ),
      ),

    /** ownerId's photo { type, data, version } for viewerId; null if there is none or the owner has blocked the viewer. */
    readAvatar: (viewerId, ownerId) =>
      run(async () => {
        const r = await one(
          `SELECT a.type, a.data, u.avatar_version FROM avatars a JOIN users u ON u.id = a.user_id
           WHERE a.user_id = ? AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = a.user_id AND blocked_id = ?)`,
          [ownerId, viewerId],
        )
        return r ? { type: String(r.type), data: Buffer.from(r.data), version: Number(r.avatar_version) } : null
      }),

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
            {
              sql: 'DELETE FROM message_hides WHERE user_id = ? OR message_id IN (SELECT id FROM messages WHERE sender_id = ? OR recipient_id = ?)',
              args: [userId, userId, userId],
            },
            { sql: 'DELETE FROM chat_clears WHERE user_id = ? OR other_id = ?', args: [userId, userId] },
            {
              sql: 'DELETE FROM attachment_parts WHERE attachment_id IN (SELECT id FROM attachments WHERE uploader_id = ? OR recipient_id = ?)',
              args: [userId, userId],
            },
            { sql: 'DELETE FROM attachments WHERE uploader_id = ? OR recipient_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM messages WHERE sender_id = ? OR recipient_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM avatars WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM suggestion_hides WHERE user_id = ? OR other_id = ?', args: [userId, userId] },
            { sql: 'DELETE FROM email_tokens WHERE user_id = ?', args: [userId] },
            { sql: 'DELETE FROM api_keys WHERE user_id = ?', args: [userId] },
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
          SELECT u.id, u.email, u.name, u.username, u.role, u.created_at, u.last_login_at, u.must_change_password, ${DETAIL_COLUMNS},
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
          ...detailsOf(r),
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
            `SELECT ${USER_COLUMN_NAMES.map((c) => `u.${c}`).join(', ')}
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
            // Once you've asked to follow someone, they are never suggested to you again (even if you cancel).
            {
              sql: `INSERT INTO suggestion_hides (user_id, other_id, reason, created_at)
                    SELECT ?, ?, 'requested', ? WHERE EXISTS (SELECT 1 FROM connections WHERE viewer_id = ? AND owner_id = ?)
                    ON CONFLICT (user_id, other_id) DO NOTHING`,
              args: [viewerId, ownerId, now, viewerId, ownerId],
            },
          ],
          'write',
        )
        if (inserted.rowsAffected === 1) return 'requested'
        const status = current.rows[0]?.status
        return status === 'accepted' ? 'following' : status === 'pending' ? 'pending' : 'blocked'
      }),

    /**
     * { followers, following, requests, requested, blocked } for the user: other people by id, username, name
     * and details, and (in followers and following) their online status judged at `now`, where you may see it.
     */
    listConnections: (userId, now) =>
      run(async () => {
        const person = (otherColumn, where, presence = 'NULL AS presence_visible') => ({
          sql: `SELECT u.id AS user_id, u.username, u.name, ${DETAIL_COLUMNS}, ${presence}, COALESCE(c.responded_at, c.created_at) AS since
                FROM connections c JOIN users u ON u.id = c.${otherColumn} WHERE ${where} ORDER BY since DESC, u.id`,
          args: { me: userId },
        })
        const [followers, following, requests, requested, blocked] = await client.batch(
          [
            person('viewer_id', "c.owner_id = :me AND c.status = 'accepted'", PRESENCE_COLUMNS),
            person('owner_id', "c.viewer_id = :me AND c.status = 'accepted'", PRESENCE_COLUMNS),
            person('viewer_id', "c.owner_id = :me AND c.status = 'pending'"),
            person('owner_id', "c.viewer_id = :me AND c.status = 'pending'"),
            {
              // Someone you blocked who blocked you too (from before blocks refused that) keeps their name here,
              // so you can unblock them, but not their details or photo, which they hide from you.
              sql: `SELECT u.id AS user_id, u.username, u.name, b.created_at AS since,
                           ${[['company', "''"], ['job_title', "''"], ['college', "''"], ['avatar_version', '0']]
                             .map(([column, blank]) => `CASE WHEN x.blocker_id IS NULL THEN u.${column} ELSE ${blank} END AS ${column}`)
                             .join(', ')}
                    FROM blocks b JOIN users u ON u.id = b.blocked_id
                    LEFT JOIN blocks x ON x.blocker_id = u.id AND x.blocked_id = :me
                    WHERE b.blocker_id = :me ORDER BY since DESC, u.id`,
              args: { me: userId },
            },
          ],
          'read',
        )
        const people = (r) => ({
          userId: Number(r.user_id),
          username: String(r.username ?? ''),
          name: String(r.name ?? ''),
          ...detailsOf(r),
          presence: presenceOf(r, now), // null where presence_visible wasn't asked for
          since: String(r.since),
        })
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

    /**
     * blocker blocks blocked: any following between them (either way, accepted or pending) ends at once. False
     * if there is no such person or they have blocked the blocker (checked in the insert itself, so two people
     * blocking each other at the same moment end up with one block, never two).
     */
    block: (blockerId, blockedId, now) =>
      run(async () => {
        const [, , blocked] = await client.batch(
          [
            {
              sql: `INSERT INTO blocks (blocker_id, blocked_id, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
                      AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?)
                    ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
              args: [blockerId, blockedId, now, blockedId, blockedId, blockerId],
            },
            {
              sql: 'DELETE FROM connections WHERE (viewer_id = ? AND owner_id = ?) OR (viewer_id = ? AND owner_id = ?)',
              args: [blockerId, blockedId, blockedId, blockerId],
            },
            { sql: 'SELECT 1 AS ok FROM blocks WHERE blocker_id = ? AND blocked_id = ?', args: [blockerId, blockedId] },
          ],
          'write',
        )
        return blocked.rows.length > 0
      }),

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
     * Find people for meId: username starting with the text, or name, company or college containing it.
     * Leaves out meId, accounts that have not chosen a username yet, and anyone who has blocked meId.
     */
    searchPeople: (meId, text, max = 20) =>
      run(async () => {
        const escape = (value) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
        const handle = text.normalize('NFKC').trim().replace(/^@+/, '').toLowerCase()
        const name = text.normalize('NFKC').replace(/\s+/g, ' ').trim()
        const { rows } = await client.execute({
          sql: `SELECT u.id, u.username, u.name, ${DETAIL_COLUMNS},
                       (SELECT c.status FROM connections c WHERE c.viewer_id = :me AND c.owner_id = u.id) AS mine,
                       EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = :me AND b.blocked_id = u.id) AS blocked
                FROM users u
                WHERE u.id <> :me AND u.username IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = u.id AND b.blocked_id = :me)
                  AND (u.username LIKE :prefix ESCAPE '\\' OR u.name LIKE :contains ESCAPE '\\'
                       OR u.company LIKE :contains ESCAPE '\\' OR u.college LIKE :contains ESCAPE '\\')
                ORDER BY (u.username = :exact) DESC, (u.username LIKE :prefix ESCAPE '\\') DESC, u.username
                LIMIT :max`,
          args: { me: meId, exact: handle, prefix: `${escape(handle)}%`, contains: `%${escape(name)}%`, max },
        })
        return rows.map((r) => ({
          userId: Number(r.id),
          username: String(r.username),
          name: String(r.name ?? ''),
          ...detailsOf(r),
          following: r.mine === 'accepted' ? 'yes' : r.mine === 'pending' ? 'requested' : 'no',
          blocked: Number(r.blocked) === 1,
        }))
      }),

    // ----- suggestions ("Suggested for you") -----
    /**
     * People who could be suggested to meId, the most relevant first (they follow meId, people meId follows
     * follow them, same company or college), then at random; at most `max`, with what makes each relevant.
     * Never: meId, anyone without a username yet or who turned suggestions of themselves off, anyone meId
     * follows or has ever asked to follow, anyone waiting in meId's requests, anyone meId marked "Not
     * interested", and no one on either side of a block.
     */
    suggestionCandidates: (meId, max = 200) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `WITH me AS (SELECT lower(trim(company)) AS company, lower(trim(college)) AS college FROM users WHERE id = :me),
                     mine AS (SELECT owner_id AS id FROM connections WHERE viewer_id = :me AND status = 'accepted')
                SELECT u.id, u.username, u.name, ${DETAIL_COLUMNS}, u.created_at, u.last_seen_at,
                       EXISTS (SELECT 1 FROM connections c WHERE c.viewer_id = u.id AND c.owner_id = :me AND c.status = 'accepted') AS follows_you,
                       (SELECT count(*) FROM connections c
                        WHERE c.owner_id = u.id AND c.status = 'accepted' AND c.viewer_id IN (SELECT id FROM mine)) AS mutual,
                       (me.company <> '' AND lower(trim(u.company)) = me.company) AS same_company,
                       (me.college <> '' AND lower(trim(u.college)) = me.college) AS same_college
                FROM users u, me
                WHERE u.id <> :me AND u.username IS NOT NULL AND u.suggest_me = 1
                  AND NOT EXISTS (SELECT 1 FROM connections c WHERE (c.viewer_id = :me AND c.owner_id = u.id)
                                                              OR (c.viewer_id = u.id AND c.owner_id = :me AND c.status = 'pending'))
                  AND NOT EXISTS (SELECT 1 FROM suggestion_hides s WHERE s.user_id = :me AND s.other_id = u.id)
                  AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = :me AND b.blocked_id = u.id)
                                                          OR (b.blocker_id = u.id AND b.blocked_id = :me))
                ORDER BY (follows_you * 4 + (mutual > 0) * 3 + same_company * 2 + same_college * 2) DESC, random()
                LIMIT :max`,
          args: { me: meId, max },
        })
        return rows.map((r) => ({
          userId: Number(r.id),
          username: String(r.username),
          name: String(r.name ?? ''),
          ...detailsOf(r),
          createdAt: String(r.created_at),
          lastSeenAt: r.last_seen_at == null ? null : String(r.last_seen_at),
          followsYou: Number(r.follows_you) === 1,
          mutual: Number(r.mutual),
          sameCompany: Number(r.same_company) === 1,
          sameCollege: Number(r.same_college) === 1,
        }))
      }),

    /** "Not interested": otherId is never suggested to meId again. (Kept as it is if meId already asked to follow them.) */
    dismissSuggestion: (meId, otherId, at) =>
      run(() =>
        client.execute({
          sql: `INSERT INTO suggestion_hides (user_id, other_id, reason, created_at)
                SELECT ?, ?, 'dismissed', ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
                ON CONFLICT (user_id, other_id) DO NOTHING`,
          args: [meId, otherId, at, otherId],
        }),
      ),

    /** Whether the user may be suggested to other people. */
    setSuggestMe: (userId, on) => run(() => client.execute({ sql: 'UPDATE users SET suggest_me = ? WHERE id = ?', args: [on ? 1 : 0, userId] })),

    // ----- notifications: the bell, and an email when someone is away -----
    /** Turn the bell and/or the away-email on or off (undefined: unchanged). Returns both, as stored. */
    setNotifySettings: (userId, { bell, email }) =>
      run(async () => {
        const flag = (value) => (value === undefined ? null : value ? 1 : 0)
        const { rows } = await client.execute({
          sql: `UPDATE users SET notify_bell = coalesce(?, notify_bell), notify_email = coalesce(?, notify_email) WHERE id = ?
                RETURNING notify_bell, notify_email`,
          args: [flag(bell), flag(email), userId],
        })
        return { notifyBell: Number(rows[0]?.notify_bell) === 1, notifyEmail: Number(rows[0]?.notify_email) === 1 }
      }),

    /** The bell was opened at `at`: what came before counts as seen. (Never moves back.) */
    markNotificationsSeen: (userId, at) =>
      run(() =>
        client.execute({
          sql: 'UPDATE users SET notifications_seen_at = ? WHERE id = ? AND (notifications_seen_at IS NULL OR notifications_seen_at < ?)',
          args: [at, userId, at],
        }),
      ),

    /**
     * What the bell shows meId, in one read: unread messages by sender (how many, and when the newest came),
     * follow requests waiting for meId's answer, and meId's requests that were accepted at or after
     * acceptedSince; each newest first, at most `max`. Plus the totals of unread messages and waiting
     * requests (for the navigation badges). Never any message text: the bell only says who wrote.
     */
    notifications: (meId, { acceptedSince, max = 30 }) =>
      run(async () => {
        const person = `u.id AS user_id, u.username, u.name, ${DETAIL_COLUMNS}`
        const [messages, requests, accepted, totals] = await client.batch(
          [
            {
              sql: `SELECT ${person}, count(*) AS n, max(m.created_at) AS at FROM messages m JOIN users u ON u.id = m.sender_id
                    WHERE ${UNREAD_BY(':me')} AND u.username IS NOT NULL
                    GROUP BY m.sender_id ORDER BY at DESC LIMIT :max`,
              args: { me: meId, max },
            },
            {
              sql: `SELECT ${person}, c.created_at AS at FROM connections c JOIN users u ON u.id = c.viewer_id
                    WHERE c.owner_id = :me AND c.status = 'pending' AND u.username IS NOT NULL ORDER BY at DESC LIMIT :max`,
              args: { me: meId, max },
            },
            {
              sql: `SELECT ${person}, c.responded_at AS at FROM connections c JOIN users u ON u.id = c.owner_id
                    WHERE c.viewer_id = :me AND c.status = 'accepted' AND c.responded_at >= :since AND u.username IS NOT NULL
                    ORDER BY at DESC LIMIT :max`,
              args: { me: meId, since: acceptedSince, max },
            },
            {
              sql: `SELECT (SELECT count(*) FROM messages m WHERE ${UNREAD_BY(':me')}) AS unread,
                           (SELECT count(*) FROM connections WHERE owner_id = :me AND status = 'pending') AS requests`,
              args: { me: meId },
            },
          ],
          'read',
        )
        const who = (r) => ({ userId: Number(r.user_id), username: String(r.username), name: String(r.name ?? ''), ...detailsOf(r) })
        return {
          messages: messages.rows.map((r) => ({ person: who(r), count: Number(r.n), at: String(r.at) })),
          requests: requests.rows.map((r) => ({ person: who(r), at: String(r.at) })),
          accepted: accepted.rows.map((r) => ({ person: who(r), at: String(r.at) })),
          unreadMessages: Number(totals.rows[0].unread),
          requestCount: Number(totals.rows[0].requests),
        }
      }),

    /**
     * Who to email now: people who want an away-email and confirmed their address, haven't been active since
     * awayBefore, haven't been emailed since they were last active (one email per time away), and have an
     * unread message that came after they were last active. Only userId, when given; at most `max`.
     */
    awayEmailCandidates: ({ awayBefore, userId = null, max = 25 }) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `SELECT u.id, u.email, u.name, u.username, u.last_seen_at, u.away_emailed_at FROM users u
                WHERE u.notify_email = 1 AND u.email_verified IS NOT NULL AND u.email_verified = u.email
                  AND (u.last_seen_at IS NULL OR u.last_seen_at <= :awayBefore)
                  AND (u.away_emailed_at IS NULL OR u.away_emailed_at < coalesce(u.last_seen_at, ''))
                  AND (:userId IS NULL OR u.id = :userId)
                  AND EXISTS (SELECT 1 FROM messages m WHERE ${UNREAD_BY('u.id')} AND m.created_at > coalesce(u.last_seen_at, ''))
                LIMIT :max`,
          args: { awayBefore, userId, max },
        })
        return rows.map((r) => ({
          id: Number(r.id),
          email: String(r.email),
          name: String(r.name ?? ''),
          username: String(r.username ?? ''),
          lastSeenAt: r.last_seen_at == null ? null : String(r.last_seen_at),
          awayEmailedAt: r.away_emailed_at == null ? null : String(r.away_emailed_at),
        }))
      }),

    /** Who wrote to userId after `after` (when they were last active) and is still unread: [{ name, username, count }], newest first. */
    unreadSendersSince: (userId, after) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `SELECT u.name, u.username, count(*) AS n, max(m.created_at) AS at FROM messages m JOIN users u ON u.id = m.sender_id
                WHERE ${UNREAD_BY(':me')} AND m.created_at > :after AND u.username IS NOT NULL
                GROUP BY m.sender_id ORDER BY at DESC LIMIT 10`,
          args: { me: userId, after: after ?? '' },
        })
        return rows.map((r) => ({ name: String(r.name ?? ''), username: String(r.username), count: Number(r.n) }))
      }),

    /**
     * Note that userId's away-email is being sent at `at`, unless they were active or emailed since lastSeenAt
     * and previous were read (so two servers never both send it). True if this caller may send it.
     */
    claimAwayEmail: (userId, at, lastSeenAt, previous) =>
      run(async () => {
        const { rowsAffected } = await client.execute({
          sql: 'UPDATE users SET away_emailed_at = ? WHERE id = ? AND last_seen_at IS ? AND away_emailed_at IS ?',
          args: [at, userId, lastSeenAt, previous],
        })
        return rowsAffected === 1
      }),

    /** Sending failed: undo claimAwayEmail, so a later run tries again. */
    releaseAwayEmail: (userId, at, previous) =>
      run(() => client.execute({ sql: 'UPDATE users SET away_emailed_at = ? WHERE id = ? AND away_emailed_at = ?', args: [previous, userId, at] })),

    /** Take the lease `key` at `at`, unless someone took it after staleBefore. True if taken (one server at a time does the job). */
    claimLease: (key, at, staleBefore) =>
      run(async () => {
        const { rowsAffected } = await client.execute({
          sql: 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE meta.value <= ?',
          args: [`lease:${key}`, at, staleBefore],
        })
        return rowsAffected === 1
      }),

    // ----- confirming an email address -----
    /** A new confirmation link (stored as its token's hash) for userId's address; their older links stop working, and expired ones are cleared. */
    createEmailToken: (tokenHash, userId, email, at, expiresAt) =>
      run(() =>
        client.batch(
          [
            { sql: 'DELETE FROM email_tokens WHERE user_id = ? OR expires_at <= ?', args: [userId, at] },
            {
              sql: 'INSERT INTO email_tokens (token_hash, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
              args: [tokenHash, userId, email, at, expiresAt],
            },
          ],
          'write',
        ),
      ),

    /**
     * Use a confirmation link: its address is confirmed if the link hasn't expired and the account still has
     * that address. Either way every link of that account stops working. The address confirmed, or null.
     */
    useEmailToken: (tokenHash, now) =>
      run(async () => {
        const [updated] = await client.batch(
          [
            {
              sql: `UPDATE users SET email_verified = email
                    WHERE id = (SELECT user_id FROM email_tokens WHERE token_hash = ? AND expires_at > ?)
                      AND email = (SELECT email FROM email_tokens WHERE token_hash = ?)
                    RETURNING email`,
              args: [tokenHash, now, tokenHash],
            },
            { sql: 'DELETE FROM email_tokens WHERE user_id = (SELECT user_id FROM email_tokens WHERE token_hash = ?)', args: [tokenHash] },
          ],
          'write',
        )
        return updated.rows[0] ? String(updated.rows[0].email) : null
      }),

    // ----- API keys (for /api/v1): stored only as fingerprints, see migration 12 -----
    /** Your keys, newest first: [{ id, name, hint, access, createdAt, expiresAt, lastUsedAt }]. Never the key. */
    listApiKeys: (userId) =>
      run(async () =>
        (
          await client.execute({
            sql: 'SELECT id, name, hint, access, created_at, expires_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC',
            args: [userId],
          })
        ).rows.map(rowToApiKey),
      ),

    /** Add a key unless the user already has `max` (expired ones count until deleted). Returns it, or null at the limit. */
    createApiKey: ({ userId, name, keyHash, hint, access, createdAt, expiresAt, max }) =>
      run(async () => {
        const { rows } = await client.execute({
          sql: `INSERT INTO api_keys (user_id, name, key_hash, hint, access, created_at, expires_at)
                SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM api_keys WHERE user_id = ?) < ?
                RETURNING id, name, hint, access, created_at, expires_at, last_used_at`,
          args: [userId, name, keyHash, hint, access, createdAt, expiresAt, userId, max],
        })
        return rows[0] ? rowToApiKey(rows[0]) : null
      }),

    /** Delete (revoke) one of your keys; false if you have no such key. */
    deleteApiKey: (userId, keyId) =>
      run(async () => (await client.execute({ sql: 'DELETE FROM api_keys WHERE id = ? AND user_id = ?', args: [keyId, userId] })).rowsAffected === 1),

    /** The key with this fingerprint and its owner, if it hasn't expired: { key, user }, or null. */
    apiKeyUser: (keyHash, now) =>
      run(async () => {
        const row = await one(
          `SELECT k.id AS key_id, k.name AS key_name, k.hint AS key_hint, k.access AS key_access, k.created_at AS key_created_at,
                  k.expires_at AS key_expires_at, k.last_used_at AS key_last_used_at, ${USER_COLUMN_NAMES.map((c) => `u.${c}`).join(', ')}
           FROM api_keys k JOIN users u ON u.id = k.user_id
           WHERE k.key_hash = ? AND (k.expires_at IS NULL OR k.expires_at > ?)`,
          [keyHash, now],
        )
        if (!row) return null
        const key = rowToApiKey({
          id: row.key_id, name: row.key_name, hint: row.key_hint, access: row.key_access,
          created_at: row.key_created_at, expires_at: row.key_expires_at, last_used_at: row.key_last_used_at,
        })
        return { key, user: rowToUser(row) }
      }),

    /** Note that a key was used: at most once per minute or so (only if it was last noted at or before `before`). */
    touchApiKey: (keyId, at, before) =>
      run(() =>
        client.execute({
          sql: 'UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)',
          args: [at, keyId, before],
        }),
      ),

    // ----- messages -----
    /** May a and b message each other right now? */
    canMessage: (a, b) => run(async () => Number((await one(`SELECT ${CAN_MESSAGE} AS ok`, canMessageArgs(a, b))).ok) === 1),

    /**
     * Store a message, encrypted with `box`, but only if `from` may message `to` at this moment, with the
     * file they uploaded for it if any: attachment { id, staleBefore }, unsent and started at or after
     * staleBefore. Its text (a file's caption, even an empty one) is sealed together with the message's own
     * id, so the row is inserted first and sealed in the same write transaction: nobody ever sees it
     * unsealed, and any failure undoes it. The stored message, or null if it can't be sent.
     */
    sendMessage: (from, to, body, at, { attachment = null, box }) =>
      run(async () => {
        const attachmentId = attachment?.id ?? null
        const fileReady = `AND EXISTS (SELECT 1 FROM attachments WHERE id = ? AND uploader_id = ? AND recipient_id = ? AND sent_at IS NULL
                                       AND created_at >= ?)`
        const tx = await client.transaction('write')
        try {
          const [inserted] = await tx.batch([
            {
              sql: `INSERT INTO messages (sender_id, recipient_id, body, enc, created_at, version, attachment_id)
                    SELECT ?, ?, '', 0, ?, ${NEXT_VERSION}, ? WHERE ${CAN_MESSAGE} ${attachmentId == null ? '' : fileReady}
                    RETURNING id`,
              args: [from, to, at, attachmentId, ...canMessageArgs(from, to), ...(attachmentId == null ? [] : [attachmentId, from, to, attachment.staleBefore])],
            },
          ])
          if (!inserted.rows[0]) {
            await tx.rollback()
            return null
          }
          const id = Number(inserted.rows[0].id)
          const sealed = box.sealText({ id, senderId: from, recipientId: to, createdAt: at, attachmentId }, body)
          const [, , stored] = await tx.batch([
            { sql: 'UPDATE messages SET body = ?, enc = 1 WHERE id = ?', args: [sealed, id] },
            { sql: 'UPDATE attachments SET sent_at = ? WHERE id = ? AND sent_at IS NULL', args: [at, attachmentId] },
            { sql: `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGES_FROM} WHERE m.id = ?`, args: [id] },
          ])
          await tx.commit()
          return toMessage(from, box)(stored.rows[0])
        } catch (err) {
          await tx.rollback().catch(() => {})
          throw err
        } finally {
          tx.close()
        }
      }),

    // ----- attachments -----
    /**
     * Start an upload: { result: 'ok', id } or 'cannot' (can't message them) or 'quota' (would go over
     * `quota` bytes of files, sent or still uploading: { used, pending } bytes now). Unsent uploads older
     * than staleBefore are thrown away first. The quota is checked inside the insert itself, so parallel
     * starts can't all count the same total; and it is all one round trip.
     */
    createAttachment: ({ uploader, recipient, name, type, size, parts, at, staleBefore, quota }) =>
      run(async () => {
        const stale = 'SELECT id FROM attachments WHERE sent_at IS NULL AND created_at < ?'
        const used = 'SELECT coalesce(sum(size), 0) FROM attachments WHERE uploader_id = ?'
        const [, , inserted, usage] = await client.batch(
          [
            { sql: `DELETE FROM attachment_parts WHERE attachment_id IN (${stale})`, args: [staleBefore] },
            { sql: 'DELETE FROM attachments WHERE sent_at IS NULL AND created_at < ?', args: [staleBefore] },
            {
              sql: `INSERT INTO attachments (uploader_id, recipient_id, name, type, size, parts, created_at)
                    SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${CAN_MESSAGE} AND (${used}) + ? <= ? RETURNING id`,
              args: [uploader, recipient, name, type, size, parts, at, ...canMessageArgs(uploader, recipient), uploader, size, quota],
            },
            {
              sql: `SELECT coalesce(sum(size), 0) AS used, coalesce(sum(CASE WHEN sent_at IS NULL THEN size END), 0) AS pending
                    FROM attachments WHERE uploader_id = ?`,
              args: [uploader],
            },
          ],
          'write',
        )
        if (inserted.rows[0]) return { result: 'ok', id: Number(inserted.rows[0].id) }
        const { used: total, pending } = usage.rows[0]
        if (Number(total) + size > quota) return { result: 'quota', used: Number(total), pending: Number(pending) }
        return { result: 'cannot' }
      }),

    /**
     * An upload's details and progress: how many pieces and plain bytes have arrived. With `box`, also
     * `head`: the file's first 1 KB (to check its type), decrypted as a piece of this file between these two
     * people. The whole first piece is read for it, since only all of it can be verified, and in the same
     * query, so it belongs to the very upload the progress describes. head is null if that piece is missing
     * or fails verification. null if there is no such upload, or it was never sent and was started before
     * staleBefore (it has expired).
     */
    attachmentStatus: (id, staleBefore, box = null) =>
      run(async () => {
        const r = await one(
          `SELECT a.*, (SELECT count(*) FROM attachment_parts p WHERE p.attachment_id = a.id) AS have,
                  (SELECT coalesce(sum(length(p.data) - ${SEAL_OVERHEAD} * (p.enc = 1)), 0) FROM attachment_parts p WHERE p.attachment_id = a.id) AS bytes
                  ${box ? ', p0.data AS head, p0.enc AS head_enc' : ''}
           FROM attachments a ${box ? 'LEFT JOIN attachment_parts p0 ON p0.attachment_id = a.id AND p0.part = 0' : ''}
           WHERE a.id = ? AND (a.sent_at IS NOT NULL OR a.created_at >= ?)`,
          [id, staleBefore],
        )
        if (!r) return null
        const upload = {
          id: Number(r.id),
          uploaderId: Number(r.uploader_id),
          recipientId: Number(r.recipient_id),
          name: String(r.name),
          type: String(r.type),
          size: Number(r.size),
          parts: Number(r.parts),
          sentAt: r.sent_at == null ? null : String(r.sent_at),
          have: Number(r.have),
          bytes: Number(r.bytes),
        }
        if (!box) return upload
        const piece = { attachmentId: upload.id, uploaderId: upload.uploaderId, recipientId: upload.recipientId, part: 0 }
        const head = r.head == null ? null : pieceBytes(box, (await upgradeState(box)).legacy, piece, r.head, r.head_enc)
        return { ...upload, head: head && head.subarray(0, 1024) }
      }),

    /**
     * Store one piece of an upload, encrypted with `box` as a piece of this file from `uploader` to
     * `recipient`: only the uploader's, only before it is sent, only if it was started at or after
     * staleBefore. A stored piece never changes (what was checked is what gets sent), so a piece sent again
     * is kept as it was. 'stored', 'kept' (already there, same length), 'conflict' (already there with
     * another length) or 'refused'.
     */
    storeAttachmentPart: ({ uploader, recipient, id, part, data, staleBefore, box }) =>
      run(async () => {
        const open = 'SELECT 1 FROM attachments WHERE id = ? AND uploader_id = ? AND recipient_id = ? AND sent_at IS NULL AND created_at >= ?'
        const sealed = box.sealPart({ attachmentId: id, uploaderId: uploader, recipientId: recipient, part }, data)
        const [inserted, existing] = await client.batch(
          [
            {
              sql: `INSERT INTO attachment_parts (attachment_id, part, data, enc)
                    SELECT ?, ?, ?, 1 WHERE EXISTS (${open} AND ? < parts)
                    ON CONFLICT (attachment_id, part) DO NOTHING`,
              args: [id, part, new Uint8Array(sealed), id, uploader, recipient, staleBefore, part],
            },
            {
              sql: `SELECT length(data) - ${SEAL_OVERHEAD} * (enc = 1) AS n FROM attachment_parts WHERE attachment_id = ? AND part = ? AND EXISTS (${open})`,
              args: [id, part, id, uploader, recipient, staleBefore],
            },
          ],
          'write',
        )
        if (inserted.rowsAffected === 1) return 'stored'
        if (!existing.rows[0]) return 'refused'
        return Number(existing.rows[0].n) === data.length ? 'kept' : 'conflict'
      }),

    /** Throw away your own upload that was never sent: its pieces and its place in your quota. False if there is none. */
    discardUpload: (uploader, recipient, id) =>
      run(async () => {
        const mine = 'id = ? AND uploader_id = ? AND recipient_id = ? AND sent_at IS NULL'
        const [, removed] = await client.batch(
          [
            { sql: `DELETE FROM attachment_parts WHERE attachment_id IN (SELECT id FROM attachments WHERE ${mine})`, args: [id, uploader, recipient] },
            { sql: `DELETE FROM attachments WHERE ${mine}`, args: [id, uploader, recipient] },
          ],
          'write',
        )
        return removed.rowsAffected === 1
      }),

    /**
     * Every file `me` has sent that still exists, newest first, also those they hid or cleared on their side:
     * { files: [{ attachmentId, messageId, name, type, size, sentAt, to: { userId, username, name, ...details } }],
     * used }. used: the bytes that count against their quota (with uploads started at or after staleBefore and
     * not sent yet). Someone who has blocked `me` doesn't exist for them, so that person's name, username and
     * details are left out.
     */
    sentFiles: (me, staleBefore) =>
      run(async () => {
        const unlessBlocked = (column, blank) => `CASE WHEN b.blocker_id IS NULL THEN u.${column} ELSE ${blank} END AS ${column}`
        const [files, usage] = await client.batch(
          [
            {
              sql: `SELECT a.id, a.name, a.type, a.size, a.sent_at, m.id AS message_id, u.id AS user_id,
                           CASE WHEN b.blocker_id IS NULL THEN u.username ELSE '' END AS username,
                           CASE WHEN b.blocker_id IS NULL THEN u.name ELSE '' END AS person_name,
                           ${['company', 'job_title', 'college'].map((c) => unlessBlocked(c, "''")).join(', ')},
                           ${unlessBlocked('avatar_version', 0)}
                    FROM attachments a
                    JOIN messages m ON m.attachment_id = a.id
                    JOIN users u ON u.id = a.recipient_id
                    LEFT JOIN blocks b ON b.blocker_id = a.recipient_id AND b.blocked_id = a.uploader_id
                    WHERE a.uploader_id = ? AND a.sent_at IS NOT NULL
                    ORDER BY a.sent_at DESC, a.id DESC`,
              args: [me],
            },
            {
              sql: 'SELECT coalesce(sum(size), 0) AS n FROM attachments WHERE uploader_id = ? AND (sent_at IS NOT NULL OR created_at >= ?)',
              args: [me, staleBefore],
            },
          ],
          'read',
        )
        return {
          files: files.rows.map((r) => ({
            attachmentId: Number(r.id),
            messageId: Number(r.message_id),
            name: String(r.name),
            type: String(r.type),
            size: Number(r.size),
            sentAt: String(r.sent_at),
            to: { userId: Number(r.user_id), username: String(r.username ?? ''), name: String(r.person_name ?? ''), ...detailsOf(r) },
          })),
          used: Number(usage.rows[0].n),
        }
      }),

    /**
     * Delete, for both people, your own message that holds this file you sent: text and file erased, a
     * tombstone left. Works whether or not you can still see it (hidden, cleared, blocked), so you can always
     * free your space. The message's id, or null if no message of yours holds that file.
     */
    deleteSentFile: (me, attachmentId, at) =>
      run(async () => {
        const holder = 'SELECT 1 FROM messages WHERE attachment_id = ? AND sender_id = ? AND deleted_at IS NULL'
        const [, , updated] = await client.batch(
          [
            { sql: `DELETE FROM attachment_parts WHERE attachment_id = ? AND EXISTS (${holder})`, args: [attachmentId, attachmentId, me] },
            { sql: `DELETE FROM attachments WHERE id = ? AND uploader_id = ? AND EXISTS (${holder})`, args: [attachmentId, me, attachmentId, me] },
            {
              sql: `UPDATE messages SET body = '', enc = 0, deleted_at = ?, edited_at = NULL, attachment_id = NULL, version = ${NEXT_VERSION}
                    WHERE attachment_id = ? AND sender_id = ? AND deleted_at IS NULL RETURNING id`,
              args: [at, attachmentId, me],
            },
          ],
          'write',
        )
        return updated.rows[0] ? Number(updated.rows[0].id) : null
      }),

    /**
     * One piece of a file in a message between me and other, if me can still see that message (not deleted,
     * not cleared or hidden on their side) and the file was uploaded by that message's sender for its
     * recipient, decrypted with `box`: { data }, or { unverified: true } when the piece fails verification
     * (changed, or from another file or position) or the message holding the file does (its text is sealed
     * with the file's id, so a message given another file fails). null otherwise.
     */
    readAttachmentPart: (me, other, id, part, box) =>
      run(async () => {
        const r = await one(
          `SELECT p.data AS piece, p.enc AS piece_enc, m.id, m.sender_id, m.recipient_id, m.created_at, m.body, m.enc, m.attachment_id
           FROM attachment_parts p
           JOIN attachments a ON a.id = p.attachment_id
           JOIN messages m ON m.attachment_id = a.id AND m.sender_id = a.uploader_id AND m.recipient_id = a.recipient_id
           WHERE p.attachment_id = ? AND p.part = ? AND m.deleted_at IS NULL AND ${PAIR} AND ${VISIBLE}`,
          [id, part, ...pairArgs(me, other), ...visibleArgs(me, other)],
        )
        if (!r) return null
        const { legacy } = await upgradeState(box)
        if (messageText(r, box, legacy) === null) return { unverified: true }
        const piece = { attachmentId: id, uploaderId: Number(r.sender_id), recipientId: Number(r.recipient_id), part }
        const data = pieceBytes(box, legacy, piece, r.piece, r.piece_enc)
        return data ? { data } : { unverified: true }
      }),

    /**
     * The conversation between me and other, as me sees it (texts decrypted with `box`): the newest `limit`
     * messages, older ones (before an id), or what is new or changed since a version (for polling):
     * messages in version order, at most CHANGES_PAGE of them (more: true when there are further ones), and
     * `hidden`, the ids of the messages me hid ("delete for me") in that span. Marks the ones they sent me
     * as read.
     * { messages, hasMore, more, hidden, seenUpTo (the last of mine they've read), version (where the next
     *   ?since= poll starts), clearedUpTo, canMessage, history (whether they ever had any messages at all) }
     */
    readConversation: (me, other, { box, since = null, after = null, before = null, at, limit = 50 }) =>
      run(async () => {
        const { legacy } = await upgradeState(box)
        const from = `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGES_FROM} WHERE ${PAIR} AND ${VISIBLE}`
        const base = [...pairArgs(me, other), ...visibleArgs(me, other)]
        let select
        // Changes come in version order, so a page can stop exactly after its last one.
        if (since != null) select = { sql: `${from} AND m.version > ? ORDER BY m.version LIMIT ${CHANGES_PAGE + 1}`, args: [...base, since] }
        else if (after != null) select = { sql: `${from} AND m.id > ? ORDER BY m.id LIMIT 500`, args: [...base, after] }
        else if (before != null) select = { sql: `${from} AND m.id < ? ORDER BY m.id DESC LIMIT ?`, args: [...base, before, limit + 1] }
        else select = { sql: `${from} ORDER BY m.id DESC LIMIT ?`, args: [...base, limit + 1] }
        // Only this chat's hides, straight from (user_id, other_id, version): my hides in other chats are
        // never read, however many there are.
        const hides = {
          sql: 'SELECT message_id, version FROM message_hides WHERE user_id = ? AND other_id = ? AND version > ?',
          args: [me, other, since],
        }
        const [, found, seen, cursor, hid] = await client.batch(
          [
            { sql: 'UPDATE messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL', args: [at, me, other] },
            select,
            { sql: 'SELECT max(id) AS id FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NOT NULL', args: [me, other] },
            {
              // The newest change here: each direction's newest version straight from its index (one OR'd
              // max would read the whole conversation), and my own newest "delete for me" in this chat.
              sql: `SELECT max(coalesce((SELECT max(version) FROM messages WHERE sender_id = ? AND recipient_id = ?), 0),
                               coalesce((SELECT max(version) FROM messages WHERE sender_id = ? AND recipient_id = ?), 0),
                               coalesce((SELECT max(version) FROM message_hides WHERE user_id = ? AND other_id = ?), 0)) AS version,
                           coalesce((SELECT up_to FROM chat_clears WHERE user_id = ? AND other_id = ?), 0) AS cleared,
                           ${CAN_MESSAGE} AS can_message,
                           (EXISTS (SELECT 1 FROM messages WHERE sender_id = ? AND recipient_id = ?)
                            OR EXISTS (SELECT 1 FROM messages WHERE sender_id = ? AND recipient_id = ?)) AS history`,
              args: [me, other, other, me, me, other, me, other, ...canMessageArgs(me, other), ...pairArgs(me, other)],
            },
            ...(since == null ? [] : [hides]),
          ],
          'write',
        )
        let messages = found.rows.map(toMessage(me, box, legacy))
        let version = Number(cursor.rows[0].version)
        let hasMore = false
        let more = false
        if (since != null && messages.length > CHANGES_PAGE) {
          messages = messages.slice(0, CHANGES_PAGE)
          version = messages.at(-1).version // versions are unique, so the next page starts right after this one
          more = true
        } else if (since == null && after == null) {
          hasMore = messages.length > limit
          messages = messages.slice(0, limit).reverse()
        }
        return {
          messages,
          hasMore,
          more,
          hidden: (hid?.rows ?? []).filter((r) => Number(r.version) <= version).map((r) => Number(r.message_id)),
          seenUpTo: seen.rows[0]?.id == null ? null : Number(seen.rows[0].id),
          version,
          clearedUpTo: Number(cursor.rows[0].cleared),
          canMessage: Number(cursor.rows[0].can_message) === 1,
          history: Number(cursor.rows[0].history) === 1,
        }
      }),

    /**
     * Change the text of your own message, if it was sent at or after `notBefore` and you may still
     * message them. The new text is encrypted with `box`, bound to the same row, people, time and file as
     * before. { result: 'ok', message } or { result: 'missing' | 'deleted' | 'late' | 'cannot' }.
     */
    editMessage: (me, other, id, body, at, notBefore, box) =>
      run(async () => {
        const current = await one(`SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGES_FROM} WHERE m.id = ? AND m.sender_id = ? AND m.recipient_id = ?`, [id, me, other])
        if (!current) return { result: 'missing' }
        if (current.deleted_at != null) return { result: 'deleted' }
        if (String(current.created_at) < notBefore) return { result: 'late' }
        const { legacy } = await upgradeState(box)
        if (messageText(current, box, legacy) === body) return { result: 'ok', message: toMessage(me, box, legacy)(current) }
        // The same conditions again in the update itself, so nothing can slip in between; and the row must
        // still be the one the text is sealed for (its time and file).
        const { rows } = await client.execute({
          sql: `UPDATE messages SET body = ?, enc = 1, edited_at = ?, version = ${NEXT_VERSION}
                WHERE id = ? AND sender_id = ? AND recipient_id = ? AND created_at = ? AND attachment_id IS ?
                  AND deleted_at IS NULL AND created_at >= ? AND ${CAN_MESSAGE}
                RETURNING ${RETURNED_COLUMNS}`,
          args: [box.sealText(sealedAs(current), body), at, id, me, other, current.created_at, current.attachment_id, notBefore, ...canMessageArgs(me, other)],
        })
        if (!rows[0]) return { result: 'cannot' }
        return { result: 'ok', message: toMessage(me, box, legacy)(await one(`SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGES_FROM} WHERE m.id = ?`, [id])) }
      }),

    /** Delete your own message for both of you: its text and file are erased. { result: 'ok', message } | 'not-yours' | 'missing'. */
    deleteMessage: (me, other, id, at) =>
      run(async () => {
        const mine = 'SELECT attachment_id FROM messages WHERE id = ? AND sender_id = ? AND recipient_id = ? AND deleted_at IS NULL'
        const [, , updated] = await client.batch(
          [
            { sql: `DELETE FROM attachment_parts WHERE attachment_id = (${mine})`, args: [id, me, other] },
            { sql: `DELETE FROM attachments WHERE id = (${mine})`, args: [id, me, other] },
            {
              sql: `UPDATE messages SET body = '', enc = 0, deleted_at = ?, edited_at = NULL, attachment_id = NULL, version = ${NEXT_VERSION}
                    WHERE id = ? AND sender_id = ? AND recipient_id = ? AND deleted_at IS NULL
                    RETURNING ${RETURNED_COLUMNS}`,
              args: [at, id, me, other],
            },
          ],
          'write',
        )
        if (updated.rows[0]) return { result: 'ok', message: toMessage(me)(updated.rows[0]) }
        const existing = await one(`SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGES_FROM} WHERE m.id = ? AND ${PAIR}`, [id, ...pairArgs(me, other)])
        if (!existing) return { result: 'missing' }
        if (Number(existing.sender_id) !== me) return { result: 'not-yours' }
        return { result: 'ok', message: toMessage(me)(existing) } // already deleted
      }),

    /**
     * Hide one message from `me` only ("delete for me"). The hide gets a version, so me's other tabs and
     * devices learn of it when they poll (the other person never does). If the other person can't see the
     * message either, its file is deleted. False if there is no such message between them.
     */
    hideMessage: (me, other, id, at) =>
      run(async () => {
        if (!(await one(`SELECT 1 AS ok FROM messages m WHERE m.id = ? AND ${PAIR}`, [id, ...pairArgs(me, other)]))) return false
        await client.batch(
          [
            {
              sql: `INSERT INTO message_hides (user_id, message_id, other_id, version) VALUES (?, ?, ?, ${NEXT_VERSION}) ON CONFLICT DO NOTHING`,
              args: [me, id, other],
            },
            { sql: 'UPDATE messages SET read_at = ? WHERE id = ? AND recipient_id = ? AND read_at IS NULL', args: [at, id, me] },
            ...dropUnseenFiles('m.id = ?', [id]),
          ],
          'write',
        )
        return true
      }),

    /**
     * Clear the conversation on `me`'s side only: everything up to now disappears for them, and the files
     * in it that the other person can't see either are deleted. Returns the last cleared id.
     */
    clearChat: (me, other, at) =>
      run(async () => {
        const [, , cleared] = await client.batch(
          [
            {
              sql: `INSERT INTO chat_clears (user_id, other_id, up_to)
                    SELECT ?, ?, coalesce(max(m.id), 0) FROM messages m WHERE ${PAIR}
                    ON CONFLICT (user_id, other_id) DO UPDATE SET up_to = max(chat_clears.up_to, excluded.up_to)`,
              args: [me, other, ...pairArgs(me, other)],
            },
            { sql: 'UPDATE messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL', args: [at, me, other] },
            { sql: 'SELECT up_to FROM chat_clears WHERE user_id = ? AND other_id = ?', args: [me, other] },
            ...dropUnseenFiles(PAIR, pairArgs(me, other)),
          ],
          'write',
        )
        return Number(cleared.rows[0]?.up_to ?? 0)
      }),

    /**
     * Everyone `me` can message, plus anyone they still have messages with (that they can see); never
     * anyone blocked either way. [{ userId, username, name, ...details, presence, canMessage, unread,
     * last: { body, at, fromMe, deleted, file, unverified? } | null }], newest conversation first. Previews
     * are decrypted with `box`; online status is judged at `now`.
     */
    listChats: (me, { box, now }) =>
      run(async () => {
        // The same visibility rule as VISIBLE, written for the person u in this query.
        const visibleToMe = `m.id > coalesce((SELECT up_to FROM chat_clears cc WHERE cc.user_id = :me AND cc.other_id = u.id), 0)
                 AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = :me AND h.message_id = m.id)`
        const { rows } = await client.execute({
          sql: `WITH partners AS (
                   SELECT owner_id AS other FROM connections WHERE viewer_id = :me AND status = 'accepted'
                   UNION SELECT viewer_id FROM connections WHERE owner_id = :me AND status = 'accepted'
                   UNION SELECT recipient_id FROM messages WHERE sender_id = :me
                   UNION SELECT sender_id FROM messages WHERE recipient_id = :me
                 )
                 SELECT u.id, u.username, u.name, ${DETAIL_COLUMNS}, ${PRESENCE_COLUMNS},
                        EXISTS (SELECT 1 FROM connections c WHERE c.status = 'accepted'
                                  AND ((c.viewer_id = :me AND c.owner_id = u.id) OR (c.viewer_id = u.id AND c.owner_id = :me))) AS connected,
                        (SELECT count(*) FROM messages m WHERE m.sender_id = u.id AND m.recipient_id = :me
                           AND m.read_at IS NULL AND m.deleted_at IS NULL AND ${visibleToMe}) AS unread,
                        lm.id AS last_id, lm.body AS last_body, lm.enc AS last_enc, lm.created_at AS last_at, lm.sender_id AS last_sender,
                        lm.recipient_id AS last_recipient, lm.attachment_id AS last_attachment, lm.deleted_at AS last_deleted,
                        la.name AS last_file_name, la.type AS last_file_type
                 FROM partners p
                 JOIN users u ON u.id = p.other
                 LEFT JOIN messages lm ON lm.id = (SELECT max(m.id) FROM messages m
                                                   WHERE ((m.sender_id = :me AND m.recipient_id = u.id) OR (m.sender_id = u.id AND m.recipient_id = :me))
                                                     AND ${visibleToMe})
                 LEFT JOIN attachments la ON la.id = lm.attachment_id AND la.uploader_id = lm.sender_id AND la.recipient_id = lm.recipient_id
                 WHERE u.id <> :me AND u.username IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = :me AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = :me))`,
          args: { me },
        })
        const { legacy } = await upgradeState(box)
        const preview = (r) => {
          const last = {
            id: r.last_id, body: r.last_body, enc: r.last_enc, sender_id: r.last_sender, recipient_id: r.last_recipient,
            created_at: r.last_at, attachment_id: r.last_attachment,
          }
          const text = r.last_deleted == null ? messageText(last, box, legacy) : ''
          return {
            body: [...(text ?? '')].slice(0, PREVIEW_MAX).join(''),
            ...(text === null && { unverified: true }),
            at: String(r.last_at),
            fromMe: Number(r.last_sender) === me,
            deleted: r.last_deleted != null,
            file: r.last_file_name == null || text === null ? null : { name: String(r.last_file_name), type: String(r.last_file_type) },
          }
        }
        const chats = rows
          .map((r) => ({
            userId: Number(r.id),
            username: String(r.username),
            name: String(r.name ?? ''),
            ...detailsOf(r),
            presence: presenceOf(r, now),
            canMessage: Number(r.connected) === 1,
            unread: Number(r.unread),
            last: r.last_at == null ? null : preview(r),
          }))
          // A conversation you cleared with someone you can't message any more has nothing left to show.
          .filter((c) => c.canMessage || c.last)
        // Newest conversation first; people you haven't messaged yet after them, by name.
        const label = (c) => (c.name || c.username).toLocaleLowerCase()
        return chats.sort((a, b) => (b.last?.at ?? '').localeCompare(a.last?.at ?? '') || label(a).localeCompare(label(b)))
      }),

    /** Messages waiting for `me` to read: not deleted, not hidden or cleared, from anyone not blocked either way. */
    unreadMessages: (me) =>
      run(async () =>
        Number(
          (
            await one(
              `SELECT count(*) AS n FROM messages m WHERE m.recipient_id = ? AND m.read_at IS NULL AND m.deleted_at IS NULL
                 AND m.id > coalesce((SELECT up_to FROM chat_clears c WHERE c.user_id = m.recipient_id AND c.other_id = m.sender_id), 0)
                 AND NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.user_id = m.recipient_id AND h.message_id = m.id)
                 AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = m.recipient_id AND b.blocked_id = m.sender_id)
                                                        OR (b.blocker_id = m.sender_id AND b.blocked_id = m.recipient_id))`,
              [me],
            )
          ).n,
        ),
      ),

    /**
     * Which rows from before encryption may still be stored unencrypted: { legacy, waiting } (see the
     * function of the same name above). Read again on every call until it can't change any more.
     */
    upgradeState: (box) => run(() => upgradeState(box)),

    /**
     * The upgrade's first step, as the app starts (quick): migration 10's note becomes the upgrade record,
     * signed with `box` (whose pepper must be proven right: a record signed with a wrong one would turn out
     * broken once the right one is back, and the old messages with it). The note is only believed while
     * nothing in the database is encrypted yet, so it is the migration's own: once anything is encrypted, a
     * note can only have been planted (and replacing a deleted record with it would let the upgrade encrypt
     * forgeries). A note saying there was nothing before encryption is just dropped, and needs no box: a
     * database file on this computer is compacted all the same, so nothing deleted before the upgrade stays
     * readable in its free space. Returns upgradeState(box).
     */
    prepareUpgrade: (box) =>
      run(async () => {
        const [recordRow, noteRow] = await Promise.all([metaValue(UPGRADE_RECORD), metaValue(UPGRADE_NOTE)])
        if (recordRow == null && noteRow != null) {
          const note = readUpgradeNote(String(noteRow))
          if (!note || note.messages + note.attachments === 0) {
            const dropped = await client.execute({ sql: 'DELETE FROM meta WHERE key = ? AND value = ?', args: [UPGRADE_NOTE, noteRow] })
            if (dropped.rowsAffected === 1 && !remote) await client.execute('VACUUM')
          } else if (box) {
            const record = signUpgradeRecord(box, { ...note, since: new Date().toISOString(), done: false })
            const [created] = await client.batch(
              [
                {
                  sql: `INSERT INTO meta (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = ?)
                          AND (SELECT value FROM meta WHERE key = ?) = ?
                          AND NOT EXISTS (SELECT 1 FROM messages WHERE enc = 1) AND NOT EXISTS (SELECT 1 FROM attachment_parts WHERE enc = 1)`,
                  args: [UPGRADE_RECORD, record, UPGRADE_RECORD, UPGRADE_NOTE, noteRow],
                },
                { sql: 'DELETE FROM meta WHERE key = ?', args: [UPGRADE_NOTE] }, // used up, or not to be believed
              ],
              'write',
            )
            if (created.rowsAffected === 0 && (await metaValue(UPGRADE_RECORD)) == null) {
              console.error('Ignored a note in the database about messages stored before encryption: messages are encrypted already, so it was not written by the upgrade.')
            }
          }
        }
        return upgradeState(box)
      }),

    /**
     * The rest of the upgrade, in the background: encrypt, with `box`, the messages (empty file captions too)
     * and file pieces stored unencrypted before encryption existed (only those the upgrade record covers),
     * then mark the record done, so nothing unencrypted is accepted any more. Safe with two instances at once:
     * a row is only written while it is still unencrypted and unchanged. On a file on this computer the run
     * that finishes compacts the file (VACUUM), whatever it encrypted: deleted text and files also linger in
     * its free space. Returns how many messages and pieces this run encrypted; null if there was nothing to do.
     */
    encryptStoredData: (box, { batch = 100 } = {}) =>
      run(async () => {
        const stored = await metaValue(UPGRADE_RECORD)
        const record = stored == null ? null : readUpgradeRecord(box, String(stored))
        if (!record || record.done) return null
        if (upgradeExpired(record)) {
          warnOnce('The upgrade of the messages stored before encryption did not finish in time; those still unencrypted are not accepted.')
          return null
        }
        const counts = { messages: await encryptOldMessages(box, record.messages, batch), parts: await encryptOldParts(box, record.attachments) }
        const left = await one(
          `SELECT EXISTS (SELECT 1 FROM messages WHERE id <= ? AND enc = 0 AND deleted_at IS NULL) AS texts,
                  EXISTS (SELECT 1 FROM attachment_parts WHERE attachment_id <= ? AND enc = 0) AS pieces`,
          [record.messages, record.attachments],
        )
        // One of them changed meanwhile (an older version still running during a deploy edited it): next start.
        if (Number(left.texts) || Number(left.pieces)) return counts
        const done = await client.execute({
          sql: 'UPDATE meta SET value = ? WHERE key = ? AND value = ?',
          args: [signUpgradeRecord(box, { ...record, done: true }), UPGRADE_RECORD, stored],
        })
        upgradeSeen = { box, state: UPGRADED }
        if (done.rowsAffected === 1 && !remote) await client.execute('VACUUM')
        return counts
      }),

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
