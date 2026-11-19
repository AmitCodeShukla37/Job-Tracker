import { useEffect, useState } from 'react'
import { useSession } from './useSession.js'
import { Dashboard } from './components/Dashboard.jsx'
import { AuthScreen, ChangePasswordScreen, ChooseUsernameScreen, CreateLogin, Splash } from './components/SignIn.jsx'

/**
 * The private one-time setup link looks like https://<site>/#setup=<token>. The token stays after
 * the "#", so it is never sent to the server in the URL (only in the setup request itself), and it
 * is removed from the address bar straight away.
 */
function takeSetupToken() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('setup')
  if (token) window.history.replaceState(null, '', window.location.pathname + window.location.search)
  return token || ''
}

export default function App() {
  const session = useSession()
  const [setupToken, setSetupToken] = useState(takeSetupToken)

  // Once someone is signed in, the setup link has done its job.
  useEffect(() => {
    if (session.status === 'ready') setSetupToken('')
  }, [session.status])

  switch (session.status) {
    case 'loading':
      return <Splash />
    case 'error':
      return (
        <Splash>
          <p>{session.message}</p>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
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
          notice={session.notice || linkNotice}
          localSetup={session.setupRequired && !session.hosted}
        />
      )
    }
    default:
      // Before the dashboard: a temporary password is replaced first, then a username is chosen
      // (older and admin-added accounts don't have one yet).
      if (session.user.mustChangePassword) return <ChangePasswordScreen session={session} />
      if (!session.user.username) return <ChooseUsernameScreen key={session.user.id} session={session} />
      return <Dashboard key={session.user.id} session={session} />
  }
}
