import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { countByStatus } from '../lib/jobs.js'
import { Icon } from './Icon.jsx'
import { JobList } from './JobList.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { MoreMenu, ProfileHeader, displayName, plural } from './Person.jsx'
import { Pipeline } from './Pipeline.jsx'
import { AvatarWithPresence, PresenceText } from './Presence.jsx'
import Profile from './Profile.jsx'
import { Tabs } from './Tabs.jsx'
import { at } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])

/** Their jobs, read-only, laid out like your own dashboard: stats, status filters, search and the table. */
function SharedApplications({ owner, statuses, jobs }) {
  const [filter, setFilter] = useState('all')
  const statusById = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses])
  const counts = useMemo(() => countByStatus(jobs), [jobs])
  const activeFilter = filter === 'all' || statusById.has(filter) ? filter : 'all'
  return (
    <div className="stack">
      <Pipeline jobs={jobs} statuses={statuses} counts={counts} filter={activeFilter} onFilter={setFilter} readOnly />
      <JobList
        jobs={jobs}
        statuses={statuses}
        statusById={statusById}
        filter={activeFilter}
        onClearFilter={() => setFilter('all')}
        readOnly
        owner={owner}
      />
    </div>
  )
}

const VIEW_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'applications', label: 'Applications' },
]

/**
 * What each successful action proves about how you stand with them, shown at once rather than left
 * to the reload after it: that reload can fail (e.g. 429), and their applications must not stay on
 * screen after you unfollow or block them, nor their online status after you block them (it is never
 * shown across a block). The reload then brings the exact counts.
 */
const PROVEN = {
  unfollow: { following: 'no', canView: false },
  cancel: { following: 'no', canView: false },
  block: { blocked: true, following: 'no', followsYou: false, requestedYou: false, canView: false, presence: null },
  accept: { requestedYou: false, followsYou: true },
  decline: { requestedYou: false },
  unblock: { blocked: false },
}

/**
 * Someone's profile, by userId: their username can change while it is open, so the latest one from
 * the server is shown. The header is always there; their applications only once they let you follow
 * them. A profile that doesn't exist for you (or whose owner blocked you) just "doesn't exist".
 *  person: what was known when it was opened ({ userId, username?, name?, avatarVersion?, company?, jobTitle?, college? })
 *  onChanged: following or blocking changed (reload the People lists)
 */
export function PersonPage({ person, api, onBack, onChanged, onMessage }) {
  const { userId } = person
  const [profile, setProfile] = useState(null)
  const [missing, setMissing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [shared, setShared] = useState(null) // { statuses, jobs } once you may see them
  const [sharedError, setSharedError] = useState('')
  const [tab, setTab] = useState('overview')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState(null)
  const latest = useRef(0)
  const messageRef = useRef(null)
  const missingRef = useRef(null)
  const changed = useRef(onChanged) // also when their side changed (they removed or blocked you)
  changed.current = onChanged
  const headingId = useId()

  const load = useCallback(async () => {
    const request = ++latest.current
    const stale = () => request !== latest.current
    let p
    try {
      p = await api(`/api/people/${encodeURIComponent(userId)}`)
    } catch (err) {
      if (stale()) return
      if (err.status === 404) {
        setMissing(true)
        changed.current()
      } else setLoadError(err.message)
      return
    }
    if (stale()) return
    setProfile(p)
    setMissing(false)
    setLoadError('')
    if (!p?.canView) {
      setShared(null)
      return
    }
    try {
      const data = await api(`/api/friends/${encodeURIComponent(userId)}/applications`)
      if (stale()) return
      setShared({ statuses: asList(data?.statuses), jobs: asList(data?.jobs) })
      setSharedError('')
      const owner = data?.owner
      if (owner) setProfile((cur) => cur && { ...cur, username: owner.username || cur.username, name: owner.name ?? cur.name })
    } catch (err) {
      if (stale()) return
      if (err.status === 404) {
        setMissing(true)
        changed.current()
      } else if (err.status === 403) {
        // They no longer let you follow them (err.data.locked): show the profile as private.
        setShared(null)
        setProfile((cur) => cur && { ...cur, canView: false, following: cur.following === 'yes' ? 'no' : cur.following })
        changed.current()
      } else setSharedError(err.message)
    }
  }, [api, userId])

  useEffect(() => {
    load()
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      latest.current++ // ignore replies for a page that is gone
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  useEffect(() => {
    if (missing) missingRef.current?.focus()
  }, [missing])
  // Accepting or declining removes the buttons: carry on from the outcome.
  useEffect(() => {
    if (message && (!document.activeElement || document.activeElement === document.body)) messageRef.current?.focus()
  }, [message])

  const shown = profile ? { ...person, ...profile } : person
  const who = shown.username ? at(shown.username) : 'them'

  /** Send one action about this person, then show the outcome and load the profile again. */
  async function act(key, path, body, success, question) {
    if (question && !window.confirm(question)) return
    setBusy(key)
    setMessage(null)
    let outcome
    try {
      const res = await api(path, { method: 'POST', body })
      outcome = { kind: 'success', text: typeof success === 'function' ? success(res) : success }
      const proven = PROVEN[key]
      if (proven) setProfile((cur) => cur && { ...cur, ...proven })
      if (proven?.canView === false) setShared(null) // their applications go with your access
    } catch (err) {
      outcome = { kind: 'error', text: err.message } // e.g. 409 "You've blocked @x. Unblock them first."
    }
    await load()
    setBusy('')
    setMessage(outcome)
    onChanged()
  }

  const follow = () => act('follow', '/api/friends/request', { userId }, (res) => res?.message || `Request sent to ${who}.`)
  const cancel = () => act('cancel', '/api/friends/cancel', { userId }, `Your request to ${who} was cancelled.`)
  const unfollow = () =>
    act('unfollow', '/api/friends/unfollow', { userId }, `You no longer follow ${who}.`, `Unfollow ${who}? You won't see their page any more unless they accept a new request.`)
  const respond = (accept) =>
    act(
      accept ? 'accept' : 'decline',
      '/api/friends/respond',
      { userId, accept },
      accept ? `${who} now follows you and can see your page.` : `You declined ${who}'s request.`,
    )
  const block = () =>
    act(
      'block',
      '/api/friends/block',
      { userId },
      `You blocked ${who}.`,
      `Block ${who}?\n\n${who} won't be able to find your profile (it will say it doesn't exist), see your applications or send you requests. Any following between you ends.`,
    )
  const unblock = () => act('unblock', '/api/friends/unblock', { userId }, `You unblocked ${who}.`)

  const back = (
    <button type="button" className="btn btn-sm" onClick={onBack}>
      <Icon name="back" /> Back
    </button>
  )

  if (missing) {
    return (
      <section className="card empty">
        <h1 ref={missingRef} tabIndex={-1} className="page-title">
          This profile doesn't exist.
        </h1>
        {back}
      </section>
    )
  }

  // One button whose meaning follows the state, so focus stays on it when the state changes.
  let primary = null
  if (profile && !profile.isYou && !profile.blocked) {
    if (profile.following === 'yes') {
      primary = { key: 'unfollow', text: 'Following', className: 'btn', onClick: unfollow, label: `Following ${who}. Select to unfollow.` }
    } else if (profile.following === 'requested') {
      primary = { key: 'cancel', text: 'Requested', className: 'btn', onClick: cancel, label: `Requested. Select to cancel your request to ${who}.` }
    } else {
      primary = { key: 'follow', text: profile.followsYou ? 'Follow back' : 'Follow', className: 'btn btn-primary', onClick: follow }
    }
  }
  // You can message each other while one of you follows the other (an accepted follow).
  const canMessage = Boolean(profile && !profile.isYou && !profile.blocked && (profile.following === 'yes' || profile.followsYou))
  const locked = Boolean(busy)
  // A reload that failed once the page was shown: say so, or the old state looks current.
  const refreshError = profile && (loadError || (shared && sharedError))

  return (
    <div className="stack">
      <ProfileHeader
        person={shown}
        avatar={<AvatarWithPresence person={shown} presence={profile?.presence} large />}
        badges={
          <>
            <PresenceText presence={profile?.presence} />
            {profile?.followsYou && <span className="tag">Follows you</span>}
            {profile?.canView && !profile.isYou && (
              <span className="tag tag-accent">
                <Icon name="eye" size={12} /> View only
              </span>
            )}
          </>
        }
        actions={
          <>
            {back}
            {primary && (
              <button type="button" className={primary.className} onClick={primary.onClick} disabled={locked} aria-label={primary.label}>
                {busy === primary.key ? 'Saving…' : primary.text}
              </button>
            )}
            {canMessage && onMessage && (
              <button type="button" className="btn" onClick={() => onMessage(profile)} disabled={locked} aria-label={`Message ${who}`}>
                <Icon name="chat" /> Message
              </button>
            )}
            {profile && !profile.isYou && (
              <MoreMenu
                label={`More options for ${who}`}
                items={[
                  profile.blocked
                    ? { label: `Unblock ${who}`, icon: 'ban', onSelect: unblock }
                    : { label: `Block ${who}`, icon: 'ban', danger: true, onSelect: block },
                ]}
              />
            )}
          </>
        }
      >
        {profile && (
          <p className="profile-counts">
            {plural(profile.followerCount ?? 0, 'follower')} · {profile.followingCount ?? 0} following
          </p>
        )}
        {profile?.requestedYou && (
          <div className="request-note">
            <span>{who} asked to follow you.</span>
            <span className="btn-row">
              <button type="button" className="btn btn-sm btn-primary" onClick={() => respond(true)} disabled={locked} aria-label={`Accept ${who}'s request`}>
                {busy === 'accept' ? 'Accepting…' : 'Accept'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => respond(false)} disabled={locked} aria-label={`Decline ${who}'s request`}>
                {busy === 'decline' ? 'Declining…' : 'Decline'}
              </button>
            </span>
          </div>
        )}
      </ProfileHeader>

      <LiveMessage message={message} ref={messageRef} />
      {refreshError && (
        <div className="alert alert-error banner" role="alert">
          <span>Couldn't refresh this page: {refreshError}</span>
          <button type="button" className="btn btn-sm" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {!profile ? (
        loadError ? (
          <div className="alert alert-error banner" role="alert">
            <span>{loadError}</span>
            <button type="button" className="btn btn-sm" onClick={load}>
              Try again
            </button>
          </div>
        ) : (
          <div className="card loading" role="status">
            Loading {who === 'them' ? 'profile' : `${who}'s profile`}…
          </div>
        )
      ) : profile.canView ? (
        <section className="unlocked" aria-labelledby={headingId}>
          <h2 id={headingId} className="sr-only">
            {displayName(shown)}'s page
          </h2>
          <Tabs tabs={VIEW_TABS} current={tab} onChange={setTab} label={`${displayName(shown)}'s page`} className="tabs-inline">
            {!shared ? (
              sharedError ? (
                <div className="alert alert-error banner" role="alert">
                  <span>{sharedError}</span>
                  <button type="button" className="btn btn-sm" onClick={load}>
                    Try again
                  </button>
                </div>
              ) : (
                <p className="muted loading" role="status">
                  Loading…
                </p>
              )
            ) : tab === 'overview' ? (
              <Profile
                person={{ name: shown.name, username: shown.username }}
                counts={{ followers: profile.followerCount ?? 0, following: profile.followingCount ?? 0 }}
                jobs={shared.jobs}
                statuses={shared.statuses}
                readOnly
                details={false}
              />
            ) : (
              <SharedApplications owner={displayName(shown)} statuses={shared.statuses} jobs={shared.jobs} />
            )}
          </Tabs>
        </section>
      ) : (
        <section className="card locked-panel" aria-labelledby={headingId}>
          <Icon name={profile.blocked ? 'ban' : 'lock'} size={28} />
          {profile.blocked ? (
            <>
              <h2 id={headingId}>You've blocked {who}.</h2>
              <p className="muted">They can't find your profile, see your applications or send you requests.</p>
              <button type="button" className="btn" onClick={unblock} disabled={locked}>
                {busy === 'unblock' ? 'Unblocking…' : `Unblock ${who}`}
              </button>
            </>
          ) : (
            <>
              <h2 id={headingId}>This profile is private.</h2>
              <p className="muted">
                {profile.following === 'requested'
                  ? `Your request is waiting for ${who}'s answer. Once they accept, you'll see their applications, job links and referral contacts here.`
                  : `Follow ${who} to see their applications, job links and referral contacts.`}
              </p>
            </>
          )}
        </section>
      )}
    </div>
  )
}
