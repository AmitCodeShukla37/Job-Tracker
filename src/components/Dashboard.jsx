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
import { PeoplePage, usePeople } from './People.jsx'
import { ProfileHeader, plural } from './Person.jsx'
import { PersonPage } from './PersonPage.jsx'
import { Pipeline } from './Pipeline.jsx'
import Profile from './Profile.jsx'
import { QuickCheck } from './QuickCheck.jsx'
import { StatusManager } from './StatusManager.jsx'

// Where the earlier browser-only version kept its data. The copy is kept after importing
// (nothing is deleted); the second key just stops the offer from reappearing.
const BROWSER_DATA_KEY = 'job-tracker:v1'
const BROWSER_DATA_DONE_KEY = 'job-tracker:v1:imported'

function readBrowserData() {
  try {
    const raw = localStorage.getItem(BROWSER_DATA_KEY)
    if (!raw || localStorage.getItem(BROWSER_DATA_DONE_KEY)) return null
    const data = parseBackup(raw)
    return data.jobs.length ? data : null
  } catch {
    return null
  }
}

/** A main navigation entry. badge: a count that needs attention (shown, and said, when > 0). */
function NavItem({ icon, label, current, badge = 0, onClick }) {
  return (
    <button
      type="button"
      className="nav-item"
      aria-current={current ? 'page' : undefined}
      aria-label={badge > 0 ? `${label}, ${plural(badge, 'request')} waiting` : undefined}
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
 *  { name: 'profile' }                     your profile overview
 *  { name: 'account' }                     name, username, email, password
 *  { name: 'admin' }                       admins only
 */
export function Dashboard({ session }) {
  const { user, backend, api } = session
  const isAdmin = user.role === 'admin'
  const { loading, jobs, statuses, error, clearError, actions } = useJobStore(backend)
  const people = usePeople(api, () => session.refresh().catch(() => {}))
  const [page, setPage] = useState({ name: 'dashboard' })
  const [editing, setEditing] = useState(null) // { jobId } to edit, { prefill } to add
  const [panel, setPanel] = useState(null) // 'statuses' | 'data'
  const [filter, setFilter] = useState('all')
  const [toast, setToast] = useState('')
  const [browserData, setBrowserData] = useState(readBrowserData)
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

  useEffect(() => {
    if (!toast) return undefined
    const t = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(t)
  }, [toast])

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
  const openPerson = (person) =>
    setPage((cur) => ({ name: 'person', person: { userId: person.userId, username: person.username, name: person.name }, back: cur }))
  const updatePage = (changes) => setPage((cur) => ({ ...cur, ...changes }))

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
    const result = actions.importData(browserData, 'merge')
    setBrowserData(null)
    if (await result.saved) {
      try {
        localStorage.setItem(BROWSER_DATA_DONE_KEY, new Date().toISOString())
      } catch {
        // storage blocked: the offer may show again, and importing twice changes nothing
      }
      clearError()
      setToast(`Imported ${result.added} job${result.added === 1 ? '' : 's'}`)
    } else {
      setBrowserData(readBrowserData()) // offer it again
    }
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
            <span>Job Tracker</span>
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
            onClick={() => openPeople()}
          />
          <NavItem icon="user" label="Profile" current={page.name === 'profile'} onClick={() => goTo('profile')} />
          {isAdmin && <NavItem icon="shield" label="Admin" current={page.name === 'admin'} onClick={() => goTo('admin')} />}
        </nav>
      </header>

      <main ref={mainRef} className="container content" tabIndex={-1}>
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
                <button type="button" className="link-btn" onClick={() => openPeople('followers')}>
                  {followCounts ? plural(followCounts.followers, 'follower') : 'Followers'}
                </button>
                <span aria-hidden="true"> · </span>
                <button type="button" className="link-btn" onClick={() => openPeople('following')}>
                  {followCounts ? `${followCounts.following} following` : 'Following'}
                </button>
                {requests > 0 && (
                  <button type="button" className="pill-attention" onClick={() => openPeople('requests')}>
                    {plural(requests, 'request')} waiting
                  </button>
                )}
              </p>
            </ProfileHeader>
            {browserData && !loading && (
              <div className="alert banner" role="status">
                <span>
                  <strong>
                    {browserData.jobs.length} job{browserData.jobs.length === 1 ? '' : 's'}
                  </strong>{' '}
                  from the earlier browser-only version {browserData.jobs.length === 1 ? 'is' : 'are'} still saved in this
                  browser.
                </span>
                <span className="btn-row">
                  <button type="button" className="btn btn-sm btn-primary" onClick={importBrowserData}>
                    Import into my account
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setBrowserData(null)}>
                    Not now
                  </button>
                </span>
              </div>
            )}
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
          />
        )}

        {page.name === 'person' && (
          <PersonPage
            key={page.person.userId}
            person={page.person}
            api={api}
            onBack={() => setPage(page.back || { name: 'dashboard' })}
            onChanged={people.reload}
          />
        )}

        {page.name === 'profile' &&
          (loading ? (
            <div className="card loading" role="status">
              Loading your profile…
            </div>
          ) : (
            <Profile
              person={{ name: user.name, username: user.username, email: user.email, memberSince: user.createdAt }}
              counts={followCounts}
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
            onChangeUsername={session.changeUsername}
            onChangePassword={session.changePassword}
          />
        )}

        {page.name === 'admin' && isAdmin && <AdminPage api={api} me={user} />}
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
