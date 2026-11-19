import { PALETTE, colorVar } from '../lib/constants.js'
import { MATCH_REASONS } from '../lib/match.js'
import { getReferrer, referrerLabel } from '../lib/referrer.js'
import { cls, formatDate } from '../lib/format.js'
import { ReferrerLink } from './Referrer.jsx'

/** Status label with its colour dot. Becomes a toggle button when `onClick` is given. */
export function StatusChip({ status, count, active, onClick, small }) {
  const style = { '--chip': colorVar(status?.color) }
  const content = (
    <>
      <span className="chip-dot" aria-hidden="true" />
      <span>{status ? status.label : 'Unknown status'}</span>
      {count != null && <span className="chip-count">{count}</span>}
    </>
  )
  if (!onClick) return <span className={cls('chip', small && 'chip-sm')} style={style}>{content}</span>
  return (
    <button type="button" className={cls('chip', active && 'chip-active')} style={style} onClick={onClick} aria-pressed={!!active}>
      {content}
    </button>
  )
}

/** Inline status dropdown styled as a chip. */
export function StatusSelect({ value, statuses, onChange, label }) {
  const current = statuses.find((s) => s.id === value)
  return (
    <span className="status-select" style={{ '--chip': colorVar(current?.color) }}>
      <span className="chip-dot" aria-hidden="true" />
      <select value={current ? value : ''} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        {!current && (
          <option value="" disabled>
            Unknown status
          </option>
        )}
        {statuses.map((s) => (
          <option key={s.id} value={s.id}>
            {s.label}
          </option>
        ))}
      </select>
    </span>
  )
}

export function ColorPicker({ value, onChange, label = 'Colour' }) {
  return (
    <div className="color-picker" role="radiogroup" aria-label={label}>
      {PALETTE.map((p) => (
        <button
          key={p.key}
          type="button"
          role="radio"
          aria-checked={value === p.key}
          aria-label={p.name}
          title={p.name}
          className="swatch-btn"
          style={{ '--chip': colorVar(p.key) }}
          onClick={() => onChange(p.key)}
        >
          <span className="swatch" />
        </button>
      ))}
    </div>
  )
}

/** One possible duplicate: what it is, where it stands, and why it matched. */
export function MatchItem({ match, statusById, onOpen }) {
  const { job, reasons } = match
  const referrer = getReferrer(job)
  return (
    <li className="match">
      <div className="match-main">
        <div className="match-title">
          {job.role || 'Untitled role'} <span className="muted">at {job.company || 'unknown company'}</span>
        </div>
        <div className="match-meta">
          <StatusChip status={statusById.get(job.status)} small />
          {job.appliedOn && <span className="muted">Applied {formatDate(job.appliedOn)}</span>}
          {job.jobId && <span className="muted mono">{job.jobId}</span>}
          {referrerLabel(referrer) && (
            <span className="match-referrer">
              <span className="muted">Referred by</span> <ReferrerLink referrer={referrer} />
            </span>
          )}
          {reasons.map((r) => (
            <span key={r} className="reason">
              {MATCH_REASONS[r]}
            </span>
          ))}
        </div>
      </div>
      <button type="button" className="btn btn-sm" onClick={() => onOpen(job)}>
        Open
      </button>
    </li>
  )
}
