import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { MESSAGE_MAX, cleanMessage, messageProblem } from '../lib/chat.js'
import { cls } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { Avatar, displayName, plural } from './Person.jsx'
import { at } from './Username.jsx'
import './Messages.css'

/*
 * Messages between two people while one of them follows the other. There are no live connections on
 * Vercel, so the page asks for news: the open conversation every few seconds, the list less often,
 * the navigation badge least often, and only while the tab is visible.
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

/** Adds newly fetched messages, each once, in order. */
function mergeMessages(list, incoming) {
  const known = new Set(list.map((m) => m.id))
  const added = incoming.filter((m) => !known.has(m.id))
  return added.length ? [...list, ...added].sort((a, b) => a.id - b.id) : list
}

/**
 * The Messages page: everyone you can message (and anyone you have messages with) on one side, the
 * open conversation on the other. On a phone, one at a time.
 *   chatWith: the user id of the open conversation, or null; onChatWith(id | null) opens or closes one.
 */
export function MessagesPage({ api, chatWith, onChatWith, onOpenPerson, onUnread }) {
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

function ChatItem({ chat: c, current, onOpen }) {
  let preview = ''
  if (c.last) preview = `${c.last.fromMe ? 'You: ' : ''}${oneLine(c.last.body)}`
  else if (c.canMessage) preview = `Say hi to ${at(c.username)}`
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

/** One conversation: older messages on request, new ones polled, and the box to write in. */
function Conversation({ api, userId, summary, onBack, onOpenPerson, onActivity }) {
  const [person, setPerson] = useState(summary ? { userId, username: summary.username, name: summary.name } : null)
  const [messages, setMessages] = useState(null) // oldest first
  const [canMessage, setCanMessage] = useState(Boolean(summary?.canMessage))
  const [hasMore, setHasMore] = useState(false)
  const [seenUpTo, setSeenUpTo] = useState(null) // the last of your messages they've read
  const [problem, setProblem] = useState(null) // { kind: 'missing' | 'blocked' | 'error', text }
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)
  const logRef = useRef(null)
  const inputRef = useRef(null)
  const stickToBottom = useRef(true) // follow new messages unless you scrolled up to read older ones
  const keepPosition = useRef(null) // after loading older messages: { height, top } to keep your place
  const lastId = useRef(0)
  const polling = useRef(false)
  const inputId = useId()
  lastId.current = messages?.length ? messages[messages.length - 1].id : 0

  const applyMeta = (res) => {
    if (res?.person) setPerson(res.person)
    setCanMessage(Boolean(res?.canMessage))
    setSeenUpTo(res?.seenUpTo ?? null)
  }

  const load = useCallback(async () => {
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}`)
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
      const res = await api(`/api/chats/${encodeURIComponent(userId)}?after=${lastId.current}`)
      applyMeta(res)
      const incoming = Array.isArray(res?.messages) ? res.messages : []
      if (incoming.length) {
        const el = logRef.current
        stickToBottom.current = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80
        setMessages((list) => mergeMessages(list || [], incoming))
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
      setMessages((list) => [...(res?.messages || []).filter((m) => !list.some((x) => x.id === m.id)), ...list])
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

  async function send(event) {
    event?.preventDefault()
    const body = cleanMessage(draft)
    const wrong = messageProblem(body)
    if (wrong) return setSendError(wrong)
    setSending(true)
    setSendError('')
    try {
      const res = await api(`/api/chats/${encodeURIComponent(userId)}`, { method: 'POST', body: { body } })
      stickToBottom.current = true
      if (res?.message) setMessages((list) => mergeMessages(list || [], [res.message]))
      setDraft('')
      onActivity?.()
    } catch (err) {
      setSendError(err.message)
      if (err.data?.canMessage === false) setCanMessage(false)
      if (err.status === 404 || (err.status === 403 && err.data?.blocked)) load()
    } finally {
      setSending(false)
      inputRef.current?.focus()
    }
  }

  function onKeyDown(event) {
    // Enter sends; Shift+Enter starts a new line (and nothing happens while an IME is composing).
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (!sending && draft.trim()) send()
    }
  }

  const who = person ? displayName(person) : 'them'
  const lastMine = messages ? [...messages].reverse().find((m) => m.fromMe) : null
  const left = MESSAGE_MAX - draft.length

  return (
    <div className="chat-thread">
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
              const newDay = i === 0 || !sameDay(when, new Date(messages[i - 1].at))
              const seen = m === lastMine && seenUpTo != null && seenUpTo >= m.id
              return (
                <div key={m.id} className="chat-row">
                  {newDay && !Number.isNaN(when.getTime()) && <p className="chat-day">{dayHeading(when)}</p>}
                  <div className={cls('chat-msg', m.fromMe ? 'mine' : 'theirs')}>
                    <p className="chat-bubble">
                      <span className="sr-only">{m.fromMe ? 'You' : who}: </span>
                      {m.body}
                    </p>
                    <span className="chat-meta">
                      {Number.isNaN(when.getTime()) ? '' : clock(when)}
                      {seen && ' · Seen'}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>

          {canMessage ? (
            <form className="chat-compose" onSubmit={send}>
              <label htmlFor={inputId} className="sr-only">
                Message {who}
              </label>
              <textarea
                id={inputId}
                ref={inputRef}
                className="input chat-input"
                rows={1}
                value={draft}
                maxLength={MESSAGE_MAX}
                placeholder={`Message ${who}`}
                onChange={(e) => {
                  setDraft(e.target.value)
                  setSendError('')
                }}
                onKeyDown={onKeyDown}
                autoFocus
              />
              <button type="submit" className="btn btn-primary chat-send" disabled={sending || !draft.trim()} aria-label="Send" title="Send (Enter)">
                <Icon name="send" />
              </button>
            </form>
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
        </>
      )}
    </div>
  )
}
