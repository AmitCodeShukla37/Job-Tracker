import { forwardRef, useId, useRef, useState } from 'react'
import { cls } from '../lib/format.js'
import { nameProblem, normalizeName } from '../lib/username.js'
import { Icon } from './Icon.jsx'
import { ChangePasswordForm, PasswordInput } from './Password.jsx'
import { USERNAME_RULES, UsernameField, useUsernameCheck } from './Username.jsx'

const asList = (value) => (Array.isArray(value) ? value : [])

function Brand() {
  return (
    <>
      <span className="brand-mark large" aria-hidden="true">
        <Icon name="briefcase" size={26} />
      </span>
      <h1>Job Tracker</h1>
    </>
  )
}

function Notice({ text }) {
  if (!text) return null
  return (
    <p className="alert" role="status">
      {text}
    </p>
  )
}

function ErrorMessage({ text }) {
  if (!text) return null
  return (
    <p className="alert alert-error" role="alert">
      {text}
    </p>
  )
}

/** Label, input and (linked to the input) an error or a hint under it. Other props go to the input. */
const TextField = forwardRef(function TextField({ id, label, error, hint, className = 'signin-field', ...rest }, ref) {
  const messageId = useId()
  const message = error || hint
  return (
    <div className={cls('field', className)}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <input
        ref={ref}
        id={id}
        className="input"
        aria-invalid={error ? true : undefined}
        aria-describedby={message ? messageId : undefined}
        {...rest}
      />
      {message && (
        <span id={messageId} className={error ? 'field-error' : 'field-hint'}>
          {message}
        </span>
      )}
    </div>
  )
})

/** The same for a password, with show/hide. */
const PasswordField = forwardRef(function PasswordField({ id, label, error, ...rest }, ref) {
  const messageId = useId()
  return (
    <div className="field signin-field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <PasswordInput
        ref={ref}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? messageId : undefined}
        {...rest}
      />
      {error && (
        <span id={messageId} className="field-error">
          {error}
        </span>
      )}
    </div>
  )
})

/**
 * Signed out: sign in, or create an account while sign-ups are open. On your own computer, before
 * the admin account exists, it starts with how to create that.
 */
export function AuthScreen({ session, notice, localSetup }) {
  const [mode, setMode] = useState(localSetup ? 'setup' : 'signin')
  const [email, setEmail] = useState('') // kept when switching between the forms
  const show = (next) => {
    session.clearAuthMessages()
    setMode(next)
  }
  const toSignUp = session.signupsOpen ? () => show('signup') : null
  const shared = { email, onEmail: setEmail, busy: session.signingIn, error: session.authError }

  if (mode === 'setup') return <SetupRequired notice={notice} onSignIn={() => show('signin')} onSignUp={toSignUp} />
  if (mode === 'signup') return <SignUp {...shared} onSignUp={session.signUp} onSignIn={() => show('signin')} />
  return <SignIn {...shared} notice={notice} onSignIn={session.signIn} onSignUp={toSignUp} />
}

export function SignIn({ email, onEmail, onSignIn, onSignUp, busy, error, notice }) {
  const [password, setPassword] = useState('')
  const ids = { email: useId(), password: useId() }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    if (!(await onSignIn(email, password))) setPassword('')
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <Brand />
        {!error && <Notice text={notice} />}
        <TextField
          id={ids.email}
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => onEmail(e.target.value)}
          required
          autoFocus={!email}
        />
        <PasswordField
          id={ids.password}
          label="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
          autoFocus={Boolean(email)}
        />
        <ErrorMessage text={error} />
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {onSignUp && (
          <p className="signin-switch">
            New here?{' '}
            <button type="button" className="link-btn" onClick={onSignUp}>
              Create an account
            </button>
          </p>
        )}
      </form>
    </main>
  )
}

/**
 * Name, username (checked live), email, password and the password again: for signing up, and for
 * the first admin account. onSubmit({ name, email, username, password }) resolves to { ok } or, when
 * the server refused one field, { field, message, suggestions, taken } (see useSession).
 */
function NewAccountForm({ intro, submitLabel, busyLabel, email, onEmail, onSubmit, busy, error, children }) {
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [conflict, setConflict] = useState(null) // the server refused this username
  const [showUsernameErrors, setShowUsernameErrors] = useState(false)
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [errors, setErrors] = useState({}) // field -> message: name, email, password, repeat
  const refs = { name: useRef(null), username: useRef(null), email: useRef(null), password: useRef(null), repeat: useRef(null) }
  const check = useUsernameCheck(username, { conflict })
  const ids = { name: useId(), username: useId(), email: useId(), password: useId(), repeat: useId() }

  /** Show why a field can't be used, and go to it. */
  function refuse(field, message) {
    setErrors({ [field]: message })
    refs[field]?.current?.focus()
  }
  /** Editing a field clears its error. */
  const edit = (field, set) => (e) => {
    set(e.target.value)
    if (errors[field]) setErrors((all) => ({ ...all, [field]: '' }))
  }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    const cleanName = normalizeName(name)
    const nameError = nameProblem(cleanName)
    if (nameError) return refuse('name', nameError)
    if (!check.ok) {
      setShowUsernameErrors(true)
      refs.username.current?.focus()
      return
    }
    if (password !== repeat) return refuse('repeat', 'The passwords do not match.')
    setErrors({})
    const result = await onSubmit({ name: cleanName, email: email.trim(), username: check.name, password })
    if (result?.ok || !result?.field) return
    if (result.field === 'username') {
      setConflict({ username: check.name, message: result.message, suggestions: result.suggestions, taken: result.taken })
      refs.username.current?.focus()
    } else {
      refuse(result.field, result.message)
    }
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <Brand />
        <p>{intro}</p>
        <TextField
          ref={refs.name}
          id={ids.name}
          label="Name"
          hint="Shown on your page and to the people who follow you."
          error={errors.name}
          value={name}
          onChange={edit('name', setName)}
          autoComplete="name"
          required
          autoFocus
        />
        <UsernameField
          ref={refs.username}
          id={ids.username}
          className="signin-field"
          value={username}
          onChange={setUsername}
          check={check}
          hint={`How people find and follow you. ${USERNAME_RULES}`}
          showErrors={showUsernameErrors}
          placeholder="your_name"
          required
        />
        <TextField
          ref={refs.email}
          id={ids.email}
          label="Email"
          hint="You sign in with it. People who follow you never see it."
          error={errors.email}
          type="email"
          autoComplete="username"
          value={email}
          onChange={edit('email', onEmail)}
          required
        />
        <PasswordField
          ref={refs.password}
          id={ids.password}
          label="Password (at least 12 characters)"
          error={errors.password}
          value={password}
          onChange={edit('password', setPassword)}
          autoComplete="new-password"
        />
        <PasswordField
          ref={refs.repeat}
          id={ids.repeat}
          label="Repeat password"
          error={errors.repeat}
          value={repeat}
          onChange={edit('repeat', setRepeat)}
          autoComplete="new-password"
        />
        <ErrorMessage text={error} />
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? busyLabel : submitLabel}
        </button>
        {children}
      </form>
    </main>
  )
}

export function SignUp({ email, onEmail, onSignUp, onSignIn, busy, error }) {
  return (
    <NewAccountForm
      intro="Create your account. Your applications are private: only people you let follow you can see them."
      submitLabel="Create account"
      busyLabel="Creating your account…"
      email={email}
      onEmail={onEmail}
      onSubmit={onSignUp}
      busy={busy}
      error={error}
    >
      <p className="signin-switch">
        Already have an account?{' '}
        <button type="button" className="link-btn" onClick={onSignIn}>
          Sign in
        </button>
      </p>
    </NewAccountForm>
  )
}

/** On your own computer, before the admin account exists: how to create it. */
export function SetupRequired({ notice, onSignIn, onSignUp }) {
  return (
    <main className="signin">
      <div className="signin-card">
        <Brand />
        <Notice text={notice} />
        <p>The admin account hasn't been created yet. In the project folder, run:</p>
        <pre className="command">
          <code>npm run set-password</code>
        </pre>
        <p className="fineprint">Choose your email and a password, then reload this page.</p>
        <p className="signin-switch">
          Already have an account?{' '}
          <button type="button" className="link-btn" onClick={onSignIn}>
            Sign in
          </button>
        </p>
        {onSignUp && (
          <p className="signin-switch">
            New here?{' '}
            <button type="button" className="link-btn" onClick={onSignUp}>
              Create an account
            </button>
          </p>
        )}
      </div>
    </main>
  )
}

/** The private one-time setup link (#setup=...) carries the setup token, so this form only asks for the account. */
export function CreateLogin({ onCreate, busy, error }) {
  const [email, setEmail] = useState('')
  return (
    <NewAccountForm
      intro="Create your account. You'll be this site's admin, so you can add people and choose whether others can sign up."
      submitLabel="Create account"
      busyLabel="Creating…"
      email={email}
      onEmail={setEmail}
      onSubmit={onCreate}
      busy={busy}
      error={error}
    />
  )
}

/** "Signed in as … Sign out", for the screens shown before the dashboard. */
function SignOutLine({ session }) {
  const [error, setError] = useState('')
  const [signingOut, setSigningOut] = useState(false)

  async function signOut() {
    setError('')
    setSigningOut(true)
    try {
      await session.signOut()
    } catch (err) {
      setError(`Couldn't sign out, so you're still signed in. ${err.message}`)
      setSigningOut(false)
    }
  }

  return (
    <>
      <p className="signin-switch">
        Signed in as {session.user.email}.{' '}
        <button type="button" className="link-btn" onClick={signOut} disabled={signingOut}>
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </p>
      <ErrorMessage text={error} />
    </>
  )
}

/** Signed in with a temporary password: choose your own before anything else. */
export function ChangePasswordScreen({ session }) {
  return (
    <main className="signin">
      <div className="signin-card">
        <Brand />
        <h2>Choose a new password</h2>
        <p>You signed in with a temporary password. Choose your own to continue.</p>
        <ChangePasswordForm onSubmit={session.changePassword} submitLabel="Save and continue" block />
        <SignOutLine session={session} />
      </div>
    </main>
  )
}

/**
 * Accounts without a username yet (older ones, and ones the admin added) choose their name and
 * username before anything else. Nothing is ever made up for them.
 */
export function ChooseUsernameScreen({ session }) {
  const { user } = session
  const [name, setName] = useState(user.name)
  const [nameError, setNameError] = useState('')
  const [username, setUsername] = useState('')
  const [conflict, setConflict] = useState(null)
  const [showUsernameErrors, setShowUsernameErrors] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const nameRef = useRef(null)
  const usernameRef = useRef(null)
  const check = useUsernameCheck(username, { fetcher: session.api, conflict })
  const ids = { name: useId(), username: useId() }

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    const cleanName = normalizeName(name)
    const problem = nameProblem(cleanName)
    if (problem) {
      setNameError(problem)
      nameRef.current?.focus()
      return
    }
    if (!check.ok) {
      setShowUsernameErrors(true)
      usernameRef.current?.focus()
      return
    }
    setBusy(true)
    setError('')
    setNameError('')
    try {
      await session.changeName(cleanName)
    } catch (err) {
      setBusy(false)
      if (err.status === 400) {
        setNameError(err.message)
        nameRef.current?.focus()
      } else {
        setError(err.message)
      }
      return
    }
    try {
      await session.changeUsername(check.name) // with a username, the dashboard comes next
    } catch (err) {
      setBusy(false)
      if (err.status === 409 || err.data?.field === 'username') {
        setConflict({ username: check.name, message: err.message, suggestions: asList(err.data?.suggestions), taken: err.status === 409 })
        usernameRef.current?.focus()
      } else {
        setError(err.message)
      }
      return
    }
    session.refresh().catch(() => {})
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <Brand />
        <h2>Choose your username</h2>
        <p>People find and follow you by your username. Pick your own; you can change it up to 5 times a year.</p>
        <TextField
          ref={nameRef}
          id={ids.name}
          label="Name"
          hint="Shown on your page and to the people who follow you."
          error={nameError}
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            setNameError('')
          }}
          autoComplete="name"
          required
          autoFocus={!user.name}
        />
        <UsernameField
          ref={usernameRef}
          id={ids.username}
          className="signin-field"
          value={username}
          onChange={setUsername}
          check={check}
          showErrors={showUsernameErrors}
          placeholder="your_name"
          required
          autoFocus={Boolean(user.name)}
        />
        <ErrorMessage text={error} />
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Saving…' : 'Save and continue'}
        </button>
        <SignOutLine session={session} />
      </form>
    </main>
  )
}

export function Splash({ children = 'Loading…' }) {
  return (
    <div className="splash" role="status">
      {children}
    </div>
  )
}
