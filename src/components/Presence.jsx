import { useEffect, useReducer } from 'react'
import { cls } from '../lib/format.js'
import { ONLINE_WINDOW_MS, presenceLabel } from '../lib/presence.js'
import { Avatar } from './Person.jsx'
import './Presence.css'

/*
 * Online status pieces. `presence` is { online, lastSeenAt } from the server, or null/undefined when
 * you can't see this person's status (not connected, blocked, or one of you hides it): then nothing shows.
 *
 * "Online" is only what the server knew when its reply came. Pages that ask again (Messages) get a new
 * presence with every reply, but a profile or the People lists left open don't: there, ONLINE_WINDOW_MS
 * after a presence came, it shows as "Last seen ..." instead.
 */

/** How often a "Last seen 5 minutes ago" label is worked out again. */
const LABEL_EVERY_MS = 60 * 1000

// When each presence arrived. Pages that draw what they fetch at once get it when first shown; the People
// lists, fetched long before some tabs are drawn, record it when their reply comes (presencesArrived).
// Kept per presence object, as each reply brings new ones: shown again later, a presence keeps its age.
const firstShown = new WeakMap()

/** Note the arrival time of the presences in a reply (for lists that are drawn later, like People's tabs). */
export function presencesArrived(people, at = Date.now()) {
  for (const p of people) {
    if (p?.presence && typeof p.presence === 'object' && !firstShown.has(p.presence)) firstShown.set(p.presence, at)
  }
}
function arrivedAt(presence) {
  let at = firstShown.get(presence)
  if (at === undefined) firstShown.set(presence, (at = Date.now()))
  return at
}

/**
 * `presence` as it stands now: not online any more once ONLINE_WINDOW_MS have passed since it came.
 * Renders again when that happens and, while a "Last seen ..." label shows (withLabel), about once a minute.
 */
function usePresenceNow(presence, withLabel) {
  const [tick, wake] = useReducer((n) => n + 1, 0)
  const until = presence?.online ? arrivedAt(presence) + ONLINE_WINDOW_MS : 0
  const online = Date.now() < until
  const ticking = online || Boolean(withLabel && presence)
  useEffect(() => {
    if (!ticking) return undefined
    const timer = setTimeout(wake, online ? until - Date.now() : LABEL_EVERY_MS)
    return () => clearTimeout(timer)
  }, [ticking, online, until, presence, tick])
  return presence?.online && !online ? { online: false, lastSeenAt: presence.lastSeenAt } : presence
}

/** Their avatar, with a green dot while they're online. */
export function AvatarWithPresence({ person, presence, large = false }) {
  const status = usePresenceNow(presence, false)
  return (
    <span className={cls('presence-avatar', large && 'large')}>
      <Avatar person={person} large={large} />
      {status?.online && (
        <>
          <span className="presence-dot" aria-hidden="true" />
          <span className="sr-only">Online. </span>
        </>
      )}
    </span>
  )
}

/** "Online" (with a dot) or "Last seen 5 minutes ago"; nothing when their status is hidden from you. */
export function PresenceText({ presence, className }) {
  const status = usePresenceNow(presence, true)
  const label = presenceLabel(status)
  if (!label) return null
  return (
    <span className={cls('presence-text', status.online && 'is-online', className)}>
      {status.online && <span className="presence-dot inline" aria-hidden="true" />}
      {label}
    </span>
  )
}
