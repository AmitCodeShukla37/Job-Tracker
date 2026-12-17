import { useEffect, useId, useRef, useState } from 'react'
import { sniffFileType } from '../lib/chat.js'
import { AVATAR_TYPES, USERNAME_CHANGES_PER_YEAR, detailProblem, nameProblem, normalizeDetail, normalizeName } from '../lib/username.js'
import { setTheme, useDeviceTheme, useTheme } from '../theme.js'
import { ApiKeysSection } from './ApiKeys.jsx'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { ChangePasswordForm } from './Password.jsx'
import { Avatar, displayName, formatDay, useDismiss } from './Person.jsx'
import { UsernameField, at, useUsernameCheck } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])

const THEME_OPTIONS = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'auto', label: 'Automatic', icon: 'monitor', tip: "Automatic: follows your device's setting" },
]

/**
 * Light, Dark or Automatic: three radio buttons drawn as one control, applied as soon as one is chosen.
 * `compact` (the account menu) shows the icons only; each radio is still named, and has a tooltip.
 */
function ThemeChoice({ labelledBy, describedBy, compact = false }) {
  const theme = useTheme()
  const name = useId()
  return (
    <div
      role="radiogroup"
      className={compact ? 'theme-choice compact' : 'theme-choice'}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
    >
      {THEME_OPTIONS.map(({ value, label, icon, tip }) => (
        <label key={value} className="theme-option" title={compact ? tip || label : undefined}>
          <input
            type="radio"
            className="theme-input"
            name={name}
            value={value}
            checked={theme === value}
            onChange={() => setTheme(value)}
            aria-label={compact ? label : undefined}
          />
          <span className="theme-face">
            <Icon name={icon} />
            {!compact && label}
          </span>
        </label>
      ))}
    </div>
  )
}

/** Who is signed in (name, @username, email), with "Account", the theme and "Sign out". */
export function AccountMenu({ user, signingOut, onAccount, onSignOut }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const menuId = useId()
  const themeLabelId = useId()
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
          <div className="theme-row">
            <span id={themeLabelId} className="theme-row-label">
              <Icon name="contrast" /> Theme
            </span>
            <ThemeChoice labelledBy={themeLabelId} compact />
          </div>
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

// ---------- photo ----------
const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp'
const PHOTO_MAX = 5 * 1024 * 1024 // bytes of the file chosen; what is uploaded (a small JPEG) is far smaller
const PHOTO_SIDE = 256 // px
const JPEG_DATA_URL = 'data:image/jpeg;base64,'

/** Why this file can't be a photo, or '' if it can. Its type is read from its first bytes, not its name. */
async function photoProblem(file) {
  if (file.size > PHOTO_MAX) return 'Choose a photo of at most 5 MB.'
  const type = sniffFileType(new Uint8Array(await file.slice(0, 1024).arrayBuffer()))
  return AVATAR_TYPES.includes(type) ? '' : 'Choose a JPG, PNG or WebP image.'
}

/**
 * The photo cut to a centred square and scaled to 256×256, as a JPEG data URL. Drawing it on a canvas
 * and encoding it again keeps only the picture: nothing else in the file (such as where it was taken).
 */
async function squarePhoto(file) {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode() // the browser turns it upright (its EXIF orientation) as it decodes it
    const side = Math.min(img.naturalWidth, img.naturalHeight)
    if (!side) throw new Error('empty image')
    const canvas = document.createElement('canvas')
    canvas.width = PHOTO_SIDE
    canvas.height = PHOTO_SIDE
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff' // JPEG has no transparency: see-through parts turn white rather than black
    ctx.fillRect(0, 0, PHOTO_SIDE, PHOTO_SIDE)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, PHOTO_SIDE, PHOTO_SIDE)
    const jpeg = canvas.toDataURL('image/jpeg', 0.9)
    if (!jpeg.startsWith(JPEG_DATA_URL)) throw new Error('no JPEG encoder') // browsers fall back to PNG
    return jpeg
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Your photo: choose one (cropped and scaled here, in the browser), check it, save it; or remove it. */
function PhotoSection({ user, onSave }) {
  const [draft, setDraft] = useState('') // the new photo (JPEG data URL), shown until it is saved or cancelled
  const [busy, setBusy] = useState('') // 'reading' | 'saving' | 'removing'
  const [error, setError] = useState('')
  const [message, setMessage] = useState(null)
  const inputRef = useRef(null)
  const chooseRef = useRef(null)
  const saveRef = useRef(null)
  const refocus = useRef(false)
  const ids = { title: useId(), hint: useId() }
  const hasPhoto = user.avatarVersion > 0

  // The buttons swap between "choose" and "save or cancel", and "Remove photo" goes with the photo: carry
  // on from the buttons now shown rather than lose focus with the one that was pressed.
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    ;(draft ? saveRef : chooseRef).current?.focus()
  }, [draft, hasPhoto])

  async function choose(file) {
    if (!file) return
    setError('')
    setMessage(null)
    setBusy('reading')
    try {
      const problem = await photoProblem(file)
      if (problem) setError(problem)
      else {
        const photo = await squarePhoto(file)
        refocus.current = true
        setDraft(photo)
      }
    } catch {
      setError("That image couldn't be read. Try another one.")
    } finally {
      setBusy('')
    }
  }

  /** Saves the new photo, or removes the current one (photo: null); `done` says which happened. */
  async function save(photo, done) {
    setBusy(photo ? 'saving' : 'removing')
    setError('')
    setMessage(null)
    try {
      await onSave(photo)
      refocus.current = true
      setDraft('')
      setMessage({ kind: 'success', text: done })
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy('')
    }
  }

  const upload = () => save({ type: 'image/jpeg', data: draft.slice(JPEG_DATA_URL.length) }, 'Photo saved.')
  function cancel() {
    refocus.current = true
    setDraft('')
    setError('')
  }
  function remove() {
    if (window.confirm('Remove your photo? The first letter of your name shows instead.')) save(null, 'Photo removed.')
  }

  const locked = Boolean(busy)
  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Photo</h2>
      <div className="photo-row">
        {draft ? <img className="avatar avatar-xl" src={draft} alt="Your new photo, not saved yet" /> : <Avatar person={user} className="avatar-xl" />}
        <div className="photo-side">
          <p id={ids.hint} className="muted intro">
            {draft
              ? 'This is how it will look. Save it to show it with your name.'
              : "Shown with your name, to everyone who can see your name. A JPG, PNG or WebP image up to 5 MB; it's cut to a square, and nothing else in the file (such as where a photo was taken) is kept."}
          </p>
          <div className="btn-row">
            {draft ? (
              <>
                <button ref={saveRef} type="button" className="btn btn-primary" onClick={upload} disabled={locked}>
                  {busy === 'saving' ? 'Saving…' : 'Save photo'}
                </button>
                <button type="button" className="btn" onClick={cancel} disabled={locked}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button ref={chooseRef} type="button" className="btn" onClick={() => inputRef.current?.click()} disabled={locked} aria-describedby={ids.hint}>
                  <Icon name="upload" /> {busy === 'reading' ? 'Reading…' : hasPhoto ? 'Change photo' : 'Upload photo'}
                </button>
                {hasPhoto && (
                  <button type="button" className="btn btn-ghost-danger" onClick={remove} disabled={locked}>
                    {busy === 'removing' ? 'Removing…' : 'Remove photo'}
                  </button>
                )}
              </>
            )}
          </div>
          <input
            ref={inputRef}
            type="file"
            accept={PHOTO_ACCEPT}
            hidden
            onChange={(e) => {
              choose(e.target.files?.[0])
              e.target.value = '' // the same file can be chosen again
            }}
          />
        </div>
      </div>
      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      <LiveMessage message={message} />
    </section>
  )
}

// ---------- company, role and college ----------
const DETAIL_FIELDS = [
  { key: 'company', label: 'Company', autoComplete: 'organization' },
  { key: 'jobTitle', label: 'Role', autoComplete: 'organization-title' },
  { key: 'college', label: 'College', autoComplete: 'off' },
]
/** { field: why it can't be saved } by the rules the server applies too (lib/username.js), or null. */
function detailProblems(values) {
  const problems = DETAIL_FIELDS.map(({ key }) => [key, detailProblem(values[key])]).filter(([, problem]) => problem)
  return problems.length ? Object.fromEntries(problems) : null
}

const detailValues = (from) => Object.fromEntries(DETAIL_FIELDS.map(({ key }) => [key, String(from?.[key] ?? '')]))

/** Company, role and college: all optional, shown under your name. A refused one is explained at its field. */
function DetailsSection({ user, onSave }) {
  const [values, setValues] = useState(() => detailValues(user))
  const [errors, setErrors] = useState({}) // field -> why it can't be saved
  const [message, setMessage] = useState(null)
  const [busy, setBusy] = useState(false)
  const inputs = useRef({})
  const ids = { title: useId(), field: useId() }
  const idOf = (key, part = 'input') => `${ids.field}-${key}-${part}`

  function showErrors(problems) {
    setErrors(problems)
    inputs.current[DETAIL_FIELDS.find(({ key }) => problems[key])?.key]?.focus()
  }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    const clean = Object.fromEntries(DETAIL_FIELDS.map(({ key }) => [key, normalizeDetail(values[key])]))
    setMessage(null)
    const problems = detailProblems(clean)
    if (problems) return showErrors(problems)
    setErrors({})
    setBusy(true)
    try {
      setValues(detailValues(await onSave(clean)))
      setMessage({ kind: 'success', text: 'Profile details saved.' })
    } catch (err) {
      const field = DETAIL_FIELDS.find(({ key }) => key === err.data?.field)?.key
      if (field) showErrors({ [field]: err.message })
      else setMessage({ kind: 'error', text: err.message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="account-section" onSubmit={submit} aria-labelledby={ids.title} noValidate>
      <h2 id={ids.title}>Profile details</h2>
      <p className="muted intro">All optional. Shown under your name, to everyone who can see your profile.</p>
      <div className="details-grid">
        {DETAIL_FIELDS.map(({ key, label, autoComplete }) => (
          <div key={key} className="field">
            <label className="field-label" htmlFor={idOf(key)}>
              {label}
            </label>
            <input
              id={idOf(key)}
              ref={(el) => {
                inputs.current[key] = el
              }}
              className="input"
              value={values[key]}
              onChange={(e) => {
                const value = e.target.value
                setValues((cur) => ({ ...cur, [key]: value }))
                setErrors((cur) => (cur[key] ? { ...cur, [key]: '' } : cur))
              }}
              autoComplete={autoComplete}
              aria-invalid={errors[key] ? true : undefined}
              aria-describedby={errors[key] ? idOf(key, 'error') : undefined}
            />
            {errors[key] && (
              <span id={idOf(key, 'error')} className="field-error">
                {errors[key]}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save details'}
        </button>
      </div>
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

/** "Show when I'm online": on by default; off hides your status, and you then don't see others' either. */
function PresenceSection({ show, onChange }) {
  const ids = { title: useId(), toggle: useId(), hint: useId() }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function toggle(event) {
    const next = event.target.checked
    setBusy(true)
    setError('')
    try {
      await onChange(next)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Online status</h2>
      <div className="switch-row">
        <input
          id={ids.toggle}
          type="checkbox"
          role="switch"
          className="switch"
          checked={show}
          onChange={toggle}
          disabled={busy}
          aria-describedby={ids.hint}
        />
        <div>
          <label className="switch-label" htmlFor={ids.toggle}>
            Show when I'm online
          </label>
          <p id={ids.hint} className="field-hint">
            {show
              ? "People you follow or who follow you can see when you're online, or when you were last active. Nobody else can."
              : "Hidden. You also don't see when others are online: it works both ways."}
          </p>
        </div>
      </div>
      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

/** One on/off setting: a switch, its label and a hint; the switch is saved as soon as it is flipped. */
function SettingSwitch({ label, hint, checked, disabled = false, onChange }) {
  const ids = { toggle: useId(), hint: useId() }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function toggle(event) {
    const next = event.target.checked
    setBusy(true)
    setError('')
    try {
      await onChange(next)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="switch-row">
        <input
          id={ids.toggle}
          type="checkbox"
          role="switch"
          className="switch"
          checked={checked}
          onChange={toggle}
          disabled={busy || disabled}
          aria-describedby={ids.hint}
        />
        <div>
          <label className="switch-label" htmlFor={ids.toggle}>
            {label}
          </label>
          <p id={ids.hint} className="field-hint">
            {hint}
          </p>
        </div>
      </div>
      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/**
 * The bell, and an email when you're away. Nothing is emailed to an address until its owner confirms it,
 * so while yours isn't confirmed this offers to send the link.
 */
function NotificationsSection({ user, canEmail, onChange, onConfirmEmail }) {
  const ids = { title: useId() }
  const [sending, setSending] = useState(false)
  const [confirm, setConfirm] = useState(null) // { kind, text } after asking for the link

  async function sendLink() {
    setSending(true)
    setConfirm(null)
    try {
      const res = await onConfirmEmail()
      setConfirm(
        res.verified
          ? { kind: 'success', text: `${res.email || user.email} is already confirmed.` }
          : { kind: 'success', text: `We sent a link to ${res.email || user.email}. Open it within 24 hours to confirm your address.` },
      )
    } catch (err) {
      setConfirm({ kind: 'error', text: err.message })
    } finally {
      setSending(false)
    }
  }

  let emailHint
  if (!canEmail) emailHint = "This server isn't set up to send email yet."
  else if (!user.notifyEmail) emailHint = "Off. You only hear about new messages while ReferBuddy is open."
  else {
    emailHint =
      "If someone messages you after you've been away from ReferBuddy for 15 minutes, you get one email saying who wrote " +
      "(never what). No more emails until you've been back."
  }

  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Notifications</h2>
      <SettingSwitch
        label="Show notifications"
        hint={
          user.notifyBell
            ? 'The bell at the top shows new messages, follow requests and accepted requests while ReferBuddy is open.'
            : 'Off. The bell is hidden; the Messages and People tabs still show their counts.'
        }
        checked={user.notifyBell}
        onChange={(bell) => onChange({ bell })}
      />
      <SettingSwitch
        label="Email me when I'm away"
        hint={emailHint}
        checked={canEmail && user.notifyEmail}
        disabled={!canEmail}
        onChange={(email) => onChange({ email })}
      />
      {canEmail && user.notifyEmail && !user.emailVerified && (
        <div className="alert banner banner-wrap">
          <span>
            Confirm <strong>{user.email}</strong> first: nothing is emailed to an address until its owner confirms it.
          </span>
          <button type="button" className="btn btn-sm btn-primary" onClick={sendLink} disabled={sending}>
            {sending ? 'Sending…' : 'Send confirmation link'}
          </button>
        </div>
      )}
      {canEmail && user.emailVerified && (
        <p className="field-hint confirmed-email">
          <Icon name="check" /> {user.email} is confirmed.
        </p>
      )}
      <LiveMessage message={confirm} />
    </section>
  )
}

/** Whether you can show up under "Suggested for you" for other people. */
function SuggestionsSection({ show, onChange }) {
  const ids = { title: useId() }
  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Suggestions</h2>
      <SettingSwitch
        label="Suggest me to others"
        hint={
          show
            ? 'You can appear under "Suggested for you", for example to people at your company or college. They see what search shows: your name, username, details and photo.'
            : "Off. You're not suggested to anyone, but people can still find you by searching."
        }
        checked={show}
        onChange={onChange}
      />
    </section>
  )
}

/** Light, Dark or Automatic (as the device is set). Kept in this browser, not with the account. */
function AppearanceSection() {
  const theme = useTheme()
  const device = useDeviceTheme()
  const ids = { title: useId(), hint: useId() }
  const hint =
    theme === 'auto'
      ? `Follows your device's setting, which is ${device} right now.`
      : `Always ${theme}, whatever your device is set to.`
  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>Appearance</h2>
      <p className="muted intro">How ReferBuddy looks in this browser. It's saved here, not with your account.</p>
      <ThemeChoice labelledBy={ids.title} describedBy={ids.hint} />
      <p id={ids.hint} className="field-hint">
        {hint}
      </p>
    </section>
  )
}

/**
 * Your account settings: name, photo, company / role / college, username (a few changes a year), email,
 * online status, notifications, suggestions, appearance (this browser's theme) and password.
 */
export function AccountPage({
  user,
  api,
  canEmail = false,
  onChangeName,
  onChangePhoto,
  onChangeDetails,
  onChangeUsername,
  onChangePassword,
  onChangePresence,
  onChangeNotifications,
  onChangeSuggestMe,
  onConfirmEmail,
}) {
  const ids = { heading: useId(), email: useId() }
  return (
    <section className="card account-page" aria-labelledby={ids.heading}>
      <h1 id={ids.heading} className="page-title" tabIndex={-1}>
        Your account
      </h1>
      <NameSection name={user.name} onSave={onChangeName} />
      <PhotoSection user={user} onSave={onChangePhoto} />
      <DetailsSection user={user} onSave={onChangeDetails} />
      <UsernameSection username={user.username} api={api} onSave={onChangeUsername} />
      <section className="account-section" aria-labelledby={ids.email}>
        <h2 id={ids.email}>Email</h2>
        <p className="account-value">{user.email}</p>
        <p className="muted intro">You sign in with it. People who follow you never see it.</p>
      </section>
      {/* Shown once the server reports the setting (servers without online status leave it out). */}
      {onChangePresence && typeof user.showPresence === 'boolean' && <PresenceSection show={user.showPresence} onChange={onChangePresence} />}
      {/* Shown once the server reports these settings. */}
      {onChangeNotifications && typeof user.notifyBell === 'boolean' && (
        <NotificationsSection user={user} canEmail={canEmail} onChange={onChangeNotifications} onConfirmEmail={onConfirmEmail} />
      )}
      {onChangeSuggestMe && typeof user.suggestMe === 'boolean' && <SuggestionsSection show={user.suggestMe} onChange={onChangeSuggestMe} />}
      {api && <ApiKeysSection api={api} />}
      <AppearanceSection />
      <PasswordSection onSubmit={onChangePassword} />
    </section>
  )
}
