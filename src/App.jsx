import { useEffect, useState } from 'react'
import { apiFetch } from './backends/api.js'
import { useSession } from './useSession.js'
import { Dashboard } from './components/Dashboard.jsx'
import { AuthScreen, ChangePasswordScreen, ChooseUsernameScreen, CreateLogin, Splash } from './components/SignIn.jsx'

/**
 * The private one-time setup link looks like https://<site>/#setup=<token>. The token stays after
 * the "#", so it is never sent to the server in the URL (only in the setup request itself), and it
 * is removed from the address bar straight away.
 */
function takeSetupToken() {
  // Not URLSearchParams: it turns "+" into a space, and base64 tokens ("npm run pepper") often have a "+".
  const match = /(?:^#|&)setup=([^&]*)/.exec(window.location.hash)
  if (!match) return ''
  window.history.replaceState(null, '', window.location.pathname + window.location.search)
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1] // a "%" that isn't an escape: keep the token as written
  }
}

/**
 * The link in a confirmation email: https://<site>/#verify=<token>. Like the setup token it stays after the
 * "#" (out of the server's logs) and leaves the address bar at once.
 */
function takeVerifyToken() {
  const match = /(?:^#|&)verify=([A-Za-z0-9_-]+)/.exec(window.location.hash)
  if (!match) return ''
  window.history.replaceState(null, '', window.location.pathname + window.location.search)
  return match[1]
}

// Taken once per page load, not while rendering: in development React renders App twice, and the
// second render would find the token already gone from the address bar.
const setupTokenAtLoad = takeSetupToken()
const verifyTokenAtLoad = takeVerifyToken()
// A link works once: sent once per page load, however often the effect below runs.
let verifying = null
const verifyOnce = () => (verifying ??= apiFetch('/api/verify-email', { method: 'POST', body: { token: verifyTokenAtLoad } }))

/** The outcome of an email confirmation link opened with this page ({ kind, text }), or null; and a way to hide it. */
function useEmailConfirmation(onConfirmed) {
  const [notice, setNotice] = useState(verifyTokenAtLoad ? { kind: 'info', text: 'Confirming your email…' } : null)
  useEffect(() => {
    if (!verifyTokenAtLoad) return undefined
    let live = true
    verifyOnce().then(
      (res) => {
        if (!live) return
        setNotice({ kind: 'success', text: `${res?.email || 'Your email'} is confirmed. ReferBuddy can now email you about messages while you're away.` })
        onConfirmed()
      },
      (err) => live && setNotice({ kind: 'error', text: err.message }),
    )
    return () => {
      live = false
    }
  }, []) // once per page load
  return [notice, () => setNotice(null)]
}

export default function App() {
  const session = useSession()
  const [setupToken, setSetupToken] = useState(setupTokenAtLoad)
  // Signed in already: show the address as confirmed (the account page reads it from the session).
  const [confirmation, dismissConfirmation] = useEmailConfirmation(() => session.refresh().catch(() => {}))

  // Once someone is signed in, the setup link has done its job.
  useEffect(() => {
    if (session.status === 'ready') setSetupToken('')
  }, [session.status])

  switch (session.status) {
    case 'loading':
      return <Splash />
    case 'error':
      // Not a page reload: the setup token has left the address bar, so a reload would lose it.
      return (
        <Splash>
          <p>{session.message}</p>
          <button type="button" className="btn" onClick={session.retry}>
            Try again
          </button>
        </Splash>
      )
    case 'signedOut': {
      if (setupToken && session.setupRequired && session.webSetup) {
        return (
          <CreateLogin
            onCreate={(account) => session.createLogin(account, setupToken)}
            busy={session.signingIn}
            error={session.authError}
          />
        )
      }
      // A setup link that can't be used: say why instead of quietly showing the sign-in form.
      const linkNotice = !setupToken
        ? ''
        : session.setupRequired
          ? 'This setup link is not valid.'
          : 'This site is already set up. Sign in with your account.'
      // Online, visitors never see setup hints. On your own computer, show how to create the admin account.
      return (
        <AuthScreen
          session={session}
          notice={confirmation?.text || session.notice || linkNotice}
          localSetup={session.setupRequired && !session.hosted}
        />
      )
    }
    default:
      // Before the dashboard: a temporary password is replaced first, then a username is chosen
      // (older and admin-added accounts don't have one yet).
      if (session.user.mustChangePassword) return <ChangePasswordScreen session={session} />
      if (!session.user.username) return <ChooseUsernameScreen key={session.user.id} session={session} />
      return <Dashboard key={session.user.id} session={session} notice={confirmation} onDismissNotice={dismissConfirmation} />
  }
}
