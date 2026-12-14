import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { formatDateTime, relativeTime } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { Avatar, Headline, displayName, formatDay } from './Person.jsx'
import { AvatarWithPresence, presencesArrived } from './Presence.jsx'
import { Tabs } from './Tabs.jsx'
import { at } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])
const SEARCH_DELAY = 300 // ms without typing before searching

/** The lists, in tab order (ids are the keys of GET /api/friends). */
export const PEOPLE_TABS = [
  { id: 'followers', label: 'Followers' },
  { id: 'following', label: 'Following' },
  { id: 'requests', label: 'Requests' },
  { id: 'requested', label: 'Sent' },
  { id: 'blocked', label: 'Blocked' },
]

/**
 * Followers, following, requests both ways and blocked people (GET /api/friends). Loaded with the
 * dashboard (for the counts and the requests badge) and again when this tab comes back into view.
 * onNeedsUsername: called when the server wants a username chosen first (403 needsUsername).
 */
export function usePeople(api, onNeedsUsername) {
  // each: [{ userId, username, name, since, avatarVersion, company, jobTitle, college, presence }]
  const [lists, setLists] = useState(null)
  const [error, setError] = useState('')
  const latest = useRef(0)
  const needsUsername = useRef(onNeedsUsername)
  needsUsername.current = onNeedsUsername

  /** Resolves when done; never rejects (a failure is kept in `error`). */
  const reload = useCallback(async () => {
    const request = ++latest.current
    try {
      const data = await api('/api/friends')
      if (request !== latest.current) return // a newer reload is on its way
      const next = {}
      for (const { id } of PEOPLE_TABS) next[id] = asList(data?.[id])
      // Online status ages from now, even for tabs drawn later (see presencesArrived).
      presencesArrived(PEOPLE_TABS.flatMap(({ id }) => next[id]))
      setLists(next)
      setError('')
    } catch (err) {
      if (request !== latest.current) return
      setError(err.message)
      if (err.data?.needsUsername) needsUsername.current?.()
    }
  }, [api])

  useEffect(() => {
    reload()
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [reload])

  const counts = {}
  for (const { id } of PEOPLE_TABS) counts[id] = lists ? lists[id].length : null
  return { lists, error, reload, counts }
}

/**
 * "Following" / "Requested" / "Blocked": how you relate to someone in search results. Once your lists
 * have loaded (known), they decide: they are complete and reloaded after every action on the page,
 * while a search reply goes stale as soon as you act on someone.
 */
function relation(p, known) {
  if (known) {
    if (known.blockedIds.has(p.userId)) return 'Blocked'
    if (known.followingIds.has(p.userId)) return 'Following'
    if (known.requestedIds.has(p.userId)) return 'Requested'
    return ''
  }
  if (p.blocked) return 'Blocked'
  if (p.following === 'yes') return 'Following'
  if (p.following === 'requested') return 'Requested'
  return ''
}

/**
 * Find people by name, @username, company or college; picking one opens their profile. query / onQuery: kept by the caller.
 * known: { followingIds, requestedIds, blockedIds } from your lists (null until they load), for the tags.
 */
function PeopleSearch({ api, query, onQuery, onOpenPerson, known }) {
  const [found, setFound] = useState(null) // { q, people, error } for the latest finished search
  const ids = { input: useId(), status: useId() }
  const apiRef = useRef(api)
  apiRef.current = api
  const q = query.trim().replace(/^@+/, '')
  const ready = q.length >= 2

  useEffect(() => {
    if (!ready) return undefined
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await apiRef.current(`/api/people?q=${encodeURIComponent(q)}`, { signal: controller.signal })
        if (!controller.signal.aborted) setFound({ q, people: asList(res?.people) })
      } catch (err) {
        if (!controller.signal.aborted) setFound({ q, people: [], error: err.message }) // e.g. 429
      }
    }, SEARCH_DELAY)
    return () => {
      clearTimeout(timer)
      controller.abort() // an older search can't overwrite a newer one
    }
  }, [q, ready])

  const result = found?.q === q ? found : null
  let status = ''
  if (q && !ready) status = 'Type at least 2 characters.'
  else if (ready && !result) status = 'Searching…'
  else if (result?.error) status = result.error
  else if (result) {
    const n = result.people.length
    status = n ? `${n} ${n === 1 ? 'person' : 'people'} found.` : `No one found for "${q}".`
  }

  return (
    <div className="people-search">
      <label className="field-label" htmlFor={ids.input}>
        Find people
      </label>
      <div className="search search-wide">
        <Icon name="search" />
        <input
          id={ids.input}
          className="input"
          type="search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Name or @username, company or college"
          aria-describedby={ids.status}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <p id={ids.status} className="field-hint live-slot" aria-live="polite">
        {status}
      </p>
      {result && result.people.length > 0 && (
        <ul className="person-list" aria-label="Search results">
          {result.people.map((p) => (
            <li key={p.userId}>
              <button type="button" className="person-result" onClick={() => onOpenPerson(p)}>
                <Avatar person={p} />
                <span className="person-main">
                  <span className="person-title">
                    <span className="person-name">{displayName(p)}</span>
                    {p.name && <span className="muted">{at(p.username)}</span>}
                  </span>
                  <Headline person={p} />
                </span>
                {relation(p, known) && <span className="tag">{relation(p, known)}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function When({ iso, prefix, relative = false }) {
  const text = relative ? relativeTime(iso) : formatDay(iso)
  if (!text) return null
  return (
    <time className="person-when" dateTime={iso} title={formatDateTime(iso)}>
      {prefix} {text}
    </time>
  )
}

/**
 * Avatar (with a dot while they're online), name, @username, headline and since when (together they open
 * the profile), with buttons on the right.
 */
function PersonRow({ person, when, onOpen, children }) {
  return (
    <li className="person-row">
      <button type="button" className="person-open" onClick={() => onOpen(person)}>
        <AvatarWithPresence person={person} presence={person.presence} />
        <span className="person-main">
          <span className="person-title">
            <span className="person-name">{displayName(person)}</span>
            {person.name && <span className="muted">{at(person.username)}</span>}
          </span>
          <Headline person={person} />
          {when}
        </span>
      </button>
      <div className="btn-row person-actions">{children}</div>
    </li>
  )
}

/** What the server's follow `state` means, for when its reply has no message. */
const FOLLOW_RESULT = {
  requested: (p) => `Request sent. ${at(p.username)} will see it in their requests.`,
  pending: (p) => `You've already asked ${at(p.username)}. Waiting for their answer.`,
  following: (p) => `You follow ${at(p.username)}.`,
}

/**
 * Search, then Followers / Following / Requests / Sent / Blocked. Every action on a row is sent with
 * the person's userId: a username can change, and an old one can be taken by someone else.
 *  people: from usePeople; tab / onTab: the open tab; query / onQuery: the search text;
 *  onOpenPerson(person): open their profile. suggestions: "Suggested for you", shown under the search.
 */
export function PeoplePage({ people, api, me, tab, onTab, query, onQuery, onOpenPerson, onMessage, suggestions = null }) {
  const { lists, error: loadError, reload, counts } = people
  const [busy, setBusy] = useState('') // which row action is running
  const [result, setResult] = useState(null) // outcome of the last row action
  const resultRef = useRef(null)
  const headingId = useId()
  const followingIds = useMemo(() => new Set(asList(lists?.following).map((p) => p.userId)), [lists])
  const requestedIds = useMemo(() => new Set(asList(lists?.requested).map((p) => p.userId)), [lists])
  const blockedIds = useMemo(() => new Set(asList(lists?.blocked).map((p) => p.userId)), [lists])
  // The search results' tags follow the lists, so acting on someone below updates their tag too.
  const known = lists ? { followingIds, requestedIds, blockedIds } : null

  useEffect(() => {
    reload() // fresh lists each time the page opens
  }, [reload])
  // Accepting, removing etc. takes away the row whose button had focus: carry on from the outcome.
  useEffect(() => {
    if (result && (!document.activeElement || document.activeElement === document.body)) resultRef.current?.focus()
  }, [result])

  /** Run one row action, then reload the lists (whatever happened, they may have changed). */
  async function act(key, path, body, success) {
    setBusy(key)
    setResult(null)
    let outcome
    try {
      const res = await api(path, { method: 'POST', body })
      outcome = { kind: 'success', text: typeof success === 'function' ? success(res) : success }
    } catch (err) {
      outcome = { kind: 'error', text: err.message }
    }
    await reload()
    setBusy('')
    setResult(outcome)
  }

  const respond = (p, accept) =>
    act(
      `${accept ? 'accept' : 'decline'}:${p.userId}`,
      '/api/friends/respond',
      { userId: p.userId, accept },
      accept ? `${at(p.username)} now follows you and can see your page.` : `You declined ${at(p.username)}'s request.`,
    )
  const followBack = (p) =>
    act(`follow:${p.userId}`, '/api/friends/request', { userId: p.userId }, (res) => res?.message || FOLLOW_RESULT[res?.state]?.(p) || `Request sent to ${at(p.username)}.`)
  const cancel = (p) => act(`cancel:${p.userId}`, '/api/friends/cancel', { userId: p.userId }, `Your request to ${at(p.username)} was cancelled.`)
  const unblock = (p) => act(`unblock:${p.userId}`, '/api/friends/unblock', { userId: p.userId }, `You unblocked ${at(p.username)}.`)

  function remove(p) {
    if (!window.confirm(`Remove ${at(p.username)} from your followers? They won't see your page any more.`)) return
    act(`remove:${p.userId}`, '/api/friends/remove', { userId: p.userId }, `${at(p.username)} no longer follows you.`)
  }
  function unfollow(p) {
    if (!window.confirm(`Unfollow ${at(p.username)}? You won't see their page any more unless they accept a new request.`)) return
    act(`unfollow:${p.userId}`, '/api/friends/unfollow', { userId: p.userId }, `You no longer follow ${at(p.username)}.`)
  }

  const locked = Boolean(busy)
  const label = (key, idle, working) => (busy === key ? working : idle)
  const rows = asList(lists?.[tab])
  const row = (p, when, actions) => (
    <PersonRow key={p.userId} person={p} when={when} onOpen={onOpenPerson}>
      {actions}
    </PersonRow>
  )

  function renderRow(p) {
    const who = at(p.username)
    switch (tab) {
      case 'followers':
        return row(
          p,
          <When iso={p.since} prefix="Since" />,
          <>
            {!followingIds.has(p.userId) && !requestedIds.has(p.userId) && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => followBack(p)} disabled={locked} aria-label={`Follow ${who} back`}>
                {label(`follow:${p.userId}`, 'Follow back', 'Sending…')}
              </button>
            )}
            {onMessage && (
              <button type="button" className="btn btn-sm" onClick={() => onMessage(p)} disabled={locked} aria-label={`Message ${who}`}>
                Message
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => remove(p)} disabled={locked} aria-label={`Remove ${who} from your followers`}>
              {label(`remove:${p.userId}`, 'Remove', 'Removing…')}
            </button>
          </>,
        )
      case 'following':
        return row(
          p,
          <When iso={p.since} prefix="Since" />,
          <>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onOpenPerson(p)} disabled={locked} aria-label={`View ${who}'s page`}>
              View page
            </button>
            {onMessage && (
              <button type="button" className="btn btn-sm" onClick={() => onMessage(p)} disabled={locked} aria-label={`Message ${who}`}>
                Message
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => unfollow(p)} disabled={locked} aria-label={`Unfollow ${who}`}>
              {label(`unfollow:${p.userId}`, 'Unfollow', 'Unfollowing…')}
            </button>
          </>,
        )
      case 'requests':
        return row(
          p,
          <When iso={p.since} prefix="Asked" relative />,
          <>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => respond(p, true)} disabled={locked} aria-label={`Accept ${who}'s request`}>
              {label(`accept:${p.userId}`, 'Accept', 'Accepting…')}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => respond(p, false)} disabled={locked} aria-label={`Decline ${who}'s request`}>
              {label(`decline:${p.userId}`, 'Decline', 'Declining…')}
            </button>
          </>,
        )
      case 'requested':
        return row(
          p,
          <When iso={p.since} prefix="Sent" relative />,
          <button type="button" className="btn btn-sm" onClick={() => cancel(p)} disabled={locked} aria-label={`Cancel your request to ${who}`}>
            {label(`cancel:${p.userId}`, 'Cancel request', 'Cancelling…')}
          </button>,
        )
      default:
        return row(
          p,
          <When iso={p.since} prefix="Blocked" />,
          <button type="button" className="btn btn-sm" onClick={() => unblock(p)} disabled={locked} aria-label={`Unblock ${who}`}>
            {label(`unblock:${p.userId}`, 'Unblock', 'Unblocking…')}
          </button>,
        )
    }
  }

  const empty = {
    followers: `No followers yet. Share your username ${at(me.username)} so people can find you and ask to follow you.`,
    following: "You don't follow anyone yet. Find people above and open their profile to follow them.",
    requests: 'No requests right now.',
    requested: 'No requests waiting for an answer.',
    blocked: "You haven't blocked anyone. People you block can't find your profile or send you requests.",
  }[tab]

  const tabs = PEOPLE_TABS.map((t) => ({
    id: t.id,
    label: (
      <>
        <span>{t.label}</span> <span className="tab-count">({counts[t.id] ?? '…'})</span>
      </>
    ),
    attention: t.id === 'requests' && counts.requests > 0,
  }))

  return (
    <section className="card people-page" aria-labelledby={headingId}>
      <h1 id={headingId} className="page-title" tabIndex={-1}>
        People
      </h1>
      <p className="muted intro">
        People who follow you see your job links, applications and referral contacts, never your notes. Nobody can
        change anything on a page they follow.
      </p>

      <PeopleSearch api={api} query={query} onQuery={onQuery} onOpenPerson={onOpenPerson} known={known} />
      {suggestions}

      <Tabs tabs={tabs} current={tab} onChange={onTab} label="People">
        <LiveMessage message={result} ref={resultRef} />
        {!lists ? (
          loadError ? (
            <div className="alert alert-error banner" role="alert">
              <span>{loadError}</span>
              <button type="button" className="btn btn-sm" onClick={reload}>
                Try again
              </button>
            </div>
          ) : (
            <p className="muted" role="status">
              Loading…
            </p>
          )
        ) : (
          <>
            {loadError && (
              <p className="alert alert-error" role="alert">
                Couldn't refresh these lists: {loadError}
              </p>
            )}
            {rows.length ? <ul className="person-list">{rows.map(renderRow)}</ul> : <p className="muted intro">{empty}</p>}
          </>
        )}
      </Tabs>
    </section>
  )
}
