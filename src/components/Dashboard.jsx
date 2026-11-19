import { useEffect, useMemo, useState } from 'react'
import { parseBackup } from '../lib/io.js'
import { countByStatus } from '../lib/jobs.js'
import { useJobStore } from '../useJobStore.js'
import { DataPanel } from './DataPanel.jsx'
import { Icon } from './Icon.jsx'
import { JobForm } from './JobForm.jsx'
import { JobList } from './JobList.jsx'
import { Pipeline } from './Pipeline.jsx'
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

function Account({ user, onSignOut }) {
  const initial = user.email.trim().charAt(0).toUpperCase() || '?'
  return (
    <div className="account">
      <span className="avatar" aria-hidden="true">
        {initial}
      </span>
      <span className="account-email hide-sm" title={user.email}>
        {user.email}
      </span>
      <button type="button" className="icon-btn" onClick={onSignOut} aria-label="Sign out" title="Sign out">
        <Icon name="logout" />
      </button>
    </div>
  )
}

export function Dashboard({ session }) {
  const { user, backend, signOut } = session
  const { loading, jobs, statuses, error, clearError, actions } = useJobStore(backend)
  const [editing, setEditing] = useState(null) // { jobId } to edit, { prefill } to add
  const [panel, setPanel] = useState(null) // 'statuses' | 'data'
  const [filter, setFilter] = useState('all')
  const [toast, setToast] = useState('')
  const [browserData, setBrowserData] = useState(readBrowserData)

  const statusById = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses])
  const counts = useMemo(() => countByStatus(jobs), [jobs])
  const activeFilter = filter === 'all' || statusById.has(filter) ? filter : 'all'
  const editingJob = editing?.jobId ? jobs.find((j) => j.id === editing.jobId) : null

  useEffect(() => {
    if (!toast) return undefined
    const t = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(t)
  }, [toast])

  const openJob = (job) => setEditing({ jobId: job.id })
  const addJob = (prefill = {}) => setEditing({ prefill })

  /** Resolves to true when saved; on failure the form stays open with what was typed. */
  async function saveJob(changes) {
    const saved = editingJob ? await actions.updateJob(editingJob.id, changes) : await actions.addJob(changes)
    if (!saved) return false
    setToast(editingJob ? 'Changes saved' : 'Job added')
    setEditing(null)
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
      setToast(`Imported ${result.added} job${result.added === 1 ? '' : 's'}`)
    } else {
      setBrowserData(readBrowserData()) // offer it again
    }
  }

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
          <nav className="topbar-actions" aria-label="Main">
            <button type="button" className="btn" onClick={() => setPanel('statuses')} title="Manage statuses" disabled={loading}>
              <Icon name="tag" /> <span className="hide-sm">Statuses</span>
            </button>
            <button type="button" className="btn" onClick={() => setPanel('data')} title="Backup & data" disabled={loading}>
              <Icon name="database" /> <span className="hide-sm">Data</span>
            </button>
            <button type="button" className="btn btn-primary" onClick={() => addJob()} disabled={loading}>
              <Icon name="plus" /> Add job
            </button>
            <Account user={user} onSignOut={signOut} />
          </nav>
        </div>
      </header>

      <main className="container content">
        {error && (
          <div className="alert alert-error banner" role="alert">
            <span>{error}</span>
            <button type="button" className="btn btn-sm" onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}
        {browserData && !loading && (
          <div className="alert banner" role="status">
            <span>
              <strong>
                {browserData.jobs.length} job{browserData.jobs.length === 1 ? '' : 's'}
              </strong>{' '}
              from the earlier browser-only version {browserData.jobs.length === 1 ? 'is' : 'are'} still saved in this browser.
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
