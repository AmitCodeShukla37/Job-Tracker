import { useMemo, useState } from 'react'
import { findMatches, parseLookup } from '../lib/match.js'
import { Icon } from './Icon.jsx'
import { MatchItem } from './Status.jsx'

/** "Have I already applied?" — paste a link or job ID and get an instant answer. */
export function QuickCheck({ jobs, statusById, onOpen, onAdd }) {
  const [value, setValue] = useState('')
  const lookup = useMemo(() => parseLookup(value), [value])
  const matches = useMemo(() => (lookup ? findMatches(jobs, lookup) : []), [jobs, lookup])

  return (
    <section className="card quick-check" aria-labelledby="qc-title">
      <div className="qc-head">
        <h2 id="qc-title">Already applied?</h2>
        <span className="muted">Paste a job link or job ID to check your tracker</span>
      </div>
      <div className="qc-input">
        <Icon name="search" size={18} />
        <input
          className="input"
          type="text"
          enterKeyHint="search"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://www.linkedin.com/jobs/view/…  or  R-12345"
          aria-labelledby="qc-title"
          autoComplete="off"
          spellCheck={false}
        />
        {value && (
          <button type="button" className="icon-btn" onClick={() => setValue('')} aria-label="Clear">
            <Icon name="x" />
          </button>
        )}
      </div>

      <div aria-live="polite">
        {lookup &&
          (matches.length ? (
            <div className="qc-result qc-found">
              <p className="qc-verdict">
                <Icon name="alert" size={18} />
                <strong>Yes, it's already in your tracker</strong>
                <span className="muted">
                  {matches.length === 1 ? '1 match' : `${matches.length} matches`}
                </span>
              </p>
              <ul className="match-list">
                {matches.map((m) => (
                  <MatchItem key={m.job.id} match={m} statusById={statusById} onOpen={onOpen} />
                ))}
              </ul>
            </div>
          ) : (
            <div className="qc-result qc-new">
              <p className="qc-verdict">
                <Icon name="check" size={18} />
                <strong>Not tracked yet</strong>
                <span className="muted">No job with this {lookup.jobLink ? 'link' : 'ID'}.</span>
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  onAdd(lookup)
                  setValue('')
                }}
              >
                <Icon name="plus" /> Add this job
              </button>
            </div>
          ))}
      </div>
    </section>
  )
}
