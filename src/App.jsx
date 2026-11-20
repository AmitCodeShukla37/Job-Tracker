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

// Taken once per page load, not while rendering: in development React renders App twice, and the
// second render would find the token already gone from the address bar.
const setupTokenAtLoad = takeSetupToken()

export default function App() {
  const session = useSession()
  const [setupToken, setSetupToken] = useState(setupTokenAtLoad)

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
