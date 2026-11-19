import { useId, useMemo } from 'react'
import { colorVar } from '../lib/constants.js'
import { cls } from '../lib/format.js'
import { StatusChip } from './Status.jsx'

const WEEK = 7 * 24 * 60 * 60 * 1000

/**
 * Headline numbers, a segmented bar of jobs by status, and the status filter chips (its legend).
 * readOnly: someone else's page, whose jobs come without status history (so no "status changes").
 * Filtering only changes what is shown, so it works on read-only pages too.
 */
export function Pipeline({ jobs, statuses, counts, filter, onFilter, readOnly = false }) {
  const titleId = useId()
  const total = jobs.length
  const { addedThisWeek, movedThisWeek } = useMemo(() => {
    const since = Date.now() - WEEK
    return {
      addedThisWeek: jobs.filter((j) => Date.parse(j.createdAt) >= since).length,
      movedThisWeek: jobs.filter((j) => (j.history || []).slice(1).some((h) => Date.parse(h.at) >= since)).length,
    }
  }, [jobs])

  const segments = statuses.filter((s) => counts.get(s.id))
  const unknown = total - segments.reduce((n, s) => n + counts.get(s.id), 0)
  const toggle = (id) => onFilter(filter === id ? 'all' : id)

  return (
    <section className="card pipeline" aria-labelledby={titleId}>
      <div className="pipeline-head">
        <h2 id={titleId}>Pipeline</h2>
        <dl className="stats">
          <div>
            <dt>Tracked</dt>
            <dd>{total}</dd>
          </div>
          <div>
            <dt>Added this week</dt>
            <dd>{addedThisWeek}</dd>
          </div>
          {!readOnly && (
            <div>
              <dt>Status changes this week</dt>
              <dd>{movedThisWeek}</dd>
            </div>
          )}
        </dl>
      </div>

      {total > 0 ? (
        // Mouse shortcut only; the chips below are the accessible filter and legend.
        <div className="bar" aria-hidden="true">
          {segments.map((s) => {
            const n = counts.get(s.id)
            return (
              <div
                key={s.id}
                className={cls('bar-seg', filter !== 'all' && filter !== s.id && 'is-dim')}
                style={{ flexGrow: n, '--chip': colorVar(s.color) }}
                onClick={() => toggle(s.id)}
              >
                <span className="bar-tip">
                  <span className="chip-dot" />
                  {s.label}
                  <strong>{n}</strong>
                  <span className="muted">{Math.round((n / total) * 100)}%</span>
                </span>
              </div>
            )
          })}
          {unknown > 0 && (
            <div className="bar-seg" style={{ flexGrow: unknown, '--chip': 'var(--muted)' }}>
              <span className="bar-tip">
                Unknown status <strong>{unknown}</strong>
              </span>
            </div>
          )}
        </div>
      ) : (
        <p className="muted pipeline-empty">
          {readOnly ? 'No jobs here yet.' : 'Jobs you add show up here, grouped by status.'}
        </p>
      )}

      <div className="legend" role="group" aria-label="Filter jobs by status">
        <button
          type="button"
          className={cls('chip chip-all', filter === 'all' && 'chip-active')}
          aria-pressed={filter === 'all'}
          onClick={() => onFilter('all')}
        >
          All <span className="chip-count">{total}</span>
        </button>
        {statuses.map((s) => (
          <StatusChip key={s.id} status={s} count={counts.get(s.id) || 0} active={filter === s.id} onClick={() => toggle(s.id)} />
        ))}
      </div>
    </section>
  )
}
