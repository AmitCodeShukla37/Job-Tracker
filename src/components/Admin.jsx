import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { formatDateTime, relativeTime } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { PasswordInput } from './Password.jsx'
import { Avatar, Headline, formatDay } from './Person.jsx'
import { at } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])

/** How the admin refers to someone: "Bob Smith (@bob, bob@example.com)". */
function describe(u) {
  const handle = [u.username && at(u.username), u.email].filter(Boolean).join(', ')
  return u.name ? `${u.name} (${handle})` : handle
}

/** A password the server shows only once, ready to copy. secret: { who, password, reset } */
function OneTimePassword({ secret, onDone }) {
  const inputRef = useRef(null)
  const [copyNote, setCopyNote] = useState('')
  const titleId = useId()

  useEffect(() => {
    setCopyNote('')
    inputRef.current?.focus() // selects it too (onFocus), ready to copy
  }, [secret])

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret.password)
      setCopyNote('Copied.')
    } catch {
      inputRef.current?.select()
      setCopyNote("Couldn't copy it automatically. It's selected, so copy it yourself.")
    }
  }

  return (
    <div className="secret-box" role="group" aria-labelledby={titleId}>
      <p id={titleId}>
        <strong>
          {secret.reset ? 'New temporary password' : 'Temporary password'} for {secret.who}
        </strong>
      </p>
      <div className="add-row">
        <input
          ref={inputRef}
          className="input mono"
          readOnly
          value={secret.password}
          onFocus={(e) => e.target.select()}
          aria-labelledby={titleId}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="button" className="btn" onClick={copy}>
          <Icon name="copy" /> Copy
        </button>
      </div>
      <p className="field-hint">
        Give this to them; they'll choose their own password, name and username when they first sign in. It won't be
        shown again.
      </p>
      <p className="field-hint live-slot" aria-live="polite">
        {copyNote}
      </p>
      <div className="btn-row">
        <button type="button" className="btn btn-sm" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  )
}

/**
 * Email and an optional password. They choose their own name and username when they first sign in.
 * The password box is a "new-password" one: browsers ignore autocomplete="off" next to an email box
 * and would fill in your own saved password, which would then quietly become theirs.
 */
function AddUserForm({ api, onAdded }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [adding, setAdding] = useState(false)
  const [message, setMessage] = useState(null)
  const ids = { title: useId(), email: useId(), password: useId(), hint: useId() }

  async function submit(e) {
    e.preventDefault()
    const cleanEmail = email.trim()
    if (adding || !cleanEmail) return
    const returnTo = document.activeElement
    setAdding(true)
    setMessage(null)
    try {
      const body = password ? { email: cleanEmail, password } : { email: cleanEmail }
      const res = await api('/api/admin/users', { method: 'POST', body })
      const added = { email: cleanEmail, ...res?.user }
      setEmail('')
      setPassword('')
      if (res?.temporaryPassword) {
        onAdded({ userId: added.id, who: describe(added), password: res.temporaryPassword, reset: false, returnTo })
      } else {
        // Say that the typed password was used: one the browser filled in would otherwise go unnoticed.
        const text = body.password
          ? `Added ${describe(added)} with the password you entered. They'll be asked to change it, and to choose their name and username, when they first sign in.`
          : `Added ${describe(added)}. They'll choose their name and username when they first sign in.`
        setMessage({ kind: 'success', text })
        onAdded(null)
      }
    } catch (err) {
      setMessage({ kind: 'error', text: err.message }) // e.g. 409 "An account with this email already exists."
    } finally {
      setAdding(false)
    }
  }

  return (
    <form className="data-section" onSubmit={submit} aria-labelledby={ids.title}>
      <h3 id={ids.title}>Add a user</h3>
      <div className="admin-add">
        <div className="field">
          <label className="field-label" htmlFor={ids.email}>
            Email
          </label>
          <input
            id={ids.email}
            className="input"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={ids.password}>
            Password (optional)
          </label>
          <PasswordInput
            id={ids.password}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            required={false}
            aria-describedby={ids.hint}
          />
        </div>
        <button type="submit" className="btn btn-primary" disabled={adding}>
          <Icon name="plus" /> {adding ? 'Adding…' : 'Add user'}
        </button>
      </div>
      <p id={ids.hint} className="field-hint">
        Leave the password empty to create a temporary one. They choose their own name and username when they first sign
        in.
      </p>
      <LiveMessage message={message} />
    </form>
  )
}

function UserRow({ user: u, isMe, busy, onReset, onDelete }) {
  // The server refuses both actions for admin accounts, including your own.
  const canManage = !isMe && u.role !== 'admin'
  return (
    <tr>
      <td className="cell-role">
        <div className="user-person">
          <Avatar person={u} />
          <div className="user-text">
            <div className="user-name">{u.name || <span className="muted">No name yet</span>}</div>
            <div className="user-handle">{u.username ? at(u.username) : <em className="muted">Username not chosen yet</em>}</div>
            <Headline person={u} className="user-headline" />
            <div className="user-email">{u.email}</div>
            {(isMe || u.mustChangePassword) && (
              <div className="user-tags">
                {isMe && <span className="tag">You</span>}
                {u.mustChangePassword && <span className="tag">Temporary password</span>}
              </div>
            )}
          </div>
        </div>
      </td>
      <td className="cell-meta" data-label="Role">
        {u.role === 'admin' ? <span className="tag tag-accent">Admin</span> : 'User'}
      </td>
      <td className="cell-meta num" data-label="Jobs">
        {u.jobs ?? 0}
      </td>
      <td className="cell-meta num" data-label="Followers">
        {u.followers ?? 0}
      </td>
      <td className="cell-meta num" data-label="Following">
        {u.following ?? 0}
      </td>
      <td className="cell-meta num" data-label="Joined" title={formatDateTime(u.createdAt)}>
        {formatDay(u.createdAt) || <span className="muted">—</span>}
      </td>
      <td className="cell-meta num" data-label="Last sign-in" title={u.lastLoginAt ? formatDateTime(u.lastLoginAt) : undefined}>
        {(u.lastLoginAt && relativeTime(u.lastLoginAt)) || 'Never'}
      </td>
      <td className="cell-actions">
        {canManage && (
          <>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onReset(u)}
              disabled={Boolean(busy)}
              aria-label={`Reset password for ${describe(u)}`}
            >
              {busy === `reset:${u.id}` ? 'Resetting…' : 'Reset password'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost-danger"
              onClick={() => onDelete(u)}
              disabled={Boolean(busy)}
              aria-label={`Delete ${describe(u)}`}
            >
              {busy === `delete:${u.id}` ? 'Deleting…' : 'Delete'}
            </button>
          </>
        )}
      </td>
    </tr>
  )
}

/**
 * For the admin only: who can sign up, adding people, and resetting or deleting accounts.
 * onChanged: called after deleting someone (your own followers, following and requests may have changed).
 */
export function AdminPage({ api, me, onChanged }) {
  const [data, setData] = useState(null) // { users, signupsOpen }
  const [loadError, setLoadError] = useState('')
  const [savingSettings, setSavingSettings] = useState(false)
  const [settingsError, setSettingsError] = useState('')
  const [busy, setBusy] = useState('') // which row action is running
  const [tableMessage, setTableMessage] = useState(null)
  const [secrets, setSecrets] = useState([]) // one-time passwords on screen: [{ userId, who, password, reset, returnTo }]
  const tableMessageRef = useRef(null)
  const latest = useRef(0)
  const settingsVersion = useRef(0)
  const ids = { heading: useId(), signups: useId(), signupsHint: useId(), people: useId() }

  const load = useCallback(async () => {
    const request = ++latest.current
    const settingsAt = settingsVersion.current
    try {
      const res = await api('/api/admin/users')
      if (request !== latest.current) return // a newer load is on its way
      setData((cur) => ({
        users: asList(res?.users),
        // The switch was flipped while this was loading: keep what it shows now.
        signupsOpen: cur && settingsAt !== settingsVersion.current ? cur.signupsOpen : Boolean(res?.signupsOpen),
      }))
      setLoadError('')
    } catch (err) {
      if (request === latest.current) setLoadError(err.message)
    }
  }, [api])

  useEffect(() => {
    load()
  }, [load])

  // Deleting someone removes the row whose button had focus: carry on from the outcome.
  useEffect(() => {
    if (tableMessage && (!document.activeElement || document.activeElement === document.body)) tableMessageRef.current?.focus()
  }, [tableMessage])

  async function setSignups(open) {
    settingsVersion.current++
    setSavingSettings(true)
    setSettingsError('')
    setData((cur) => ({ ...cur, signupsOpen: open }))
    try {
      const res = await api('/api/admin/settings', { method: 'POST', body: { signupsOpen: open } })
      setData((cur) => ({ ...cur, signupsOpen: typeof res?.signupsOpen === 'boolean' ? res.signupsOpen : open }))
    } catch (err) {
      setData((cur) => ({ ...cur, signupsOpen: !open }))
      setSettingsError(`Couldn't change this setting. ${err.message}`)
    } finally {
      settingsVersion.current++
      setSavingSettings(false)
    }
  }

  // A one-time password can't be shown again, so it stays until its own Done: a newer one (for
  // someone else) goes next to it instead of replacing it.
  const showSecret = (secret) => setSecrets((list) => [...list.filter((s) => s.userId !== secret.userId), secret])

  function added(newSecret) {
    if (newSecret) showSecret(newSecret)
    load()
  }

  async function resetPassword(u) {
    const ok = window.confirm(
      `Reset the password for ${describe(u)}? They'll be signed out and will need the new temporary password to sign in.`,
    )
    if (!ok) return
    const returnTo = document.activeElement
    setBusy(`reset:${u.id}`)
    setTableMessage(null)
    try {
      const res = await api(`/api/admin/users/${encodeURIComponent(u.id)}/reset-password`, { method: 'POST', body: {} })
      if (res?.temporaryPassword) showSecret({ userId: u.id, who: describe(u), password: res.temporaryPassword, reset: true, returnTo })
      else setTableMessage({ kind: 'success', text: `The password for ${describe(u)} was reset.` })
    } catch (err) {
      setTableMessage({ kind: 'error', text: err.message })
    } finally {
      setBusy('')
    }
    load()
  }

  async function deleteUser(u) {
    if (!window.confirm(`Delete ${describe(u)} and all their applications? This can't be undone.`)) return
    setBusy(`delete:${u.id}`)
    setTableMessage(null)
    let outcome
    try {
      await api(`/api/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' })
      outcome = { kind: 'success', text: `Deleted ${describe(u)} and their applications.` }
      setSecrets((list) => list.filter((s) => s.userId !== u.id))
    } catch (err) {
      outcome = { kind: 'error', text: err.message }
    }
    await load()
    onChanged?.() // whatever happened (a 404 means someone else deleted them): they may have followed you
    setBusy('')
    setTableMessage(outcome)
  }

  function closeSecret(secret) {
    setSecrets((list) => list.filter((s) => s !== secret))
    if (secret.returnTo && document.contains(secret.returnTo)) secret.returnTo.focus()
  }

  const signupsOpen = Boolean(data?.signupsOpen)

  return (
    <section className="card admin-page" aria-labelledby={ids.heading}>
      <h1 id={ids.heading} className="page-title" tabIndex={-1}>
        Admin
      </h1>

      <section className="data-section">
        <div className="switch-row">
          <input
            id={ids.signups}
            type="checkbox"
            role="switch"
            className="switch"
            checked={signupsOpen}
            onChange={(e) => setSignups(e.target.checked)}
            disabled={!data || savingSettings}
            aria-describedby={ids.signupsHint}
          />
          <div>
            <label className="switch-label" htmlFor={ids.signups}>
              Allow new sign-ups
            </label>
            <p id={ids.signupsHint} className="field-hint">
              {!data
                ? 'Loading…'
                : signupsOpen
                  ? 'Anyone who can open this site can create an account.'
                  : 'Nobody can create an account. You can still add people below.'}
            </p>
          </div>
        </div>
        {settingsError && (
          <p className="alert alert-error" role="alert">
            {settingsError}
          </p>
        )}
      </section>

      <AddUserForm api={api} onAdded={added} />

      {secrets.map((s) => (
        <OneTimePassword key={s.userId} secret={s} onDone={() => closeSecret(s)} />
      ))}

      <section className="data-section" aria-labelledby={ids.people}>
        <h3 id={ids.people}>
          People
          {data && ` (${data.users.length})`}
        </h3>
        <LiveMessage message={tableMessage} ref={tableMessageRef} />
        {loadError && (
          <div className="alert alert-error banner" role="alert">
            <span>{data ? `Couldn't refresh this list: ${loadError}` : loadError}</span>
            <button type="button" className="btn btn-sm" onClick={load}>
              Try again
            </button>
          </div>
        )}
        {data ? (
          <div className="table-frame">
            <div className="table-scroll">
              <table className="job-table user-table">
                <thead>
                  <tr>
                    <th scope="col">Person</th>
                    <th scope="col">Role</th>
                    <th scope="col">Jobs</th>
                    <th scope="col">Followers</th>
                    <th scope="col">Following</th>
                    <th scope="col">Joined</th>
                    <th scope="col">Last sign-in</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.users.map((u) => (
                    <UserRow
                      key={u.id}
                      user={u}
                      isMe={u.id === me.id}
                      busy={busy}
                      onReset={resetPassword}
                      onDelete={deleteUser}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          !loadError && (
            <p className="muted" role="status">
              Loading…
            </p>
          )
        )}
      </section>
    </section>
  )
}
