import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { cls } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { Avatar, Headline, displayName } from './Person.jsx'
import { at } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])
const NONE = new Set()

/**
 * "Suggested for you": a few people to follow, picked afresh on every visit (GET /api/suggestions brings a
 * few more than are shown, to fill the gaps). Follow sends a request, and "Not interested" hides someone for
 * good; either way the next one takes their place, and that person is never suggested again.
 *  hide: user ids not to show (people you follow, asked or blocked since this list loaded)
 *  onFollowed: after a request was sent (to refresh your lists)
 *  compact: the Dashboard's version, which stays out of the way: nothing at all when there's nobody to suggest
 *  bare: no card of its own (inside another card, as on the People page)
 */
export function Suggestions({ api, onOpenPerson, onFollowed, hide = NONE, compact = false, bare = false, shown = 4 }) {
  const [list, setList] = useState({ status: 'loading', people: [], error: '' })
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(null) // the outcome of the last Follow / Not interested
  const resultRef = useRef(null)
  const headingId = useId()
  const latest = useRef(0)

  const load = useCallback(async () => {
    const request = ++latest.current
    setList((cur) => ({ ...cur, status: cur.people.length ? 'ready' : 'loading', error: '' }))
    try {
      const res = await api('/api/suggestions')
      if (request === latest.current) setList({ status: 'ready', people: asList(res?.people), error: '' })
    } catch (err) {
      if (request === latest.current) setList((cur) => ({ ...cur, status: cur.people.length ? 'ready' : 'error', error: err.message }))
    }
  }, [api])

  useEffect(() => {
    load()
  }, [load])
  // The card whose button had focus is gone: carry on from the outcome.
  useEffect(() => {
    if (result && (!document.activeElement || document.activeElement === document.body)) resultRef.current?.focus()
  }, [result])

  async function act(person, kind) {
    setBusy(`${kind}:${person.userId}`)
    setResult(null)
    try {
      if (kind === 'follow') {
        const res = await api('/api/friends/request', { method: 'POST', body: { userId: person.userId } })
        setResult({ kind: 'success', text: res?.message || `Request sent to ${at(person.username)}.` })
        onFollowed?.()
      } else {
        await api('/api/suggestions/dismiss', { method: 'POST', body: { userId: person.userId } })
        setResult({ kind: 'success', text: `You won't see ${at(person.username)} in suggestions again.` })
      }
      setList((cur) => ({ ...cur, people: cur.people.filter((p) => p.userId !== person.userId) }))
    } catch (err) {
      setResult({ kind: 'error', text: err.message })
    }
    setBusy('')
  }

  const people = list.people.filter((p) => !hide.has(p.userId)).slice(0, shown)
  if (compact && !people.length && !result) return null

  return (
    <section className={cls(!bare && 'card', 'suggestions', compact && 'suggestions-compact', bare && 'suggestions-bare')} aria-labelledby={headingId}>
      <div className="suggestions-head">
        <h2 id={headingId} className="suggestions-title">
          Suggested for you
        </h2>
        <button type="button" className="btn btn-sm" onClick={load} disabled={list.status === 'loading' || Boolean(busy)}>
          <Icon name="refresh" /> Show others
        </button>
      </div>
      <LiveMessage message={result} ref={resultRef} />
      {list.status === 'loading' && (
        <p className="muted" role="status">
          Finding people…
        </p>
      )}
      {list.status === 'error' && (
        <div className="alert alert-error banner" role="alert">
          <span>{list.error}</span>
          <button type="button" className="btn btn-sm" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {list.status === 'ready' && !people.length && (
        <p className="muted intro">No suggestions right now. As more people join ReferBuddy, you'll find them here.</p>
      )}
      {people.length > 0 && (
        <ul className="suggestion-grid">
          {people.map((p) => {
            const who = at(p.username)
            return (
              <li key={p.userId} className="suggestion-card">
                <button type="button" className="suggestion-open" onClick={() => onOpenPerson(p)} aria-label={`${displayName(p)}, ${who}: open profile`}>
                  <Avatar person={p} large />
                  <span className="person-name">{displayName(p)}</span>
                  {p.name && <span className="muted suggestion-handle">{who}</span>}
                  <Headline person={p} className="suggestion-headline" />
                </button>
                {p.reason && <span className="suggestion-reason">{p.reason}</span>}
                <div className="suggestion-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => act(p, 'follow')}
                    disabled={Boolean(busy)}
                    aria-label={`Follow ${who}`}
                  >
                    {busy === `follow:${p.userId}` ? 'Sending…' : 'Follow'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => act(p, 'dismiss')}
                    disabled={Boolean(busy)}
                    aria-label={`Not interested in ${who}`}
                  >
                    {busy === `dismiss:${p.userId}` ? 'Hiding…' : 'Not interested'}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
