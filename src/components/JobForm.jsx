import { Children, cloneElement, isValidElement, useId, useMemo, useRef, useState } from 'react'
import { SOURCE_SUGGESTIONS, colorVar } from '../lib/constants.js'
import { FIELD_MAX, JOB_FIELDS, emptyForm, formFromJob } from '../lib/jobs.js'
import { findMatches, isStrongMatch, MATCH_REASONS } from '../lib/match.js'
import { getReferrer, normalizeLinkedInUrl, personKey } from '../lib/referrer.js'
import { cls, formatDateTime, safeHref } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { Modal } from './Modal.jsx'
import { MatchItem } from './Status.jsx'

/** Label + control, with the hint or error linked to the control for screen readers. */
function Field({ label, required, hint, error, className, children }) {
  const messageId = useId()
  const message = error || hint
  const [control, ...rest] = Children.toArray(children)
  const described =
    message && isValidElement(control)
      ? cloneElement(control, { 'aria-describedby': messageId, 'aria-invalid': error ? true : undefined })
      : control
  return (
    <div className={cls('field', className)}>
      <label className="field-control">
        <span className="field-label">
          {label}
          {required && (
            <span className="req" aria-hidden="true">
              *
            </span>
          )}
        </span>
        {described}
        {rest}
      </label>
      {message && (
        <span id={messageId} className={error ? 'field-error' : 'field-hint'}>
          {message}
        </span>
      )}
    </div>
  )
}

function History({ job, statusById }) {
  const entries = [...(job.history || [])].reverse()
  if (!entries.length) return null
  return (
    <section className="history" aria-labelledby="history-title">
      <h3 id="history-title">Status history</h3>
      <ol className="timeline">
        {entries.map((h, i) => {
          const s = statusById.get(h.status)
          return (
            <li key={`${h.at}-${i}`} style={{ '--chip': colorVar(s?.color) }}>
              <span className="chip-dot" aria-hidden="true" />
              <span className="tl-label">{s?.label || h.label || 'Deleted status'}</span>
              <time className="muted" dateTime={h.at}>
                {formatDateTime(h.at)}
              </time>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function linkedInHint(value, parsed) {
  if (!value.trim() || !parsed.valid) return 'Paste the link to their LinkedIn profile'
  if (parsed.isProfile) {
    return (
      <>
        Opens{' '}
        <a href={safeHref(parsed.url)} target="_blank" rel="noopener noreferrer">
          {parsed.url.replace(/^https?:\/\/(www\.)?/, '')}
        </a>
      </>
    )
  }
  if (parsed.isLinkedIn) return "That's a LinkedIn page, not a person's profile (profile links contain /in/)."
  return 'Not a LinkedIn link, but it will be saved as it is.'
}

export function JobForm({ job, prefill, jobs, statuses, statusById, onSave, onDelete, onOpenJob, onClose }) {
  const isNew = !job
  const [initial] = useState(() => (job ? formFromJob(job) : { ...emptyForm(statuses), ...prefill }))
  const [form, setForm] = useState(initial)
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))
  const dirty = JOB_FIELDS.some((k) => (form[k] ?? '') !== (initial[k] ?? ''))

  const { jobId, jobLink, company, role } = form
  const matches = useMemo(
    () => findMatches(jobs, { jobId, jobLink, company, role }, job?.id),
    [jobs, jobId, jobLink, company, role, job?.id],
  )
  const strong = matches.filter((m) => isStrongMatch(m.reasons))

  // People who referred you before: name -> their LinkedIn link (the most recent one wins).
  const knownReferrers = useMemo(() => {
    const people = new Map()
    for (const j of [...jobs].sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || ''))) {
      const { name, url } = getReferrer(j)
      const key = personKey(name)
      if (!key) continue
      people.set(key, { name, url: url || people.get(key)?.url || '' })
    }
    return people
  }, [jobs])
  const [autoLinkedIn, setAutoLinkedIn] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  function onReferrerName(e) {
    const name = e.target.value
    const known = knownReferrers.get(personKey(name))?.url || ''
    // Fill in a known person's LinkedIn link, but never overwrite one that was typed in.
    const replaceable = !form.referrerLinkedIn.trim() || form.referrerLinkedIn === autoLinkedIn
    setForm((f) => ({ ...f, referrer: name, referrerLinkedIn: replaceable ? known : f.referrerLinkedIn }))
    if (replaceable) setAutoLinkedIn(known || null)
  }

  const linkedIn = normalizeLinkedInUrl(form.referrerLinkedIn)
  const [linkedInTouched, setLinkedInTouched] = useState(false)
  const linkedInRef = useRef(null)
  const linkedInError =
    !linkedIn.valid && linkedInTouched ? "That isn't a link. Paste their profile URL, e.g. linkedin.com/in/name" : ''

  // While saving, the form stays open: leaving it now would let the save finish after you chose to
  // discard it. (The dashboard only ever closes the form whose save finished.)
  const confirmLeave = () => !saving && (!dirty || window.confirm('Discard your unsaved changes?'))
  const close = () => confirmLeave() && onClose()

  async function submit(e) {
    e.preventDefault()
    if (saving) return
    if (!linkedIn.valid) {
      setLinkedInTouched(true)
      linkedInRef.current?.focus()
      return
    }
    if (isNew && strong.length) {
      const { job: other, reasons } = strong[0]
      const why = reasons.map((r) => MATCH_REASONS[r].toLowerCase()).join(', ')
      const ok = window.confirm(
        `You already track "${other.role}" at ${other.company} (${why}).\n\nAdd this as a separate job anyway?`,
      )
      if (!ok) return
    }
    // When editing, send only what was changed here, so edits made meanwhile elsewhere
    // (another tab, the status dropdown) are not overwritten with this form's older copy.
    let changes = form
    if (!isNew) {
      const changed = JOB_FIELDS.filter((k) => (form[k] ?? '') !== (initial[k] ?? ''))
      // Name and LinkedIn link belong together (older entries kept both in one field).
      if (changed.includes('referrer') || changed.includes('referrerLinkedIn')) changed.push('referrer', 'referrerLinkedIn')
      if (!changed.length) return onClose()
      changes = Object.fromEntries(changed.map((k) => [k, form[k]]))
    }
    setSaving(true)
    setSaveError('')
    if (!(await onSave(changes))) {
      setSaving(false)
      setSaveError("Couldn't save. Everything you typed is still here, so you can try again.")
    }
  }

  return (
    <Modal
      title={isNew ? 'Add job' : 'Edit job'}
      onClose={close}
      closeDisabled={saving}
      wide
      footer={
        <>
          {!isNew && (
            <button type="button" className="btn btn-ghost-danger" onClick={() => onDelete(job)} disabled={saving}>
              <Icon name="trash" /> Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={close} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" form="job-form" disabled={saving}>
            {saving ? 'Saving…' : isNew ? 'Add job' : 'Save changes'}
          </button>
        </>
      }
    >
      <form id="job-form" className="form-grid" onSubmit={submit}>
        <Field label="Company" required>
          <input className="input" value={form.company} onChange={set('company')} maxLength={FIELD_MAX.company} required autoFocus autoComplete="off" />
        </Field>
        <Field label="Role" required>
          <input className="input" value={form.role} onChange={set('role')} maxLength={FIELD_MAX.role} required autoComplete="off" />
        </Field>
        <Field label="Job ID">
          <input className="input mono" value={form.jobId} onChange={set('jobId')} maxLength={FIELD_MAX.jobId} placeholder="e.g. R-12345" autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="Job link">
          <input className="input" inputMode="url" value={form.jobLink} onChange={set('jobLink')} maxLength={FIELD_MAX.jobLink} placeholder="https://…" autoComplete="off" spellCheck={false} />
        </Field>

        {matches.length > 0 && (
          <div className={cls('span-2 dup-warning', !strong.length && 'weak')} role="status">
            <p className="qc-verdict">
              <Icon name="alert" size={18} />
              <strong>{strong.length ? "Looks like you've already tracked this job" : 'Similar job in your tracker'}</strong>
            </p>
            <ul className="match-list">
              {matches.map((m) => (
                <MatchItem key={m.job.id} match={m} statusById={statusById} onOpen={(j) => confirmLeave() && onOpenJob(j)} />
              ))}
            </ul>
          </div>
        )}

        <Field label="Status">
          <select className="input" value={form.status} onChange={set('status')}>
            {!statusById.has(form.status) && <option value={form.status}>Unknown status</option>}
            {statuses.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Date applied">
          <input className="input" type="date" value={form.appliedOn} onChange={set('appliedOn')} />
        </Field>

        <Field label="Referred by" hint="Who referred you, or who you asked">
          <input
            className="input"
            list="referrer-suggestions"
            value={form.referrer}
            onChange={onReferrerName}
            maxLength={FIELD_MAX.referrer}
            placeholder="Their name"
            autoComplete="off"
          />
          <datalist id="referrer-suggestions">
            {[...knownReferrers.values()]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((p) => (
                <option key={p.name} value={p.name} />
              ))}
          </datalist>
        </Field>
        <Field label="Their LinkedIn profile" hint={linkedInHint(form.referrerLinkedIn, linkedIn)} error={linkedInError}>
          <input
            ref={linkedInRef}
            className="input"
            inputMode="url"
            value={form.referrerLinkedIn}
            onChange={(e) => {
              setForm((f) => ({ ...f, referrerLinkedIn: e.target.value }))
              setAutoLinkedIn(null)
            }}
            onBlur={() => setLinkedInTouched(true)}
            maxLength={FIELD_MAX.referrerLinkedIn}
            placeholder="linkedin.com/in/…"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>

        <Field label="Location">
          <input className="input" value={form.location} onChange={set('location')} maxLength={FIELD_MAX.location} placeholder="e.g. Bengaluru / Remote" />
        </Field>
        <Field label="Source">
          <input className="input" list="source-suggestions" value={form.source} onChange={set('source')} maxLength={FIELD_MAX.source} placeholder="Where you found it" />
          <datalist id="source-suggestions">
            {SOURCE_SUGGESTIONS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </Field>
        <Field label="Notes" className="span-2">
          <textarea className="input" rows={3} value={form.notes} onChange={set('notes')} maxLength={FIELD_MAX.notes} placeholder="Recruiter name, OA deadline, salary range…" />
        </Field>
      </form>

      {saveError && (
        <p className="alert alert-error" role="alert">
          {saveError}
        </p>
      )}
      {!isNew && <History job={job} statusById={statusById} />}
    </Modal>
  )
}
