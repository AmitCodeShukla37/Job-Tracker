import { useEffect, useMemo, useRef, useState } from 'react'
import { parseBackup } from '../lib/io.js'
import { countByStatus } from '../lib/jobs.js'
import { useJobStore } from '../useJobStore.js'
import { AccountMenu, AccountPage } from './Account.jsx'
import { AdminPage } from './Admin.jsx'
import { DataPanel } from './DataPanel.jsx'
import { Icon } from './Icon.jsx'
import { JobForm } from './JobForm.jsx'
import { JobList } from './JobList.jsx'
import { MessagesPage } from './Messages.jsx'
import { NotificationBell, useNotifications } from './Notifications.jsx'
import { PeoplePage, usePeople } from './People.jsx'
import { ProfileHeader, plural } from './Person.jsx'
import { PersonPage } from './PersonPage.jsx'
import { Pipeline } from './Pipeline.jsx'
import Profile from './Profile.jsx'
import { QuickCheck } from './QuickCheck.jsx'
import { StatusManager } from './StatusManager.jsx'
import { Suggestions } from './Suggestions.jsx'

// Where the earlier browser-only version kept its data. Whoever signs in on this browser is offered
// it, and on a shared computer it may be someone else's: so it is removed once imported (or once
// someone says it isn't theirs), and "Not now" only hides it from that account, for a while.
// The done flag stops the offer too (earlier versions set it and kept the copy).
const BROWSER_DATA_KEY = 'job-tracker:v1'
const BROWSER_DATA_DONE_KEY = 'job-tracker:v1:imported'
const notNowKey = (userId) => `job-tracker:v1:not-now:${userId}` // hidden from that account until this time (ms)
const NOT_NOW_DAYS = 7

function readBrowserData(userId) {
  try {
    const raw = localStorage.getItem(BROWSER_DATA_KEY)
    if (!raw || localStorage.getItem(BROWSER_DATA_DONE_KEY)) return null
    if (Number(localStorage.getItem(notNowKey(userId))) > Date.now()) return null
    const data = parseBackup(raw)
    return data.jobs.length ? data : null
  } catch {
    return null
  }
}

// When the People lists couldn't be loaded at all (a network blip, a server hiccup), they are tried
// again by themselves, waiting longer each time: the follower counts and the requests badge need them.
const PEOPLE_RETRY_DELAYS = [5000, 15000, 60000] // ms; then once a minute

/** Everyone already on your lists (followed, asked, blocked): not shown among the suggestions. */
const knownIds = (lists) => new Set(lists ? [...lists.following, ...lists.requested, ...lists.blocked].map((p) => p.userId) : [])

/**
 * A main navigation entry. badge: a count that needs attention (shown when > 0); badgeText says what
 * it counts, for screen readers (e.g. "2 requests waiting").
 */
function NavItem({ icon, label, current, badge = 0, badgeText = '', onClick }) {
  return (
    <button
      type="button"
      className="nav-item"
      aria-current={current ? 'page' : undefined}
      aria-label={badge > 0 ? `${label}, ${badgeText}` : undefined}
      onClick={onClick}
    >
      <Icon name={icon} size={18} />
      <span>{label}</span>
      {badge > 0 && (
        <span className="count-badge nav-badge" aria-hidden="true">
          {badge > 9 ? '9+' : badge}
        </span>
      )}
    </button>
  )
}

/**
 * Everything after signing in. Pages (no router; the page lives in state):
 *  { name: 'dashboard' }                   your jobs
 *  { name: 'people', tab, query }          followers / following / requests / sent / blocked, and search
 *  { name: 'person', person, back }        someone's profile (back: the page it was opened from)
 *  { name: 'messages', chatWith }          conversations; chatWith: the open one's user id, or null
 *  { name: 'profile' }                     your profile overview
 *  { name: 'account' }                     name, username, email, password
 *  { name: 'admin' }                       admins only
 * notice: { kind, text } to show above every page (e.g. the outcome of an email confirmation link); onDismissNotice.
 */
export function Dashboard({ session, notice = null, onDismissNotice }) {
  const { user, backend, api } = session
  const isAdmin = user.role === 'admin'
  const { loading, jobs, statuses, error, clearError, actions } = useJobStore(backend)
  const people = usePeople(api, () => session.refresh().catch(() => {}))
  const notifications = useNotifications(api) // the bell, and the unread-messages badge
  const unreadMessages = notifications.unreadMessages
  const [page, setPage] = useState({ name: 'dashboard' })
  const [editing, setEditing] = useState(null) // { jobId } to edit, { prefill } to add
  const [panel, setPanel] = useState(null) // 'statuses' | 'data'
  const [filter, setFilter] = useState('all')
  const [toast, setToast] = useState('')
  const [browserData, setBrowserData] = useState(() => readBrowserData(user.id))
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const mainRef = useRef(null)
  const pageKey = page.name === 'person' ? `person:${page.person.userId}` : page.name
  const shownPage = useRef(pageKey)

  const statusById = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses])
  const counts = useMemo(() => countByStatus(jobs), [jobs])
  const activeFilter = filter === 'all' || statusById.has(filter) ? filter : 'all'
  const editingJob = editing?.jobId ? jobs.find((j) => j.id === editing.jobId) : null
  const requests = people.counts.requests || 0
  const followCounts = people.lists ? { followers: people.lists.followers.length, following: people.lists.following.length } : null
  const peopleFailed = !people.lists && Boolean(people.error) // not loading any more: say so, don't show "loading"
  const reloadPeople = people.reload

  useEffect(() => {
    if (!toast) return undefined
    const t = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(t)
  }, [toast])

  // The tab's title shows how many notifications are new, so they're noticed from another tab too.
  const unseen = notifications.enabled ? notifications.unseen : 0
  useEffect(() => {
    document.title = unseen > 0 ? `(${unseen > 9 ? '9+' : unseen}) ReferBuddy` : 'ReferBuddy'
    return () => {
      document.title = 'ReferBuddy'
    }
  }, [unseen])

  // A follow request came in (or was withdrawn) since the People lists loaded: reload them for the badge.
  const requestsNow = notifications.requests
  const listedRequests = people.lists ? people.lists.requests.length : null
  useEffect(() => {
    if (listedRequests !== null && requestsNow !== listedRequests) reloadPeople()
  }, [requestsNow]) // only when the server's count changes, not every time the lists do

  // Retry while the lists are missing; once they load, peopleFailed turns false and this stops.
  useEffect(() => {
    if (!peopleFailed) return undefined
    let stopped = false
    let timer
    const retry = (attempt) => {
      timer = setTimeout(async () => {
        await reloadPeople()
        if (!stopped) retry(attempt + 1)
      }, PEOPLE_RETRY_DELAYS[Math.min(attempt, PEOPLE_RETRY_DELAYS.length - 1)])
    }
    retry(0)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [peopleFailed, reloadPeople])

  // A new page: if the control that opened it is gone (focus fell back to the page), continue from
  // the new page's heading. Choosing a page in the navigation keeps focus there.
  useEffect(() => {
    if (shownPage.current === pageKey) return
    shownPage.current = pageKey
    const active = document.activeElement
    if (active && active !== document.body && document.contains(active)) return
    const heading = mainRef.current?.querySelector('h1[tabindex]')
    ;(heading || mainRef.current)?.focus()
  }, [pageKey])

  const goTo = (name) => setPage({ name })
  const openPeople = (tab) =>
    setPage((cur) => ({ name: 'people', tab: tab || (requests ? 'requests' : 'followers'), query: cur.name === 'people' ? cur.query : '' }))
  // What is already known about them (photo and headline too), shown while their profile loads.
  const openPerson = ({ userId, username, name, avatarVersion, company, jobTitle, college }) =>
    setPage((cur) => ({ name: 'person', person: { userId, username, name, avatarVersion, company, jobTitle, college }, back: cur }))
  const updatePage = (changes) => setPage((cur) => ({ ...cur, ...changes }))
  const openChat = (person) => setPage({ name: 'messages', chatWith: person?.userId ?? null })

  /** A notification in the bell: go to what it is about. */
  function openNotification(item) {
    if (item.type === 'message') openChat(item.person)
    else if (item.type === 'request') openPeople('requests')
    else openPerson(item.person)
  }
  /** Saves the bell / away-email settings, then asks for the notifications again (the bell may appear or go). */
  async function changeNotifications(changes) {
    const saved = await session.changeNotifications(changes)
    notifications.refresh()
    return saved
  }

  const openJob = (job) => setEditing({ jobId: job.id })
  const addJob = (prefill = {}) => setEditing({ prefill })

  /** Resolves to true when saved; on failure the form stays open with what was typed. */
  async function saveJob(changes) {
    const form = editing
    const saved = editingJob ? await actions.updateJob(editingJob.id, changes) : await actions.addJob(changes)
    if (!saved) return false
    clearError() // an earlier failure's banner would contradict this success
    setToast(editingJob ? 'Changes saved' : 'Job added')
    setEditing((current) => (current === form ? null : current)) // never close a form opened since
    return true
  }

  function deleteJob(job) {
    if (!window.confirm(`Delete "${job.role}" at ${job.company}? This can't be undone.`)) return
    actions.deleteJob(job.id)
    setEditing(null)
    setToast('Job deleted')
  }

  async function importBrowserData() {
    const question =
      `Import ${plural(browserData.jobs.length, 'job')} into your account?\n\n` +
      'Only do this if this copy is yours: people who follow you will see what you import (never the notes). ' +
      "Once it's imported, it's removed from this browser."
    if (!window.confirm(question)) return
    const result = actions.importData(browserData, 'merge')
    setBrowserData(null)
    if (await result.saved) {
      try {
        // Your account has them now: don't leave a copy (notes and all) in a browser others may use.
        localStorage.removeItem(BROWSER_DATA_KEY)
        localStorage.setItem(BROWSER_DATA_DONE_KEY, new Date().toISOString())
      } catch {
        // storage blocked: the offer may show again, and importing twice changes nothing
      }
      clearError()
      setToast(`Imported ${result.added} job${result.added === 1 ? '' : 's'}`)
    } else {
      setBrowserData(readBrowserData(user.id)) // offer it again
    }
  }

  /** Hides the offer from this account for a while; anyone else signing in here still sees it. */
  function notNowBrowserData() {
    try {
      localStorage.setItem(notNowKey(user.id), String(Date.now() + NOT_NOW_DAYS * 24 * 60 * 60 * 1000))
    } catch {
      // storage blocked: it's offered again next time
    }
    setBrowserData(null)
  }

  /** "Not mine": deletes the copy, so nobody signing in here is offered someone else's jobs again. */
  function removeBrowserData() {
    const question =
      `Remove this copy of ${plural(browserData.jobs.length, 'job')} from this browser?\n\n` +
      "Nobody can import it after that, including whoever saved it. This can't be undone."
    if (!window.confirm(question)) return
    try {
      localStorage.removeItem(BROWSER_DATA_KEY)
    } catch {
      // storage blocked: then it couldn't have been read either
    }
    setBrowserData(null)
    setToast('Removed from this browser')
  }

  /** Signing out can fail (e.g. the server can't be reached): then you are still signed in, and told so. */
  async function signOut() {
    setSignOutError('')
    setSigningOut(true)
    try {
      await session.signOut()
    } catch (err) {
      setSignOutError(`Couldn't sign out, so you're still signed in. ${err.message}`)
      setSigningOut(false)
    }
  }

  const onDashboard = page.name === 'dashboard'

  return (
    <div className="app">
      <header className="topbar">
        <div className="container topbar-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <Icon name="briefcase" size={18} />
            </span>
            <span>ReferBuddy</span>
          </div>
          <div className="topbar-actions">
            {onDashboard && (
              <>
                <button type="button" className="btn" onClick={() => setPanel('statuses')} title="Manage statuses" disabled={loading}>
                  <Icon name="tag" /> <span className="hide-sm">Statuses</span>
                </button>
                <button type="button" className="btn" onClick={() => setPanel('data')} title="Backup & data" disabled={loading}>
                  <Icon name="database" /> <span className="hide-sm">Data</span>
                </button>
                <button type="button" className="btn btn-primary" onClick={() => addJob()} disabled={loading} title="Add job">
                  <Icon name="plus" /> <span className="hide-xs">Add job</span>
                </button>
              </>
            )}
            <NotificationBell notifications={notifications} onOpen={openNotification} onSettings={() => goTo('account')} />
            <AccountMenu user={user} signingOut={signingOut} onAccount={() => goTo('account')} onSignOut={signOut} />
          </div>
        </div>
        <nav className="container mainnav" aria-label="Main">
          <NavItem icon="home" label="Dashboard" current={onDashboard} onClick={() => goTo('dashboard')} />
          <NavItem
            icon="users"
            label="People"
            current={page.name === 'people' || page.name === 'person'}
            badge={requests}
            badgeText={`${plural(requests, 'request')} waiting`}
            onClick={() => openPeople()}
          />
          <NavItem
            icon="chat"
            label="Messages"
            current={page.name === 'messages'}
            badge={unreadMessages}
            badgeText={plural(unreadMessages, 'unread message')}
            onClick={() => openChat(null)}
          />
          <NavItem icon="user" label="Profile" current={page.name === 'profile'} onClick={() => goTo('profile')} />
          {isAdmin && <NavItem icon="shield" label="Admin" current={page.name === 'admin'} onClick={() => goTo('admin')} />}
        </nav>
      </header>

      <main ref={mainRef} className="container content" tabIndex={-1}>
        {notice && (
          <div className={`alert banner ${notice.kind === 'error' ? 'alert-error' : notice.kind === 'success' ? 'alert-success' : ''}`} role="status">
            <span>{notice.text}</span>
            {onDismissNotice && (
              <button type="button" className="btn btn-sm" onClick={onDismissNotice}>
                Dismiss
              </button>
            )}
          </div>
        )}
        {signOutError && (
          <div className="alert alert-error banner" role="alert">
            <span>{signOutError}</span>
            <button type="button" className="btn btn-sm" onClick={() => setSignOutError('')}>
              Dismiss
            </button>
          </div>
        )}
        {error && (
          <div className="alert alert-error banner" role="alert">
            <span>{error}</span>
            <button type="button" className="btn btn-sm" onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}

        {onDashboard && (
          <>
            <ProfileHeader person={user}>
              <p className="profile-counts">
                {peopleFailed ? (
                  <>
                    <span>Couldn't load follower counts.</span>
                    <button type="button" className="link-btn" onClick={reloadPeople}>
                      Try again
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="link-btn" onClick={() => openPeople('followers')}>
                      {followCounts ? plural(followCounts.followers, 'follower') : 'Followers'}
                    </button>
                    <span aria-hidden="true"> · </span>
                    <button type="button" className="link-btn" onClick={() => openPeople('following')}>
                      {followCounts ? `${followCounts.following} following` : 'Following'}
                    </button>
                  </>
                )}
                {requests > 0 && (
                  <button type="button" className="pill-attention" onClick={() => openPeople('requests')}>
                    {plural(requests, 'request')} waiting
                  </button>
                )}
              </p>
            </ProfileHeader>
            {browserData && !loading && (
              <div className="alert banner banner-wrap" role="status">
                <span>
                  <strong>{plural(browserData.jobs.length, 'job')}</strong> from the earlier browser-only version{' '}
                  {browserData.jobs.length === 1 ? 'is' : 'are'} saved in this browser, possibly by someone else. Import
                  this copy only if it's yours: people who follow you will see what you import (never the notes).
                </span>
                <span className="btn-row">
                  <button type="button" className="btn btn-sm btn-primary" onClick={importBrowserData}>
                    Import into my account
                  </button>
                  <button type="button" className="btn btn-sm" onClick={notNowBrowserData}>
                    Not now
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost-danger" onClick={removeBrowserData}>
                    Not mine – remove from this browser
                  </button>
                </span>
              </div>
            )}
            <Suggestions api={api} onOpenPerson={openPerson} onFollowed={reloadPeople} hide={knownIds(people.lists)} compact />
            {loading ? (
              <div className="card loading" role="status">
                Loading your jobs…
              </div>
            ) : (
              <>
                <QuickCheck jobs={jobs} statusById={statusById} onOpen={openJob} onAdd={addJob} />
                <Pipeline jobs={jobs} statuses={statuses} counts={counts} filter={activeFilter} onFilter={setFilter} />
                <JobList
                  jobs={jobs}
                  statuses={statuses}
                  statusById={statusById}
                  filter={activeFilter}
                  onClearFilter={() => setFilter('all')}
                  onOpen={openJob}
                  onStatusChange={actions.setStatus}
                  onDelete={deleteJob}
                  onAdd={() => addJob()}
                />
              </>
            )}
          </>
        )}

        {page.name === 'people' && (
          <PeoplePage
            people={people}
            api={api}
            me={user}
            tab={page.tab}
            onTab={(tab) => updatePage({ tab })}
            query={page.query}
            onQuery={(query) => updatePage({ query })}
            onOpenPerson={openPerson}
            onMessage={openChat}
            suggestions={<Suggestions api={api} onOpenPerson={openPerson} onFollowed={reloadPeople} hide={knownIds(people.lists)} bare />}
          />
        )}

        {page.name === 'person' && (
          <PersonPage
            key={page.person.userId}
            person={page.person}
            api={api}
            onBack={() => setPage(page.back || { name: 'dashboard' })}
            onChanged={people.reload}
            onMessage={openChat}
          />
        )}

        {page.name === 'messages' && (
          <MessagesPage
            api={api}
            me={user.id}
            chatWith={page.chatWith ?? null}
            onChatWith={(userId) => setPage({ name: 'messages', chatWith: userId })}
            onOpenPerson={openPerson}
            onUnread={notifications.setUnreadMessages}
          />
        )}

        {page.name === 'profile' &&
          (loading ? (
            <div className="card loading" role="status">
              Loading your profile…
            </div>
          ) : (
            <Profile
              person={{ ...user, memberSince: user.createdAt }}
              counts={followCounts}
              countsFailed={peopleFailed}
              onRetryCounts={reloadPeople}
              jobs={jobs}
              statuses={statuses}
              onOpenPeople={openPeople}
            />
          ))}

        {page.name === 'account' && (
          <AccountPage
            user={user}
            api={api}
            onChangeName={session.changeName}
            onChangePhoto={session.changePhoto}
            onChangeDetails={session.changeDetails}
            onChangeUsername={session.changeUsername}
            onChangePassword={session.changePassword}
            onChangePresence={session.changePresence}
            canEmail={session.canEmail}
            onChangeNotifications={changeNotifications}
            onChangeSuggestMe={session.changeSuggestMe}
            onConfirmEmail={session.confirmEmail}
          />
        )}

        {page.name === 'admin' && isAdmin && <AdminPage api={api} me={user} onChanged={reloadPeople} />}
      </main>

      {editing && (!editing.jobId || editingJob) && (
        <JobForm
          key={editing.jobId || 'new'}
          job={editingJob}
          prefill={editing.prefill}
          jobs={jobs}
          statuses={statuses}
          statusById={statusById}
          onSave={saveJob}
          onDelete={deleteJob}
          onOpenJob={openJob}
          onClose={() => setEditing(null)}
        />
      )}
      {panel === 'statuses' && (
        <StatusManager
          statuses={statuses}
          counts={counts}
          onSave={actions.saveStatuses}
          onDelete={actions.deleteStatus}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'data' && (
        <DataPanel
          user={user}
          jobs={jobs}
          statuses={statuses}
          statusById={statusById}
          onImport={actions.importData}
          onClose={() => setPanel(null)}
        />
      )}

      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  )
}
