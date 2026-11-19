import { useId, useMemo, useState } from 'react'
import { cls, formatDate, formatDateTime, relativeTime, safeHref } from '../lib/format.js'
import { getReferrer, referrerLabel } from '../lib/referrer.js'
import { Icon } from './Icon.jsx'
import { ReferrerLink } from './Referrer.jsx'
import { StatusChip, StatusSelect } from './Status.jsx'

const byText = (a, b) => (a || '').localeCompare(b || '', undefined, { sensitivity: 'base' })
const newestFirst = (key) => (a, b) => (b[key] || '').localeCompare(a[key] || '')

const SORTS = {
  updated: { label: 'Last updated', compare: newestFirst('updatedAt') },
  applied: { label: 'Date applied', compare: (a, b) => newestFirst('appliedOn')(a, b) || newestFirst('createdAt')(a, b) },
  added: { label: 'Date added', compare: newestFirst('createdAt') },
  company: { label: 'Company A–Z', compare: (a, b) => byText(a.company, b.company) || byText(a.role, b.role) },
}

const SEARCH_FIELDS = ['company', 'role', 'jobId', 'jobLink', 'location', 'source', 'referrer', 'referrerLinkedIn', 'notes']

function readSortPref() {
  try {
    const v = localStorage.getItem('job-tracker:sort')
    return SORTS[v] ? v : 'updated'
  } catch {
    return 'updated'
  }
}

/**
 * The jobs table (cards on phones) with search, sort and the status filter.
 * readOnly: someone else's page. Statuses show as chips and nothing can be added, edited or deleted;
 * `owner` (e.g. "Bob Smith") is named in the empty state. onOpen, onStatusChange, onDelete and onAdd
 * are not used then.
 */
export function JobList({
  jobs,
  statuses,
  statusById,
  filter,
  onClearFilter,
  onOpen,
  onStatusChange,
  onDelete,
  onAdd,
  readOnly = false,
  owner = '',
}) {
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState(readSortPref)
  const titleId = useId()

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return jobs
      .filter((j) => filter === 'all' || j.status === filter)
      .filter((j) => !q || SEARCH_FIELDS.some((k) => String(j[k] || '').toLowerCase().includes(q)))
      .sort(SORTS[sort].compare)
  }, [jobs, filter, query, sort])

  const changeSort = (value) => {
    setSort(value)
    try {
      localStorage.setItem('job-tracker:sort', value)
    } catch {
      // preference only
    }
  }

  return (
    <section className="card jobs" aria-labelledby={titleId}>
      <div className="jobs-toolbar">
        <h2 id={titleId}>
          Jobs{' '}
          <span className="muted">
            {visible.length}
            {visible.length !== jobs.length && ` of ${jobs.length}`}
          </span>
        </h2>
        {filter !== 'all' && (
          <button type="button" className="filter-pill" onClick={onClearFilter} aria-label={`Clear filter: ${statusById.get(filter)?.label}`}>
            {statusById.get(filter)?.label} <Icon name="x" size={14} />
          </button>
        )}
        <div className="toolbar-right">
          <div className="search">
            <Icon name="search" />
            <input
              className="input input-sm"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={readOnly ? 'Search company, role, referrer…' : 'Search company, role, notes…'}
              aria-label="Search jobs"
            />
          </div>
          <select className="input input-sm sort" value={sort} onChange={(e) => changeSort(e.target.value)} aria-label="Sort jobs">
            {Object.entries(SORTS).map(([key, s]) => (
              <option key={key} value={key}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {jobs.length === 0 ? (
        readOnly ? (
          <div className="empty">
            <p>{owner ? `${owner} hasn't added any jobs yet.` : 'No jobs yet.'}</p>
          </div>
        ) : (
          <div className="empty">
            <p>
              <strong>No jobs yet.</strong> Add the first opening you've applied to or are planning to.
            </p>
            <button type="button" className="btn btn-primary" onClick={onAdd}>
              <Icon name="plus" /> Add job
            </button>
          </div>
        )
      ) : visible.length === 0 ? (
        <div className="empty">
          <p>
            {query.trim() && filter !== 'all'
              ? `No "${statusById.get(filter)?.label}" jobs match "${query.trim()}".`
              : query.trim()
                ? `No jobs match "${query.trim()}".`
                : `No jobs have the status "${statusById.get(filter)?.label}" yet.`}
          </p>
        </div>
      ) : (
        <div className="table-scroll">
        <table className="job-table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Job ID</th>
              <th scope="col">Status</th>
              <th scope="col">Referred by</th>
              <th scope="col">Applied</th>
              <th scope="col">Updated</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((job) => {
              const name = `${job.role || 'Untitled role'} at ${job.company || 'unknown company'}`
              const href = safeHref(job.jobLink)
              const referrer = getReferrer(job)
              const hasReferrer = Boolean(referrerLabel(referrer))
              return (
                <tr key={job.id}>
                  <td className="cell-role">
                    {readOnly ? (
                      <span className="role-title">{job.role || 'Untitled role'}</span>
                    ) : (
                      <button type="button" className="link-btn" onClick={() => onOpen(job)}>
                        {job.role || 'Untitled role'}
                      </button>
                    )}
                    <div className="company">
                      {job.company}
                      {job.location && <span className="muted"> · {job.location}</span>}
                    </div>
                  </td>
                  <td className={cls('cell-meta mono', !job.jobId && 'is-empty')} data-label="ID">
                    {job.jobId || <span className="muted">—</span>}
                  </td>
                  <td className="cell-status">
                    {readOnly ? (
                      <StatusChip status={statusById.get(job.status)} />
                    ) : (
                      <StatusSelect value={job.status} statuses={statuses} onChange={(id) => onStatusChange(job.id, id)} label={`Status of ${name}`} />
                    )}
                  </td>
                  <td className={cls('cell-meta cell-referrer', !hasReferrer && 'is-empty')} data-label="Referred by">
                    {hasReferrer ? <ReferrerLink referrer={referrer} /> : <span className="muted">—</span>}
                  </td>
                  <td className="cell-meta num" data-label="Applied">
                    {job.appliedOn ? formatDate(job.appliedOn) : <span className="muted">—</span>}
                  </td>
                  <td className="cell-meta num" data-label="Updated" title={formatDateTime(job.updatedAt)}>
                    {relativeTime(job.updatedAt)}
                  </td>
                  <td className="cell-actions">
                    {href && (
                      <a className="icon-btn" href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open posting for ${name}`} title="Open job posting">
                        <Icon name="external" />
                      </a>
                    )}
                    {!readOnly && (
                      <>
                        <button type="button" className="icon-btn" onClick={() => onOpen(job)} aria-label={`Edit ${name}`} title="Edit">
                          <Icon name="edit" />
                        </button>
                        <button type="button" className="icon-btn danger" onClick={() => onDelete(job)} aria-label={`Delete ${name}`} title="Delete">
                          <Icon name="trash" />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
      )}
    </section>
  )
}
