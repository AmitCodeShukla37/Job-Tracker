import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { cls, formatDateTime, relativeTime } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { usePolling } from './Messages.jsx'
import { Avatar, displayName, useDismiss } from './Person.jsx'

/*
 * The bell at the top right: new messages (who wrote and how many, never what), follow requests waiting
 * for an answer, and your requests that were accepted. Live only while ReferBuddy is open: someone who
 * has been away 15 minutes gets an email instead (the server sends it).
 */
const POLL_MS = 30000
const asList = (value) => (Array.isArray(value) ? value : [])
const count = (value) => Math.max(0, Number(value) || 0)

/**
 * GET /api/notifications every 30 seconds while the tab is visible, and when it comes back into view.
 * { enabled, items, unseen, seenAt, unreadMessages, requests, refresh, markSeen, setUnreadMessages }
 * unreadMessages and requests feed the navigation badges, even with the bell turned off.
 */
export function useNotifications(api) {
  const [data, setData] = useState({ enabled: false, items: [], unseen: 0, seenAt: null, unreadMessages: 0, requests: 0 })
  const latest = useRef(0) // replies can arrive out of order: only the newest request's counts

  const refresh = useCallback(async () => {
    const request = ++latest.current
    try {
      const res = await api('/api/notifications')
      if (request !== latest.current || !res) return
      setData({
        enabled: res.enabled === true,
        items: asList(res.items),
        unseen: count(res.unseen),
        seenAt: typeof res.seenAt === 'string' ? res.seenAt : null,
        unreadMessages: count(res.unreadMessages),
        requests: count(res.requests),
      })
    } catch {
      // keep what we have; the next poll tries again
    }
  }, [api])

  useEffect(() => {
    refresh()
  }, [refresh])
  usePolling(refresh, POLL_MS)

  /** The bell was opened: everything in it counts as seen, here at once and on the server. */
  const markSeen = useCallback(async () => {
    latest.current++ // a poll on its way would bring the old count back
    setData((cur) => ({ ...cur, unseen: 0 }))
    try {
      const res = await api('/api/notifications/seen', { method: 'POST', body: {} })
      if (typeof res?.seenAt === 'string') setData((cur) => ({ ...cur, seenAt: res.seenAt, unseen: 0 }))
    } catch {
      // the next poll shows what the server has
    }
  }, [api])

  /** A fresher count of unread messages (from the Messages page). */
  const setUnreadMessages = useCallback((n) => setData((cur) => (cur.unreadMessages === n ? cur : { ...cur, unreadMessages: count(n) })), [])

  return { ...data, refresh, markSeen, setUnreadMessages }
}

/** What happened, as a sentence starting with who did it. */
function NotificationText({ item }) {
  const who = <strong>{displayName(item.person)}</strong>
  switch (item.type) {
    case 'message':
      return <>{who} sent you {item.count > 1 ? `${item.count} messages` : 'a message'}</>
    case 'request':
      return <>{who} asked to follow you</>
    default:
      return <>{who} accepted your follow request</>
  }
}

/**
 * The bell and its panel. notifications: from useNotifications. onOpen(item): go to what it is about.
 * onSettings: open the notification settings. Not shown while the bell is turned off.
 */
export function NotificationBell({ notifications, onOpen, onSettings }) {
  const { enabled, items, unseen, seenAt, markSeen } = notifications
  const [open, setOpen] = useState(false)
  const [newSince, setNewSince] = useState(null) // what counted as seen when the panel opened: newer items are marked new
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const panelId = useId()
  const headingId = useId()
  const onBlur = useDismiss(open, setOpen, rootRef, buttonRef)

  if (!enabled) return null

  function toggle() {
    if (!open) {
      setNewSince(seenAt)
      if (unseen > 0) markSeen()
    }
    setOpen((v) => !v)
  }
  function choose(action) {
    setOpen(false)
    action()
  }
  const isNew = (item) => !newSince || item.at > newSince

  return (
    <div ref={rootRef} className="bell" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-icon bell-btn"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={unseen > 0 ? `Notifications, ${unseen} new` : 'Notifications'}
        title="Notifications"
      >
        <Icon name="bell" size={18} />
        {unseen > 0 && (
          <span className="count-badge" aria-hidden="true">
            {unseen > 9 ? '9+' : unseen}
          </span>
        )}
      </button>
      {open && (
        <div id={panelId} className="account-menu bell-panel" role="region" aria-labelledby={headingId}>
          <div className="bell-head">
            <h2 id={headingId} className="bell-title">
              Notifications
            </h2>
            <button type="button" className="link-btn" onClick={() => choose(onSettings)}>
              Settings
            </button>
          </div>
          {items.length ? (
            <ul className="bell-list">
              {items.map((item) => (
                <li key={item.id}>
                  <button type="button" className={cls('bell-item', isNew(item) && 'is-new')} onClick={() => choose(() => onOpen(item))}>
                    <Avatar person={item.person} />
                    <span className="bell-text">
                      <span>
                        <NotificationText item={item} />
                        {isNew(item) && <span className="sr-only"> (new)</span>}
                      </span>
                      <time className="bell-when" dateTime={item.at} title={formatDateTime(item.at)}>
                        {relativeTime(item.at)}
                      </time>
                    </span>
                    {isNew(item) && <span className="bell-dot" aria-hidden="true" />}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted bell-empty">You're all caught up.</p>
          )}
        </div>
      )}
    </div>
  )
}
