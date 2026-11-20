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
import { Avatar, MoreMenu, displayName, plural } from './Person.jsx'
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

/** Puts fetched messages into the list: new ones added, changed ones (edited, deleted) replaced; in order. */
function upsertMessages(list, incoming, clearedUpTo = 0) {
  const byId = new Map(list.map((m) => [m.id, m]))
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()].filter((m) => m.id > clearedUpTo).sort((a, b) => a.id - b.id)
}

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

/** Sends a file in pieces; returns its attachment id. onProgress(0..1). */
async function uploadAttachment(api, them, file, type, onProgress) {
  const start = await api(`/api/chats/${encodeURIComponent(them)}/attachments`, {
    method: 'POST',
    body: { name: file.name, type, size: file.size },
  })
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
  const headingId = useId()
  const latest = useRef(0)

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
          />
        ) : (
          <p className="chat-placeholder">
            <Icon name="chat" size={28} />
            <span>Choose a conversation to read and send messages.</span>
          </p>
        )}
      </div>
    </section>
  )
}

/** What the list shows of the last message. */
function previewOf(last) {
  if (!last) return ''
  const you = last.fromMe ? 'You: ' : ''
  if (last.deleted) return last.fromMe ? 'You deleted a message' : 'Message deleted'
  if (last.file && !last.body) return `${you}${isImageType(last.file.type) ? '📷 Photo' : `📎 ${last.file.name}`}`
  return `${you}${last.file ? '📎 ' : ''}${oneLine(last.body)}`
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
        <Avatar person={c} />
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

/** One conversation: older messages on request, changes polled, and the box to write (or edit) in. */
function Conversation({ api, me, userId, summary, onBack, onOpenPerson, onActivity }) {
  const [person, setPerson] = useState(summary ? { userId, username: summary.username, name: summary.name } : null)
  const [messages, setMessages] = useState(null) // oldest first
  const [canMessage, setCanMessage] = useState(Boolean(summary?.canMessage))
  const [hasMore, setHasMore] = useState(false)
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
  const stickToBottom = useRef(true) // follow new messages unless you scrolled up to read older ones
  const keepPosition = useRef(null) // after loading older messages: { height, top } to keep your place
  const version = useRef(0) // the latest change this conversation has seen
  const clearedUpTo = useRef(0)
  const lastId = useRef(0)
  const polling = useRef(false)
  const inputId = useId()
  lastId.current = messages?.length ? messages[messages.length - 1].id : 0
  const who = person ? displayName(person) : 'them'

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 30000)
    return () => clearInterval(timer)
  }, [])

  // A chosen image's preview is a temporary URL: let it go when the file is removed or sent.
  useEffect(() => () => file?.previewUrl && URL.revokeObjectURL(file.previewUrl), [file])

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
      stickToBottom.current = true
      setMessages(Array.isArray(res?.messages) ? res.messages : [])
      setHasMore(Boolean(res?.hasMore))
      setProblem(null)
      onActivity?.() // they're read now: the list and the badge change
    } catch (err) {
      if (err.status === 404) setProblem({ kind: 'missing', text: "This conversation isn't available." })
      else if (err.status === 403 && err.data?.blocked) setProblem({ kind: 'blocked', text: err.message })
      else setProblem({ kind: 'error', text: err.message })
    }
  }, [api, userId, onActivity])

  useEffect(() => {
    load()
  }, [load])

  async function poll() {
    if (polling.current || !messages || problem) return
    polling.current = true
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}?since=${version.current}`)
      const before = clearedUpTo.current
      applyMeta(res)
      const incoming = Array.isArray(res?.messages) ? res.messages : []
      if (incoming.length || clearedUpTo.current !== before) {
        const fresh = incoming.filter((m) => m.id > lastId.current)
        if (fresh.length) {
          const el = logRef.current
          stickToBottom.current = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }
        setMessages((list) => upsertMessages(list || [], incoming, clearedUpTo.current))
        if (incoming.some((m) => !m.fromMe)) onActivity?.()
      }
    } catch (err) {
      // Blocked, unblocked or deleted meanwhile: show what is true now.
      if (err.status === 404 || err.status === 403) load()
    } finally {
      polling.current = false
    }
  }
  usePolling(poll, CHAT_POLL_MS)

  async function loadOlder() {
    if (!messages?.length) return
    setLoadingOlder(true)
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}?before=${messages[0].id}`)
      const el = logRef.current
      keepPosition.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null
      stickToBottom.current = false
      setMessages((list) => upsertMessages(list, res?.messages || [], clearedUpTo.current))
      setHasMore(Boolean(res?.hasMore))
    } catch (err) {
      setSendError(err.message)
    } finally {
      setLoadingOlder(false)
    }
  }

  // Keep the view where it belongs after messages change: at the bottom for new ones, in place for older.
  useLayoutEffect(() => {
    const el = logRef.current
    if (!el) return
    if (keepPosition.current) {
      el.scrollTop = el.scrollHeight - keepPosition.current.height + keepPosition.current.top
      keepPosition.current = null
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages])

  // ---------- writing ----------
  function chooseFile(chosen) {
    if (!chosen) return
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
    const body = cleanMessage(draft)
    if (!file) {
      const wrong = messageProblem(body)
      if (wrong) return setSendError(wrong)
    } else if ([...body].length > MESSAGE_MAX) {
      return setSendError(messageProblem(body))
    }
    setSending(true)
    setSendError('')
    try {
      let attachmentId = null
      if (file) {
        setProgress(0)
        attachmentId = await uploadAttachment(api, userId, file.file, file.type, setProgress)
      }
      const res = await api(`/api/chats/${encodeURIComponent(userId)}`, { method: 'POST', body: attachmentId ? { body, attachmentId } : { body } })
      stickToBottom.current = true
      if (res?.message) setMessages((list) => upsertMessages(list || [], [res.message], clearedUpTo.current))
      setDraft('')
      setFile(null)
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
      if (err.data?.canMessage === false) setCanMessage(false)
      if (err.status === 404 && !file) load()
      if (err.status === 403 && err.data?.blocked) load()
    } finally {
      setSending(false)
      setProgress(null)
      inputRef.current?.focus()
    }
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

  function cancelEdit() {
    setDraft(editing?.before ?? '')
    setEditing(null)
    setSendError('')
    inputRef.current?.focus()
  }

  async function saveEdit() {
    const body = cleanMessage(draft)
    const wrong = messageProblem(body)
    if (wrong) return setSendError(wrong)
    setSending(true)
    setSendError('')
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}/messages/${editing.id}`, { method: 'PATCH', body: { body } })
      setMessages((list) => upsertMessages(list || [], [res.message], clearedUpTo.current))
      setDraft(editing.before)
      setEditing(null)
      onActivity?.()
    } catch (err) {
      if (err.data?.editable === false || err.status === 409 || err.status === 404) {
        // Too late (or gone): stop editing, but keep the words, so they can go out as a new message.
        setEditing(null)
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
      setMessages((list) => upsertMessages(list || [], [res.message], clearedUpTo.current))
      if (editing?.id === m.id) cancelEdit()
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
    }
  }

  async function deleteForMe(m) {
    if (!window.confirm(`Delete this message for you? ${who} will still have it.`)) return
    try {
      await api(`/api/chats/${encodeURIComponent(userId)}/messages/${m.id}?for=me`, { method: 'DELETE' })
      setMessages((list) => (list || []).filter((x) => x.id !== m.id))
      if (editing?.id === m.id) cancelEdit()
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
    }
  }

  async function clearChat() {
    if (!window.confirm(`Clear this chat? All its messages disappear for you. ${who} keeps their copy.`)) return
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}/clear`, { method: 'POST', body: {} })
      if (Number(res?.clearedUpTo) > clearedUpTo.current) clearedUpTo.current = Number(res.clearedUpTo)
      setMessages((list) => upsertMessages(list || [], [], clearedUpTo.current))
      setHasMore(false)
      if (editing) cancelEdit()
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
    }
  }

  async function openImage(attachment) {
    try {
      setViewing({ url: await attachmentUrl(api, me, userId, attachment), attachment })
    } catch (err) {
      setSendError(err.message)
    }
  }

  function messageActions(m) {
    const items = []
    if (m.fromMe && canMessage && canEditMessage(m)) items.push({ label: 'Edit', icon: 'edit', onSelect: () => startEdit(m) })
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
        e.preventDefault()
        setDragging(true)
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
            <Avatar person={person} />
            <span className="chat-person-text">
              <span className="chat-person-name">{displayName(person)}</span>
              {person.name && <span className="muted">{at(person.username)}</span>}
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
          <div ref={logRef} className="chat-log" role="log" aria-label={`Messages with ${who}`} tabIndex={0}>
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
              {file && !editing && (
                <div className="chat-banner chat-pending">
                  {file.previewUrl ? <img className="chat-pending-thumb" src={file.previewUrl} alt="" /> : <Icon name="file" />}
                  <span className="chat-pending-name">{file.name}</span>
                  <span className="muted">{formatBytes(file.size)}</span>
                  {progress != null ? (
                    <progress className="chat-progress" value={progress} max={1} aria-label="Uploading" />
                  ) : (
                    <button type="button" className="icon-btn" onClick={() => setFile(null)} aria-label={`Remove ${file.name}`} disabled={sending}>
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

/** One message: its file (if any), its text, time, "edited"/"Seen", and its ⋯ menu. */
function MessageItem({ m, who, when, seen, editing, actions, file }) {
  const label = `${m.fromMe ? 'Your message' : `${who}'s message`}${when ? ` at ${clock(when)}` : ''}`
  return (
    <div className={cls('chat-msg', m.fromMe ? 'mine' : 'theirs', editing && 'is-editing')}>
      <div className="chat-line">
        <MoreMenu small label={`Options for ${label}`} items={actions} className="chat-msg-menu" />
        <div className="chat-content">
          {m.deleted ? (
            <p className="chat-bubble is-deleted">
              <span className="sr-only">{m.fromMe ? 'You' : who}: </span>
              {m.fromMe ? 'You deleted this message' : 'This message was deleted'}
            </p>
          ) : (
            <>
              {file}
              {m.body && (
                <p className={cls('chat-bubble', !m.attachment && isEmojiOnly(m.body) && 'is-jumbo')}>
                  <span className="sr-only">{m.fromMe ? 'You' : who}: </span>
                  {m.body}
                </p>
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
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const boxRef = useRef(null)

  useEffect(() => {
    if (!image) return undefined
    let cancelled = false
    const show = () =>
      attachmentUrl(api, me, them, attachment).then(
        (u) => !cancelled && setUrl(u),
        (err) => !cancelled && setError(err.message),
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
    setError('')
    try {
      await downloadAttachment(api, me, them, attachment)
    } catch (err) {
      setError(err.message)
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
          <div className="chat-image-wait" role={error ? 'alert' : 'status'}>
            {error ? `Couldn't load the image: ${error}` : 'Loading image…'}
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
        {error && <span className="chat-file-error">{error}</span>}
      </span>
      <button type="button" className="btn btn-sm" onClick={download} disabled={busy} aria-label={`Download ${attachment.name}`}>
        <Icon name="download" /> {busy ? 'Downloading…' : 'Download'}
      </button>
    </div>
  )
}
