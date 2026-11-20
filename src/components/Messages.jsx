import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  ATTACHMENT_ACCEPT,
  EDIT_WINDOW_MINUTES,
  MESSAGE_MAX,
  attachmentProblem,
  attachmentType,
  canEditMessage,
  cleanFileName,
  cleanMessage,
  formatBytes,
  isEmojiOnly,
  isImageType,
  messageProblem,
} from '../lib/chat.js'
import { cls } from '../lib/format.js'
import { EmojiPicker } from './EmojiPicker.jsx'
import { Icon } from './Icon.jsx'
import { Modal } from './Modal.jsx'
import { MoreMenu, displayName, plural } from './Person.jsx'
import { AvatarWithPresence, PresenceText } from './Presence.jsx'
import { at } from './Username.jsx'
import './Messages.css'

/*
 * Messages between two people while one of them follows the other. There are no live connections on
 * Vercel, so the page asks for news: the open conversation every few seconds (new, edited and deleted
 * messages since the last version it has), the list less often, the navigation badge least often,
 * and only while the tab is visible.
 */
const CHAT_POLL_MS = 4000
const LIST_POLL_MS = 15000
const BADGE_POLL_MS = 30000

const isVisible = () => document.visibilityState === 'visible'

/** Calls fn every `ms` while the tab is visible, and as soon as it becomes visible again. */
function usePolling(fn, ms) {
  const latest = useRef(fn)
  latest.current = fn
  useEffect(() => {
    const timer = setInterval(() => isVisible() && latest.current(), ms)
    const onVisible = () => isVisible() && latest.current()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ms])
}

/** The number of unread messages, for the navigation badge. set() takes a fresher count from the list. */
export function useUnreadMessages(api) {
  const [unread, setUnread] = useState(0)
  const refresh = useCallback(async () => {
    try {
      const res = await api('/api/chats/unread')
      setUnread(Math.max(0, Number(res?.unread) || 0))
    } catch {
      // keep the last count; the next poll tries again
    }
  }, [api])
  useEffect(() => {
    refresh()
  }, [refresh])
  usePolling(refresh, BADGE_POLL_MS)
  return { unread, refresh, set: setUnread }
}

// ---------- dates and times ----------
const sameDay = (a, b) => a.toDateString() === b.toDateString()
const clock = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/** For the list: "14:05" today, "12 Nov" this year, "12 Nov 2025" before. */
function shortWhen(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  if (sameDay(d, now)) return clock(d)
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) })
}

/** The line between days in a conversation. */
function dayHeading(d) {
  const now = new Date()
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(d, now)) return 'Today'
  if (sameDay(d, yesterday)) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) })
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim()

// The server keeps every message's text and file encrypted, and refuses to pass on what fails its
// integrity check (changed or moved in the database): the text then comes as '' with unverified: true,
// and a piece of the file as a 409.
const UNVERIFIED_MESSAGE = "This message couldn't be verified"
const UNVERIFIED_FILE = "This file couldn't be verified."
/** Why a file couldn't be fetched: { text, unverified }. */
const fileProblem = (err) => (err?.status === 409 ? { text: UNVERIFIED_FILE, unverified: true } : { text: err.message, unverified: false })

const NONE = new Set()

/**
 * Puts fetched messages into the list, in order: new ones added, changed ones (edited, deleted)
 * replaced, unless the list already has that version or a newer one (replies can arrive out of order).
 * Leaves out what was cleared and what you hid ("delete for me"). The same list if nothing changed.
 */
function upsertMessages(list, incoming, clearedUpTo = 0, hidden = NONE) {
  const byId = new Map(list.map((m) => [m.id, m]))
  let changed = false
  for (const m of incoming) {
    const old = byId.get(m.id)
    if (old && old.version >= m.version) continue
    byId.set(m.id, m)
    changed = true
  }
  const kept = [...byId.values()].filter((m) => m.id > clearedUpTo && !hidden.has(m.id))
  if (!changed && kept.length === list.length) return list
  return kept.sort((a, b) => a.id - b.id)
}

/** What is left of the box's text once `sent` went out: what was typed after it, or all of it if it was changed. */
const leftOver = (text, sent) => (text === sent ? '' : text.startsWith(sent) ? text.slice(sent.length).trimStart() : text)

// ---------- files ----------
// Files are fetched in pieces and put together in the browser, once per tab (kept as object URLs).
const fileCache = new Map() // "me:them:attachmentId" -> Promise<object URL>

function attachmentUrl(api, me, them, attachment) {
  const key = `${me}:${them}:${attachment.id}`
  if (!fileCache.has(key)) {
    const loading = (async () => {
      const pieces = []
      for (let i = 0; i < attachment.parts; i++) {
        pieces.push(await api(`/api/chats/${encodeURIComponent(them)}/attachments/${attachment.id}/parts/${i}`, { binary: true }))
      }
      return URL.createObjectURL(new Blob(pieces, { type: attachment.type }))
    })()
    loading.catch(() => fileCache.delete(key)) // try again next time
    fileCache.set(key, loading)
  }
  return fileCache.get(key)
}

async function downloadAttachment(api, me, them, attachment) {
  const url = await attachmentUrl(api, me, them, attachment)
  const link = document.createElement('a')
  link.href = url
  link.download = attachment.name
  document.body.append(link)
  link.click()
  link.remove()
}

/** Sends a file in pieces; returns its attachment id. onStart(id) as soon as the upload exists; onProgress(0..1). */
async function uploadAttachment(api, them, file, type, { onStart, onProgress }) {
  const start = await api(`/api/chats/${encodeURIComponent(them)}/attachments`, {
    method: 'POST',
    body: { name: file.name, type, size: file.size },
  })
  onStart(start.attachmentId)
  for (let i = 0; i < start.parts; i++) {
    const piece = file.slice(i * start.partSize, (i + 1) * start.partSize)
    await api(`/api/chats/${encodeURIComponent(them)}/attachments/${start.attachmentId}/parts/${i}`, { method: 'PUT', raw: piece })
    onProgress((i + 1) / start.parts)
  }
  return start.attachmentId
}

/**
 * The Messages page: everyone you can message (and anyone you have messages with) on one side, the
 * open conversation on the other. On a phone, one at a time.
 *   me: your user id; chatWith: the open conversation's user id, or null; onChatWith(id | null).
 */
export function MessagesPage({ api, me, chatWith, onChatWith, onOpenPerson, onUnread }) {
  const [chats, setChats] = useState(null) // [{ userId, username, name, canMessage, unread, last }]
  const [error, setError] = useState('')
  const [usage, setUsage] = useState(null) // { used, quota }: bytes of your files counted against your space
  const [filesOpen, setFilesOpen] = useState(false)
  const headingId = useId()
  const latest = useRef(0)

  const loadUsage = useCallback(async () => {
    try {
      setUsage(readUsage(await api('/api/chats/files')))
    } catch {
      // keep what is shown; the next change tries again
    }
  }, [api])

  useEffect(() => {
    loadUsage()
  }, [loadUsage])

  const loadChats = useCallback(async () => {
    const request = ++latest.current
    try {
      const res = await api('/api/chats')
      if (request !== latest.current) return // a newer load is on its way
      setChats(Array.isArray(res?.chats) ? res.chats : [])
      setError('')
      onUnread?.(Math.max(0, Number(res?.unread) || 0))
    } catch (err) {
      if (request !== latest.current) return
      setError(err.message)
    }
  }, [api, onUnread])

  useEffect(() => {
    loadChats()
  }, [loadChats])
  usePolling(loadChats, LIST_POLL_MS)

  const summary = chatWith ? chats?.find((c) => c.userId === chatWith) : null

  return (
    <section className={cls('card chat-page', chatWith && 'chat-open')} aria-labelledby={headingId}>
      <div className="chat-list-pane">
        <h1 id={headingId} className="page-title chat-title" tabIndex={-1}>
          Messages
        </h1>
        {error && (
          <div className="alert alert-error chat-status" role="alert">
            <span>Couldn't load your conversations: {error}</span>{' '}
            <button type="button" className="link-btn" onClick={loadChats}>
              Try again
            </button>
          </div>
        )}
        {!chats ? (
          !error && (
            <p className="muted chat-status" role="status">
              Loading…
            </p>
          )
        ) : chats.length === 0 ? (
          <p className="muted chat-status">
            Once you follow someone, or someone follows you (and the request is accepted), you can message each other here.
          </p>
        ) : (
          <ul className="chat-list" aria-label="Conversations">
            {chats.map((c) => (
              <ChatItem key={c.userId} chat={c} current={c.userId === chatWith} onOpen={() => onChatWith(c.userId)} />
            ))}
          </ul>
        )}
        {chats && (chats.length > 0 || usage?.used > 0) && (
          <button type="button" className="chat-files-entry" onClick={() => setFilesOpen(true)}>
            <Icon name="file" size={18} />
            <span className="chat-files-entry-text">
              <span className="chat-files-entry-title">Files you've sent</span>
              {usage && <span className="muted">{usageText(usage)}</span>}
            </span>
          </button>
        )}
      </div>
      <div className="chat-thread-pane">
        {chatWith ? (
          <Conversation
            key={chatWith}
            api={api}
            me={me}
            userId={chatWith}
            summary={summary}
            onBack={() => onChatWith(null)}
            onOpenPerson={onOpenPerson}
            onActivity={loadChats}
            onFilesChanged={loadUsage}
            onManageFiles={() => setFilesOpen(true)}
          />
        ) : (
          <p className="chat-placeholder">
            <Icon name="chat" size={28} />
            <span>Choose a conversation to read and send messages.</span>
          </p>
        )}
      </div>
      {filesOpen && <SentFiles api={api} onClose={() => setFilesOpen(false)} onUsage={setUsage} onDeleted={loadChats} />}
    </section>
  )
}

// ---------- your files ----------
/** { used, quota } from a reply of GET /api/chats/files, or null if it doesn't have them. */
function readUsage(res) {
  const used = Number(res?.used)
  const quota = Number(res?.quota)
  return Number.isFinite(used) && used >= 0 && quota > 0 ? { used, quota } : null
}

const megabytes = (n) => (n > 0 ? formatBytes(n) : '0 MB')
const usageText = ({ used, quota }) => `${megabytes(used)} of ${megabytes(quota)} used`
/** Who a file went to, or '' when the server doesn't say (they blocked you). */
const recipient = (f) => (f.to ? displayName(f.to) : '')

/**
 * Every file you've sent that still exists, newest first, to free up space: they count until you
 * delete them for everyone, even in chats you cleared or messages you deleted just for yourself.
 */
function SentFiles({ api, onClose, onUsage, onDeleted }) {
  const [list, setList] = useState(null) // { files, used, quota }
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(null) // the attachment id being deleted

  const load = useCallback(async () => {
    setError('')
    try {
      const res = await api('/api/chats/files')
      setList({ files: Array.isArray(res?.files) ? res.files : [], used: Number(res?.used) || 0, quota: Number(res?.quota) || 0 })
      onUsage(readUsage(res))
    } catch (err) {
      setError(err.message)
    }
  }, [api, onUsage])

  useEffect(() => {
    load()
  }, [load])

  async function remove(f) {
    const to = recipient(f) || 'They'
    if (!window.confirm(`Delete "${f.name}" for everyone? ${to} won't be able to open it any more, and the message it came with is deleted too.`)) return
    setDeleting(f.attachmentId)
    setError('')
    try {
      await api(`/api/chats/files/${encodeURIComponent(f.attachmentId)}`, { method: 'DELETE' })
      const next = { ...list, files: list.files.filter((x) => x.attachmentId !== f.attachmentId), used: Math.max(0, list.used - (Number(f.size) || 0)) }
      setList(next)
      onUsage(readUsage(next))
      onDeleted?.() // the conversation list may show that message
    } catch (err) {
      setError(err.message)
      if (err.status === 404) load() // already gone: show what there is now
    } finally {
      setDeleting(null)
    }
  }

  // Space taken by uploads that never became a message (they are freed within a day).
  const unfinished = list ? list.used - list.files.reduce((n, f) => n + (Number(f.size) || 0), 0) : 0
  return (
    <Modal
      title="Files you've sent"
      className="chat-files"
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          Close
        </button>
      }
    >
      {error && (
        <div className="alert alert-error" role="alert">
          {error}{' '}
          {!list && (
            <button type="button" className="link-btn" onClick={load}>
              Try again
            </button>
          )}
        </div>
      )}
      {!list ? (
        !error && (
          <p className="muted" role="status">
            Loading…
          </p>
        )
      ) : (
        <>
          <div className="chat-usage">
            <p>
              <strong>{megabytes(list.used)}</strong> of {megabytes(list.quota)} used
            </p>
            <progress className="chat-usage-bar" value={Math.min(list.used, list.quota)} max={list.quota || 1} aria-label="Space used by your files" />
            <p className="muted">
              Files you send count against your space until you delete them for everyone, even after you clear the chat or delete the message just for
              yourself.
              {unfinished > 0 && ` ${formatBytes(unfinished)} is taken by uploads that didn't finish; it is freed within a day.`}
            </p>
          </div>
          {list.files.length === 0 ? (
            <p className="muted">You haven't sent any files.</p>
          ) : (
            <ul className="chat-files-list">
              {list.files.map((f) => (
                <li key={f.attachmentId} className="chat-files-item">
                  <Icon name="file" size={20} />
                  <span className="chat-files-text">
                    <span className="chat-files-name">{f.name}</span>
                    <span className="muted">
                      {formatBytes(Number(f.size) || 0)} · to {recipient(f) || 'someone'} · {shortWhen(f.sentAt)}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost-danger"
                    onClick={() => remove(f)}
                    disabled={deleting != null}
                    aria-label={`Delete for everyone: ${f.name}`}
                  >
                    {deleting === f.attachmentId ? 'Deleting…' : 'Delete for everyone'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Modal>
  )
}

/** What the list shows of the last message. */
function previewOf(last) {
  if (!last) return ''
  const you = last.fromMe ? 'You: ' : ''
  if (last.deleted) return last.fromMe ? 'You deleted a message' : 'Message deleted'
  if (last.unverified) return `${you}Message couldn't be verified`
  if (last.file && !last.body) return `${you}${isImageType(last.file.type) ? '📷 Photo' : `📎 ${last.file.name}`}`
  const text = oneLine(String(last.body ?? ''))
  return text ? `${you}${last.file ? '📎 ' : ''}${text}` : ''
}

function ChatItem({ chat: c, current, onOpen }) {
  const preview = c.last ? previewOf(c.last) : c.canMessage ? `Say hi to ${at(c.username)}` : ''
  return (
    <li>
      <button
        type="button"
        className={cls('chat-item', current && 'is-current', c.unread > 0 && 'is-unread')}
        aria-current={current ? 'true' : undefined}
        onClick={onOpen}
      >
        <AvatarWithPresence person={c} presence={c.presence} />
        <span className="chat-item-main">
          <span className="chat-item-top">
            <span className="chat-item-name">{displayName(c)}</span>
            {c.last && <span className="chat-item-time">{shortWhen(c.last.at)}</span>}
          </span>
          {c.name && <span className="chat-item-handle">{at(c.username)}</span>}
          {preview && <span className="chat-item-preview">{preview}</span>}
        </span>
        {c.unread > 0 && (
          <span className="count-badge">
            {c.unread > 99 ? '99+' : c.unread}
            <span className="sr-only"> {c.unread === 1 ? 'unread message' : 'unread messages'}</span>
          </span>
        )}
      </button>
    </li>
  )
}

// A poll fetches at most this many pages of changes in a row. A conversation further behind than that
// (a tab that slept through a long chat) starts again from its newest messages.
const CATCH_UP_PAGES = 5
// What a conversation shows of the person it is with (photo, online status...), from their entry in the list.
const PERSON_FIELDS = ['username', 'name', 'avatarVersion', 'company', 'jobTitle', 'college', 'presence']
const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]))
const WAIT_TO_ATTACH = 'Wait until your message is sent, then attach the next file.'

/**
 * One conversation: older messages on request, changes polled, and the box to write (or edit) in.
 * onFilesChanged(): your files may take up more or less space now. onManageFiles(): show your files.
 */
function Conversation({ api, me, userId, summary, onBack, onOpenPerson, onActivity, onFilesChanged, onManageFiles }) {
  // Who it is with, as the list knows them; each reply (every poll too) brings them fresh, online status included.
  const [person, setPerson] = useState(() => summary && { userId, ...pick(summary, PERSON_FIELDS) })
  const [messages, setMessages] = useState(null) // oldest first
  const [canMessage, setCanMessage] = useState(Boolean(summary?.canMessage))
  const [hasMore, setHasMoreState] = useState(false) // older messages still to load
  const [seenUpTo, setSeenUpTo] = useState(null) // the last of your messages they've read
  const [problem, setProblem] = useState(null) // { kind: 'missing' | 'blocked' | 'error', text }
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(null) // { id, before: the draft you had before editing }
  const [file, setFile] = useState(null) // { file, type, name, size, previewUrl }
  const [progress, setProgress] = useState(null) // upload progress 0..1
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [viewing, setViewing] = useState(null) // { url, attachment } an image shown large
  const [dragging, setDragging] = useState(false)
  const [, setTick] = useState(0) // re-render now and then, so "Edit" goes away after 10 minutes
  const logRef = useRef(null)
  const inputRef = useRef(null)
  const fileInputRef = useRef(null)
  const atBottom = useRef(true) // is the log scrolled to its end? (kept up to date as you scroll)
  const scrollDown = useRef(false) // go to the end at the next change: after loading, and after you send
  const newestShown = useRef(0) // the newest message id shown so far, to tell new messages from changes
  const keepPosition = useRef(null) // after loading older messages: { height, top } to keep your place
  const version = useRef(0) // the latest change this conversation has seen
  const clearedUpTo = useRef(0)
  const oldest = useRef(null) // the oldest message id fetched: "Show older messages" goes on from there
  const olderLeft = useRef(false) // hasMore, for replies that arrive before the next render
  const hidden = useRef(new Set()) // ids you hid ("delete for me"), here or elsewhere: never shown again
  const failedUploads = useRef(new Set()) // your uploads that weren't sent and aren't thrown away yet
  const quotaError = useRef('') // the "no space left for files" error, shown with "Manage your files"
  const editingRef = useRef(null) // `editing`, for replies that arrive after it changed
  const polling = useRef(false)
  const inputId = useId()
  editingRef.current = editing
  const who = person ? displayName(person) : 'them'

  const setHasMore = (value) => {
    olderLeft.current = value
    setHasMoreState(value)
  }
  /** The list with these messages put in, minus anything cleared or hidden. */
  const merge = (list, incoming) => upsertMessages(list || [], incoming, clearedUpTo.current, hidden.current)

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 30000)
    return () => clearInterval(timer)
  }, [])

  // A chosen image's preview is a temporary URL: let it go when the file is removed or sent.
  useEffect(() => () => file?.previewUrl && URL.revokeObjectURL(file.previewUrl), [file])

  /**
   * Best effort: throws away your uploads that failed (or whose message was refused), so they stop
   * counting against your space now instead of in a day. One that can't be reached yet is tried again
   * before the next file goes, when you remove the file, and when you leave the conversation.
   */
  const discardUploads = useCallback(async () => {
    const ids = [...failedUploads.current]
    if (!ids.length) return
    await Promise.all(
      ids.map((id) =>
        api(`/api/chats/${encodeURIComponent(userId)}/attachments/${id}`, { method: 'DELETE' }).then(
          () => failedUploads.current.delete(id),
          (err) => err.status === 404 && failedUploads.current.delete(id), // gone already (or sent after all)
        ),
      ),
    )
    onFilesChanged?.()
  }, [api, userId, onFilesChanged])

  useEffect(() => () => void discardUploads(), [discardUploads])

  const applyMeta = (res) => {
    if (res?.person) setPerson(res.person)
    setCanMessage(Boolean(res?.canMessage))
    setSeenUpTo(res?.seenUpTo ?? null)
    if (Number(res?.version) > version.current) version.current = Number(res.version)
    if (Number(res?.clearedUpTo) > clearedUpTo.current) clearedUpTo.current = Number(res.clearedUpTo)
  }

  const load = useCallback(async () => {
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}`)
      version.current = 0
      clearedUpTo.current = 0
      applyMeta(res)
      const fetched = Array.isArray(res?.messages) ? res.messages : []
      oldest.current = fetched.length ? Math.min(...fetched.map((m) => m.id)) : null
      scrollDown.current = true
      setMessages(upsertMessages([], fetched, clearedUpTo.current, hidden.current))
      setHasMore(Boolean(res?.hasMore))
      setProblem(null)
      onActivity?.() // they're read now: the list and the badge change
    } catch (err) {
      const gone = err.status === 404 // they don't exist for you now (they blocked you, or the account is gone)
      const blocked = err.status === 403 && Boolean(err.data?.blocked) // you blocked them (maybe in another tab)
      if (gone || blocked) {
        // Their online status is never shown across a block; and once they're gone for you, nor are their photo and headline.
        setPerson((p) => p && { ...p, presence: null, ...(gone && { avatarVersion: 0, company: '', jobTitle: '', college: '' }) })
        onActivity?.() // the list too: they leave it, or lose their dot
      }
      if (gone) setProblem({ kind: 'missing', text: "This conversation isn't available." })
      else if (blocked) setProblem({ kind: 'blocked', text: err.message })
      else setProblem({ kind: 'error', text: err.message })
    }
  }, [api, userId, onActivity])

  useEffect(() => {
    load()
  }, [load])

  /** Takes in one page of a poll: new and changed messages, and ones hidden or cleared elsewhere. True if some are theirs. */
  function takeChanges(res) {
    const before = clearedUpTo.current
    applyMeta(res)
    const hiddenNow = Array.isArray(res?.hidden) ? res.hidden.map(Number) : []
    for (const id of hiddenNow) hidden.current.add(id) // "delete for me" in another tab or on another device
    let incoming = Array.isArray(res?.messages) ? res.messages : []
    // While older messages are still to load, leave out changes to them: one put in out of place would
    // make "Show older messages" go on from there and skip the rest. It fetches them as they are now anyway.
    if (olderLeft.current && oldest.current != null) incoming = incoming.filter((m) => m.id >= oldest.current)
    const cleared = clearedUpTo.current !== before
    if (!incoming.length && !hiddenNow.length && !cleared) return false
    setMessages((list) => merge(list, incoming))
    if (cleared && oldest.current != null && clearedUpTo.current >= oldest.current - 1) setHasMore(false) // nothing older is left
    const editingId = editingRef.current?.id
    if (editingId != null && (hidden.current.has(editingId) || editingId <= clearedUpTo.current)) stopEditing()
    return incoming.some((m) => !m.fromMe)
  }

  async function poll() {
    if (polling.current || !messages || problem) return
    polling.current = true
    try {
      let theirs = false
      for (let page = 1; ; page++) {
        const res = await api(`/api/chats/${encodeURIComponent(userId)}?since=${version.current}`)
        theirs = takeChanges(res) || theirs
        // "more": that was a full page, so ask again at once, from the version it reached.
        if (!res?.more) break
        if (page === CATCH_UP_PAGES) return await load()
      }
      if (theirs) onActivity?.()
    } catch (err) {
      // Blocked, unblocked or deleted meanwhile: show what is true now.
      if (err.status === 404 || err.status === 403) load()
    } finally {
      polling.current = false
    }
  }
  usePolling(poll, CHAT_POLL_MS)

  async function loadOlder() {
    if (oldest.current == null) return
    setLoadingOlder(true)
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}?before=${oldest.current}`)
      const older = Array.isArray(res?.messages) ? res.messages : []
      if (older.length) oldest.current = Math.min(oldest.current, ...older.map((m) => m.id))
      // Keep your place, if anything is added above it.
      const el = logRef.current
      if (el && older.some((m) => m.id > clearedUpTo.current && !hidden.current.has(m.id))) {
        keepPosition.current = { height: el.scrollHeight, top: el.scrollTop }
      }
      setMessages((list) => merge(list, older))
      setHasMore(Boolean(res?.hasMore))
    } catch (err) {
      setSendError(err.message)
    } finally {
      setLoadingOlder(false)
    }
  }

  // Keep the view where it belongs after messages change: in place after older ones are added, at the
  // end after loading and after you send, and following new messages only while you're at the end.
  // Edits, deletions and changes further up never move it.
  useLayoutEffect(() => {
    const el = logRef.current
    const newest = messages?.length ? messages[messages.length - 1].id : 0
    const grew = newest > newestShown.current
    newestShown.current = newest
    if (!el) return
    if (keepPosition.current) {
      el.scrollTop = el.scrollHeight - keepPosition.current.height + keepPosition.current.top
      keepPosition.current = null
    } else if (scrollDown.current || (grew && atBottom.current)) {
      el.scrollTop = el.scrollHeight
    }
    scrollDown.current = false
  }, [messages])

  // ---------- writing ----------
  function chooseFile(chosen) {
    if (!chosen) return
    if (sending) return setSendError(WAIT_TO_ATTACH) // one at a time: a pasted or dropped file would replace the one on its way
    const type = attachmentType(chosen.name, chosen.type)
    const wrong = attachmentProblem({ type, size: chosen.size })
    if (wrong) return setSendError(wrong)
    setSendError('')
    setFile({ file: chosen, type, name: cleanFileName(chosen.name), size: chosen.size, previewUrl: isImageType(type) ? URL.createObjectURL(chosen) : null })
    inputRef.current?.focus()
  }

  /** Puts an emoji where the cursor is in the message box (keeping the box's selection). */
  function insertEmoji(emoji) {
    const el = inputRef.current
    const start = el?.selectionStart ?? draft.length
    const end = el?.selectionEnd ?? draft.length
    const next = draft.slice(0, start) + emoji + draft.slice(end)
    if (next.length > MESSAGE_MAX) return
    setDraft(next)
    setSendError('')
    requestAnimationFrame(() => el?.setSelectionRange(start + emoji.length, start + emoji.length))
  }

  async function send(event) {
    event?.preventDefault()
    if (editing) return saveEdit()
    // What goes out. You can go on typing (or start an edit) while a file uploads: that stays in the box.
    const sentDraft = draft
    const sentFile = file
    const body = cleanMessage(sentDraft)
    if (!sentFile) {
      const wrong = messageProblem(body)
      if (wrong) return setSendError(wrong)
    } else if ([...body].length > MESSAGE_MAX) {
      return setSendError(messageProblem(body))
    }
    setSending(true)
    setSendError('')
    let attachmentId = null // this attempt's upload, until it is sent
    try {
      if (sentFile) {
        await discardUploads() // an earlier attempt's first, so it doesn't count against your space as well
        setProgress(0)
        await uploadAttachment(api, userId, sentFile.file, sentFile.type, { onStart: (id) => (attachmentId = id), onProgress: setProgress })
      }
      const res = await api(`/api/chats/${encodeURIComponent(userId)}`, { method: 'POST', body: attachmentId ? { body, attachmentId } : { body } })
      const sentAttachment = attachmentId
      attachmentId = null
      scrollDown.current = true
      // Always a new list, so the view goes to the end even when a poll brought the message first.
      setMessages((list) => [...merge(list, res?.message ? [res.message] : [])])
      // Clear only what went out: text typed meanwhile stays, and so does an edit started meanwhile
      // (its Cancel then brings back only what wasn't sent).
      if (editingRef.current) setEditing((e) => e && { ...e, before: leftOver(e.before, sentDraft) })
      else setDraft((d) => leftOver(d, sentDraft))
      setFile((f) => (f === sentFile ? null : f))
      setSendError((e) => (e === WAIT_TO_ATTACH ? '' : e))
      if (sentAttachment) onFilesChanged?.()
      onActivity?.()
    } catch (err) {
      if (attachmentId != null) {
        // Not sent (a piece failed, or the message was refused): don't let it hold on to your space.
        failedUploads.current.add(attachmentId)
        discardUploads()
      }
      if (err.status === 413) {
        quotaError.current = err.message // offered with "Manage your files"
        onFilesChanged?.()
      }
      setSendError(err.message)
      if (err.data?.canMessage === false) setCanMessage(false)
      if (err.status === 404 && !sentFile) load()
      if (err.status === 403 && err.data?.blocked) load()
    } finally {
      setSending(false)
      setProgress(null)
      inputRef.current?.focus()
    }
  }

  function removeFile() {
    setFile(null)
    discardUploads() // anything a failed attempt with it left behind
  }

  function startEdit(m) {
    setEditing({ id: m.id, before: editing ? editing.before : draft })
    setDraft(m.body)
    setSendError('')
    requestAnimationFrame(() => {
      const el = inputRef.current
      el?.focus()
      el?.setSelectionRange(m.body.length, m.body.length)
    })
  }

  /** Back to what was in the box before editing. (Reads a ref: replies call it after `editing` changed.) */
  function stopEditing() {
    setDraft(editingRef.current?.before ?? '')
    setEditing(null)
  }

  function cancelEdit() {
    stopEditing()
    setSendError('')
    inputRef.current?.focus()
  }

  async function saveEdit() {
    const { id, before } = editing
    const body = cleanMessage(draft)
    const wrong = messageProblem(body)
    if (wrong) return setSendError(wrong)
    setSending(true)
    setSendError('')
    // Unless you went on to edit another message meanwhile, editing stops when the reply comes.
    const stillEditing = () => editingRef.current?.id === id
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}/messages/${id}`, { method: 'PATCH', body: { body } })
      setMessages((list) => merge(list, [res.message]))
      if (stillEditing()) {
        setDraft(before)
        setEditing(null)
      }
      onActivity?.()
    } catch (err) {
      if (err.data?.editable === false || err.status === 409 || err.status === 404) {
        // Too late (or gone): stop editing, but keep the words, so they can go out as a new message.
        if (stillEditing()) setEditing(null)
        setSendError(`${err.message} Your text is still in the box if you want to send it as a new message.`)
      } else {
        setSendError(err.message)
      }
      if (err.data?.canMessage === false) setCanMessage(false)
    } finally {
      setSending(false)
      inputRef.current?.focus()
    }
  }

  function onKeyDown(event) {
    // Enter sends; Shift+Enter starts a new line (and nothing happens while an IME is composing).
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (!sending && (draft.trim() || file)) send()
    } else if (event.key === 'Escape' && editing) {
      event.preventDefault()
      cancelEdit()
    }
  }

  function onPaste(event) {
    const pasted = [...(event.clipboardData?.files || [])][0]
    if (pasted && !editing) {
      event.preventDefault()
      chooseFile(pasted)
    }
  }

  // ---------- message actions ----------
  async function deleteForEveryone(m) {
    const question = `Delete this message for everyone? ${who} won't see it any more${m.attachment ? ', and the file is deleted too' : ''}.`
    if (!window.confirm(question)) return
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}/messages/${m.id}?for=everyone`, { method: 'DELETE' })
      setMessages((list) => merge(list, [res.message]))
      if (editingRef.current?.id === m.id) cancelEdit()
      if (m.attachment) onFilesChanged?.()
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
    }
  }

  async function deleteForMe(m) {
    if (!window.confirm(`Delete this message for you? ${who} will still have it.`)) return
    // Gone at once, and kept out of whatever arrives later: a poll already on its way may still have it.
    hidden.current.add(m.id)
    setMessages((list) => merge(list, []))
    try {
      await api(`/api/chats/${encodeURIComponent(userId)}/messages/${m.id}?for=me`, { method: 'DELETE' })
      if (editingRef.current?.id === m.id) cancelEdit()
      onActivity?.()
    } catch (err) {
      hidden.current.delete(m.id)
      setMessages((list) => merge(list, [m]))
      setSendError(err.message)
    }
  }

  async function clearChat() {
    if (!window.confirm(`Clear this chat? All its messages disappear for you. ${who} keeps their copy.`)) return
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}/clear`, { method: 'POST', body: {} })
      if (Number(res?.clearedUpTo) > clearedUpTo.current) clearedUpTo.current = Number(res.clearedUpTo)
      setMessages((list) => merge(list, []))
      setHasMore(false)
      if (editingRef.current) cancelEdit()
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
    }
  }

  async function openImage(attachment) {
    try {
      setViewing({ url: await attachmentUrl(api, me, userId, attachment), attachment })
    } catch (err) {
      setSendError(fileProblem(err).text)
    }
  }

  function messageActions(m) {
    const items = []
    // A message that couldn't be verified has no text to start an edit from.
    if (m.fromMe && canMessage && canEditMessage(m) && !m.unverified) items.push({ label: 'Edit', icon: 'edit', onSelect: () => startEdit(m) })
    if (m.fromMe && !m.deleted) items.push({ label: 'Delete for everyone', icon: 'trash', danger: true, onSelect: () => deleteForEveryone(m) })
    items.push({ label: 'Delete for me', icon: 'x', onSelect: () => deleteForMe(m) })
    return items
  }

  const lastMine = messages ? [...messages].reverse().find((m) => m.fromMe && !m.deleted) : null
  const left = MESSAGE_MAX - draft.length

  return (
    <div
      className={cls('chat-thread', dragging && 'is-dragging')}
      onDragOver={(e) => {
        if (!canMessage || editing || !e.dataTransfer?.types?.includes('Files')) return
        e.preventDefault() // (also keeps the browser from opening the file instead)
        if (sending) e.dataTransfer.dropEffect = 'none' // one file at a time
        else setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false)
      }}
      onDrop={(e) => {
        if (!canMessage || editing) return
        e.preventDefault()
        setDragging(false)
        chooseFile(e.dataTransfer?.files?.[0])
      }}
    >
      <header className="chat-thread-head">
        <button type="button" className="btn btn-sm btn-icon chat-back" onClick={onBack} aria-label="Back to conversations">
          <Icon name="back" />
        </button>
        {person && (
          <button type="button" className="chat-person" onClick={() => onOpenPerson(person)} title={`Open ${who}'s profile`}>
            <AvatarWithPresence person={person} presence={person.presence} />
            <span className="chat-person-text">
              <span className="chat-person-name">{displayName(person)}</span>
              <span className="chat-person-sub">
                {person.name && <span className="muted">{at(person.username)}</span>}
                <PresenceText presence={person.presence} />
              </span>
            </span>
          </button>
        )}
        {person && !problem && (
          <MoreMenu
            label="Chat options"
            className="chat-thread-menu"
            items={[
              { label: 'View profile', icon: 'user', onSelect: () => onOpenPerson(person) },
              { label: 'Clear chat', icon: 'trash', danger: true, onSelect: clearChat },
            ]}
          />
        )}
      </header>

      {problem ? (
        <div className="chat-problem" role="alert">
          <p>{problem.text}</p>
          {problem.kind === 'blocked' && person && (
            <button type="button" className="btn btn-sm" onClick={() => onOpenPerson(person)}>
              Open {who}'s profile
            </button>
          )}
          {problem.kind === 'error' && (
            <button type="button" className="btn btn-sm" onClick={load}>
              Try again
            </button>
          )}
        </div>
      ) : !messages ? (
        <p className="muted chat-status" role="status">
          Loading…
        </p>
      ) : (
        <>
          <div
            ref={logRef}
            className="chat-log"
            role="log"
            aria-label={`Messages with ${who}`}
            tabIndex={0}
            onScroll={(e) => {
              const el = e.currentTarget
              atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            }}
          >
            {hasMore && (
              <button type="button" className="btn btn-sm chat-older" onClick={loadOlder} disabled={loadingOlder}>
                {loadingOlder ? 'Loading…' : 'Show older messages'}
              </button>
            )}
            {messages.length === 0 && <p className="chat-empty muted">No messages yet. Say hi to {who}!</p>}
            {messages.map((m, i) => {
              const when = new Date(m.at)
              const valid = !Number.isNaN(when.getTime())
              const newDay = valid && (i === 0 || !sameDay(when, new Date(messages[i - 1].at)))
              return (
                <div key={m.id} className="chat-row">
                  {newDay && <p className="chat-day">{dayHeading(when)}</p>}
                  <MessageItem
                    m={m}
                    who={who}
                    when={valid ? when : null}
                    seen={m === lastMine && seenUpTo != null && seenUpTo >= m.id}
                    editing={editing?.id === m.id}
                    actions={messageActions(m)}
                    file={m.attachment && <AttachmentView api={api} me={me} them={userId} attachment={m.attachment} onOpenImage={openImage} />}
                  />
                </div>
              )
            })}
          </div>

          {canMessage ? (
            <div className="chat-compose-wrap">
              {editing && (
                <div className="chat-banner">
                  <Icon name="edit" size={14} />
                  <span>
                    Editing your message <span className="muted">(you can edit for {EDIT_WINDOW_MINUTES} minutes after sending)</span>
                  </span>
                  <button type="button" className="link-btn" onClick={cancelEdit}>
                    Cancel
                  </button>
                </div>
              )}
              {file && (!editing || progress != null) && (
                <div className="chat-banner chat-pending">
                  {file.previewUrl ? <img className="chat-pending-thumb" src={file.previewUrl} alt="" /> : <Icon name="file" />}
                  <span className="chat-pending-name">{file.name}</span>
                  <span className="muted">{formatBytes(file.size)}</span>
                  {progress != null ? (
                    <progress className="chat-progress" value={progress} max={1} aria-label="Uploading" />
                  ) : (
                    <button type="button" className="icon-btn" onClick={removeFile} aria-label={`Remove ${file.name}`} disabled={sending}>
                      <Icon name="x" size={16} />
                    </button>
                  )}
                </div>
              )}
              <form className="chat-compose" onSubmit={send}>
                {!editing && (
                  <>
                    <button
                      type="button"
                      className="btn btn-icon chat-tool"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={sending}
                      aria-label="Attach a PDF or image (up to 5 MB)"
                      title="Attach a PDF or image (up to 5 MB)"
                    >
                      <Icon name="paperclip" />
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={ATTACHMENT_ACCEPT}
                      hidden
                      onChange={(e) => {
                        chooseFile(e.target.files?.[0])
                        e.target.value = ''
                      }}
                    />
                  </>
                )}
                <EmojiPicker onPick={insertEmoji} inputRef={inputRef} disabled={sending} />
                <label htmlFor={inputId} className="sr-only">
                  {editing ? 'Edit your message' : `Message ${who}`}
                </label>
                <textarea
                  id={inputId}
                  ref={inputRef}
                  className="input chat-input"
                  rows={1}
                  value={draft}
                  maxLength={MESSAGE_MAX}
                  placeholder={editing ? 'Edit your message' : file ? 'Add a caption (optional)' : `Message ${who}`}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    setSendError('')
                  }}
                  onKeyDown={onKeyDown}
                  onPaste={onPaste}
                  autoFocus
                />
                <button
                  type="submit"
                  className="btn btn-primary chat-send"
                  disabled={sending || (!draft.trim() && !(file && !editing))}
                  aria-label={editing ? 'Save the edit' : 'Send'}
                  title={editing ? 'Save (Enter)' : 'Send (Enter)'}
                >
                  <Icon name={editing ? 'check' : 'send'} />
                </button>
              </form>
            </div>
          ) : (
            <p className="chat-notice">
              You can message {who} again when one of you follows the other and the request is accepted.
            </p>
          )}
          {(sendError || left < 200) && (
            <p className={cls('chat-hint', sendError && 'is-error')} role={sendError ? 'alert' : undefined}>
              {sendError || `${plural(left, 'character')} left`}
              {sendError && sendError === quotaError.current && (
                <>
                  {' '}
                  <button type="button" className="link-btn chat-hint-action" onClick={onManageFiles}>
                    Manage your files
                  </button>
                </>
              )}
            </p>
          )}
          {dragging && <p className="chat-drop-hint">Drop a PDF or image (up to 5 MB) to attach it</p>}
        </>
      )}

      {viewing && (
        <Modal
          title={viewing.attachment.name}
          wide
          className="chat-viewer"
          onClose={() => setViewing(null)}
          footer={
            <>
              <a className="btn" href={viewing.url} download={viewing.attachment.name}>
                <Icon name="download" /> Download
              </a>
              <button type="button" className="btn btn-primary" onClick={() => setViewing(null)}>
                Close
              </button>
            </>
          }
        >
          <img className="chat-viewer-img" src={viewing.url} alt={viewing.attachment.name} />
        </Modal>
      )}
    </div>
  )
}

/**
 * One message: its file (if any), its text, time, "edited"/"Seen", and its ⋯ menu. A message whose stored
 * text failed the server's integrity check says so in place of the text (unlike a deleted one, it may
 * still have its file).
 */
function MessageItem({ m, who, when, seen, editing, actions, file }) {
  const label = `${m.fromMe ? 'Your message' : `${who}'s message`}${when ? ` at ${clock(when)}` : ''}`
  const sender = <span className="sr-only">{m.fromMe ? 'You' : who}: </span>
  return (
    <div className={cls('chat-msg', m.fromMe ? 'mine' : 'theirs', editing && 'is-editing')}>
      <div className="chat-line">
        <MoreMenu small label={`Options for ${label}`} items={actions} className="chat-msg-menu" />
        <div className="chat-content">
          {m.deleted ? (
            <p className="chat-bubble is-deleted">
              {sender}
              {m.fromMe ? 'You deleted this message' : 'This message was deleted'}
            </p>
          ) : (
            <>
              {file}
              {m.unverified ? (
                <p className="chat-bubble is-unverified">
                  <Icon name="alert" size={14} />
                  <span>
                    {sender}
                    {UNVERIFIED_MESSAGE}
                  </span>
                </p>
              ) : (
                m.body && (
                  <p className={cls('chat-bubble', !m.attachment && isEmojiOnly(m.body) && 'is-jumbo')}>
                    {sender}
                    {m.body}
                  </p>
                )
              )}
            </>
          )}
        </div>
      </div>
      <span className="chat-meta">
        {when ? clock(when) : ''}
        {m.editedAt && !m.deleted && ' · edited'}
        {seen && ' · Seen'}
      </span>
    </div>
  )
}

/** A file in a message: an image (loaded when it scrolls into view) or a PDF card with Download. */
function AttachmentView({ api, me, them, attachment, onOpenImage }) {
  const image = isImageType(attachment.type)
  const [url, setUrl] = useState(null)
  const [error, setError] = useState(null) // { text, unverified }
  const [busy, setBusy] = useState(false)
  const boxRef = useRef(null)

  useEffect(() => {
    if (!image) return undefined
    let cancelled = false
    const show = () =>
      attachmentUrl(api, me, them, attachment).then(
        (u) => !cancelled && setUrl(u),
        (err) => !cancelled && setError(fileProblem(err)),
      )
    if (typeof IntersectionObserver !== 'function') {
      show()
      return () => {
        cancelled = true
      }
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        observer.disconnect()
        show()
      }
    })
    if (boxRef.current) observer.observe(boxRef.current)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [api, me, them, attachment, image])

  async function download() {
    setBusy(true)
    setError(null)
    try {
      await downloadAttachment(api, me, them, attachment)
    } catch (err) {
      setError(fileProblem(err))
    } finally {
      setBusy(false)
    }
  }

  if (image) {
    return (
      <div ref={boxRef} className="chat-image-box">
        {url ? (
          <button type="button" className="chat-image" onClick={() => onOpenImage(attachment)} aria-label={`Open image ${attachment.name}`}>
            <img src={url} alt={attachment.name} />
          </button>
        ) : (
          <div className={cls('chat-image-wait', error?.unverified && 'is-unverified')} role={error ? 'alert' : 'status'}>
            {error?.unverified && <Icon name="alert" size={18} />}
            {!error ? 'Loading image…' : error.unverified ? error.text : `Couldn't load the image: ${error.text}`}
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="chat-file">
      <Icon name="file" size={22} />
      <span className="chat-file-text">
        <span className="chat-file-name">{attachment.name}</span>
        <span className="muted">PDF · {formatBytes(attachment.size)}</span>
        {error && (
          <span className={cls('chat-file-error', error.unverified && 'is-unverified')} role="alert">
            {error.unverified && <Icon name="alert" size={13} />}
            {error.text}
          </span>
        )}
      </span>
      <button type="button" className="btn btn-sm" onClick={download} disabled={busy} aria-label={`Download ${attachment.name}`}>
        <Icon name="download" /> {busy ? 'Downloading…' : 'Download'}
      </button>
    </div>
  )
}
