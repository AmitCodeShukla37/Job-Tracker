import { useId, useState } from 'react'
import { Icon } from './Icon.jsx'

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

export function SignIn({ onSignIn, busy, error, notice }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const emailId = useId()
  const passwordId = useId()

  async function submit(e) {
    e.preventDefault()
    if (!(await onSignIn(email, password))) setPassword('')
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <Brand />
        {notice && !error && (
          <p className="alert" role="status">
            {notice}
          </p>
        )}
        <div className="field signin-field">
          <label className="field-label" htmlFor={emailId}>
            Email
          </label>
          <input
            id={emailId}
            className="input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
          />
        </div>
        <div className="field signin-field">
          <label className="field-label" htmlFor={passwordId}>
            Password
          </label>
          <PasswordInput id={passwordId} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </div>
        {error && (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}

function PasswordInput({ id, value, onChange, autoComplete }) {
  const [show, setShow] = useState(false)
  return (
    <span className="password-input">
      <input id={id} className="input" type={show ? 'text' : 'password'} autoComplete={autoComplete} value={value} onChange={onChange} required />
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
}

/** First run: create the login in the browser (with the setup token) or via the command line. */
export function SetupRequired({ hosted, webSetup, onCreate, busy, error }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [token, setToken] = useState('')
  const [mismatch, setMismatch] = useState(false)
  const ids = { email: useId(), password: useId(), repeat: useId(), token: useId() }

  if (!webSetup) {
    return (
      <main className="signin">
        <div className="signin-card">
          <Brand />
          <p>No login has been created yet. On your computer, in the project folder, run:</p>
          <pre className="command">
            <code>{hosted ? 'npm run set-password:vercel' : 'npm run set-password'}</code>
          </pre>
          <p className="fineprint">
            {hosted
              ? 'Or set JOB_TRACKER_SETUP_TOKEN in Vercel to create it here instead (see README).'
              : 'Choose your email and a password, then reload this page.'}
          </p>
        </div>
      </main>
    )
  }

  async function submit(e) {
    e.preventDefault()
    if (password !== repeat) return setMismatch(true)
    setMismatch(false)
    await onCreate(email, password, token)
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <Brand />
        <p>Create your login. This works once, with the setup token you set as JOB_TRACKER_SETUP_TOKEN.</p>
        <div className="field signin-field">
          <label className="field-label" htmlFor={ids.email}>
            Email
          </label>
          <input id={ids.email} className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </div>
        <div className="field signin-field">
          <label className="field-label" htmlFor={ids.password}>
            Password (at least 12 characters)
          </label>
          <PasswordInput id={ids.password} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </div>
        <div className="field signin-field">
          <label className="field-label" htmlFor={ids.repeat}>
            Repeat password
          </label>
          <PasswordInput id={ids.repeat} value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" />
        </div>
        <div className="field signin-field">
          <label className="field-label" htmlFor={ids.token}>
            Setup token
          </label>
          <input id={ids.token} className="input mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required />
        </div>
        {(mismatch || error) && (
          <p className="alert alert-error" role="alert">
            {mismatch ? 'The passwords do not match.' : error}
          </p>
        )}
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Creating…' : 'Create login'}
        </button>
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
