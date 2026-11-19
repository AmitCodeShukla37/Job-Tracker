import { useEffect, useId, useRef, useState } from 'react'
import { USERNAME_CHANGES_PER_YEAR, nameProblem, normalizeName } from '../lib/username.js'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { ChangePasswordForm } from './Password.jsx'
import { Avatar, displayName, formatDay, useDismiss } from './Person.jsx'
import { UsernameField, at, useUsernameCheck } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])

/** Who is signed in (name, @username, email), with "Account" and "Sign out". */
export function AccountMenu({ user, signingOut, onAccount, onSignOut }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const menuId = useId()
  const onBlur = useDismiss(open, setOpen, rootRef, buttonRef)
  const shown = displayName(user) || user.email

  function account() {
    setOpen(false)
    onAccount()
  }

  async function signOut() {
    await onSignOut() // when it works, the dashboard (and this menu) goes away; if not, the dashboard says why
    setOpen(false)
    buttonRef.current?.focus()
  }

  return (
    <div ref={rootRef} className="account" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className="account-btn"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Account: ${shown}`}
      >
        <Avatar person={user} />
        <span className="account-email hide-sm">{shown}</span>
        <Icon name="down" size={14} className="hide-sm" />
      </button>
      {open && (
        <div id={menuId} className="account-menu">
          <div className="account-menu-head">
            <span className="muted">Signed in as</span>
            <span className="account-menu-name">{shown}</span>
            {user.name && user.username && <span className="account-menu-email">{at(user.username)}</span>}
            <span className="account-menu-email">{user.email}</span>
            {user.role === 'admin' && <span className="tag tag-accent">Admin</span>}
          </div>
          <button type="button" className="menu-item" onClick={account}>
            <Icon name="user" /> Account
          </button>
          <button type="button" className="menu-item" onClick={signOut} disabled={signingOut}>
            <Icon name="logout" /> {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      )}
    </div>
  )
}

function NameSection({ name, onSave }) {
  const [value, setValue] = useState(name)
  const [error, setError] = useState('')
  const [message, setMessage] = useState(null)
  const [busy, setBusy] = useState(false)
  const ids = { title: useId(), error: useId() }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    const clean = normalizeName(value)
    const problem = nameProblem(clean)
    setMessage(null)
    if (problem) return setError(problem)
    setError('')
    if (clean === name) return setMessage({ kind: 'success', text: "That's already your name." })
    setBusy(true)
    try {
      setValue(await onSave(clean))
      setMessage({ kind: 'success', text: 'Name saved.' })
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="account-section" onSubmit={submit} aria-labelledby={ids.title}>
      <h2 id={ids.title}>Name</h2>
      <p className="muted intro">Shown on your profile and to the people who follow you.</p>
      <div className="add-row">
        <input
          className="input"
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setError('')
          }}
          autoComplete="name"
          aria-labelledby={ids.title}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? ids.error : undefined}
          required
        />
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save name'}
        </button>
      </div>
      {error && (
        <span id={ids.error} className="field-error">
          {error}
        </span>
      )}
      <LiveMessage message={message} />
    </form>
  )
}

/** Your username, how many changes are left this year, and changing it (after you confirm). */
function UsernameSection({ username, api, onSave }) {
  const [limits, setLimits] = useState(null) // { changesLeft, nextChangeAt }
  const [limitsError, setLimitsError] = useState('')
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(username)
  const [conflict, setConflict] = useState(null)
  const [showErrors, setShowErrors] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState(null)
  const [busy, setBusy] = useState(false)
  const fieldRef = useRef(null)
  const changeRef = useRef(null)
  const refocus = useRef(false)
  const check = useUsernameCheck(value, { fetcher: api, current: username, conflict })
  const ids = { title: useId(), field: useId() }

  useEffect(() => {
    let cancelled = false
    api('/api/account/username').then(
      (res) => {
        if (!cancelled) setLimits({ changesLeft: Number(res?.changesLeft ?? 0), nextChangeAt: res?.nextChangeAt ?? null })
      },
      (err) => {
        if (!cancelled) setLimitsError(err.message)
      },
    )
    return () => {
      cancelled = true
    }
  }, [api])

  // After closing the form, continue from the "Change username" button.
  useEffect(() => {
    if (!editing && refocus.current) changeRef.current?.focus()
    refocus.current = false
  }, [editing])

  const left = limits?.changesLeft
  const noneLeft = Boolean(limits) && left <= 0
  let limitText
  if (!limits) {
    limitText = limitsError ? `Couldn't check how many changes you have left. ${limitsError}` : 'Checking how many changes you have left…'
  } else if (noneLeft) {
    limitText = `You've used all ${USERNAME_CHANGES_PER_YEAR} changes for this year.`
    if (limits.nextChangeAt) limitText += ` Your next change is possible on ${formatDay(limits.nextChangeAt)}.`
  } else {
    limitText = `You can change your username ${left} more time${left === 1 ? '' : 's'} this year.`
  }

  function start() {
    setValue(username)
    setConflict(null)
    setShowErrors(false)
    setError('')
    setMessage(null)
    setEditing(true)
  }
  function close() {
    refocus.current = true
    setEditing(false)
  }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    if (check.state === 'current') return close() // nothing to change
    if (!check.ok) {
      setShowErrors(true)
      fieldRef.current?.focus()
      return
    }
    const after = typeof left === 'number' ? left - 1 : null
    const question =
      `Change your username from ${at(username)} to ${at(check.name)}?\n\n` +
      `${at(username)} becomes free, so someone else could take it.` +
      (after === null ? '' : ` You'll have ${after} change${after === 1 ? '' : 's'} left this year.`)
    if (!window.confirm(question)) return
    const old = username
    setBusy(true)
    setError('')
    try {
      const res = await onSave(check.name)
      setLimits({ changesLeft: Number(res.changesLeft ?? Math.max(0, (left ?? 1) - 1)), nextChangeAt: res.nextChangeAt ?? null })
      setMessage({ kind: 'success', text: `Your username is now ${at(res.username)}. ${at(old)} is free for others to take.` })
      close()
    } catch (err) {
      if (err.status === 409 || err.status === 400) {
        const suggestions = asList(err.data?.suggestions)
        setConflict({ username: check.name, message: err.message, suggestions, taken: err.status === 409 })
        fieldRef.current?.focus()
      } else {
        if (err.status === 429) setLimits((cur) => ({ changesLeft: 0, nextChangeAt: err.data?.nextChangeAt ?? cur?.nextChangeAt ?? null }))
        setError(err.message)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Username</h2>
      <p className="account-value">{at(username)}</p>
      <p className="muted intro">{limitText}</p>
      {editing ? (
        <form className="password-form" onSubmit={submit}>
          <UsernameField
            ref={fieldRef}
            id={ids.field}
            label="New username"
            value={value}
            onChange={setValue}
            check={check}
            showErrors={showErrors}
            required
            autoFocus
          />
          <p className="muted intro">Once you change it, {at(username)} becomes free and someone else could take it.</p>
          {error && (
            <p className="alert alert-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button type="button" className="btn" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save username'}
            </button>
          </div>
        </form>
      ) : (
        <div className="btn-row">
          <button ref={changeRef} type="button" className="btn" onClick={start} disabled={noneLeft}>
            <Icon name="at" /> Change username
          </button>
        </div>
      )}
      <LiveMessage message={message} />
    </section>
  )
}

function PasswordSection({ onSubmit }) {
  const [round, setRound] = useState(0) // a fresh, empty form after each change
  const [message, setMessage] = useState(null)
  const titleId = useId()
  return (
    <section className="account-section" aria-labelledby={titleId}>
      <h2 id={titleId}>Password</h2>
      <p className="muted intro">Changing it signs you out everywhere else. You stay signed in here.</p>
      <ChangePasswordForm
        key={round}
        onSubmit={onSubmit}
        autoFocus={false}
        onDone={() => {
          setRound((n) => n + 1)
          setMessage({ kind: 'success', text: 'Password changed. You were signed out everywhere else.' })
        }}
      />
      <LiveMessage message={message} />
    </section>
  )
}

/** Your account settings: name, username (a few changes a year), email and password. */
export function AccountPage({ user, api, onChangeName, onChangeUsername, onChangePassword }) {
  const ids = { heading: useId(), email: useId() }
  return (
    <section className="card account-page" aria-labelledby={ids.heading}>
      <h1 id={ids.heading} className="page-title" tabIndex={-1}>
        Your account
      </h1>
      <NameSection name={user.name} onSave={onChangeName} />
      <UsernameSection username={user.username} api={api} onSave={onChangeUsername} />
      <section className="account-section" aria-labelledby={ids.email}>
        <h2 id={ids.email}>Email</h2>
        <p className="account-value">{user.email}</p>
        <p className="muted intro">You sign in with it. People who follow you never see it.</p>
      </section>
      <PasswordSection onSubmit={onChangePassword} />
    </section>
  )
}
