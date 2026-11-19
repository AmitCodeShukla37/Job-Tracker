import { forwardRef, useId, useState } from 'react'
import { cls } from '../lib/format.js'
import { Icon } from './Icon.jsx'

/** Password box with a show/hide button. Other props (autoFocus, aria-describedby…) and the ref go to the input. */
export const PasswordInput = forwardRef(function PasswordInput({ id, value, onChange, autoComplete, required = true, ...rest }, ref) {
  const [show, setShow] = useState(false)
  return (
    <span className="password-input">
      <input
        ref={ref}
        id={id}
        className="input"
        type={show ? 'text' : 'password'}
        autoComplete={autoComplete}
        value={value}
        onChange={onChange}
        required={required}
        spellCheck={false}
        {...rest}
      />
      <button
        type="button"
        className="icon-btn"
        onClick={() => setShow((v) => !v)}
        aria-label={show ? 'Hide password' : 'Show password'}
        aria-pressed={show}
        title={show ? 'Hide password' : 'Show password'}
      >
        <Icon name={show ? 'eyeOff' : 'eye'} />
      </button>
    </span>
  )
})

/**
 * Current password, a new one, and the new one again.
 * onSubmit(current, next) resolves once changed, or rejects with a readable message.
 */
export function ChangePasswordForm({ onSubmit, onDone, onCancel, submitLabel = 'Change password', block = false, autoFocus = true }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const ids = { current: useId(), next: useId(), repeat: useId() }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    if (next !== repeat) return setError('The new passwords do not match.')
    if (next === current) return setError('Choose a new password that is different from the current one.')
    setError('')
    setBusy(true)
    try {
      await onSubmit(current, next)
      onDone?.()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <form className="password-form" onSubmit={submit}>
      <div className="field">
        <label className="field-label" htmlFor={ids.current}>
          Current password
        </label>
        <PasswordInput
          id={ids.current}
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          autoComplete="current-password"
          autoFocus={autoFocus}
        />
      </div>
      <div className="field">
        <label className="field-label" htmlFor={ids.next}>
          New password (at least 12 characters)
        </label>
        <PasswordInput id={ids.next} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
      </div>
      <div className="field">
        <label className="field-label" htmlFor={ids.repeat}>
          Repeat new password
        </label>
        <PasswordInput id={ids.repeat} value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" />
      </div>
      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className={cls('btn btn-primary', block && 'btn-block')} disabled={busy}>
          {busy ? 'Saving…' : submitLabel}
        </button>
      </div>
    </form>
  )
}
