import { useSession } from './useSession.js'
import { Dashboard } from './components/Dashboard.jsx'
import { SetupRequired, SignIn, Splash } from './components/SignIn.jsx'

export default function App() {
  const session = useSession()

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
    case 'setup':
      return (
        <SetupRequired
          hosted={session.hosted}
          webSetup={session.webSetup}
          onCreate={session.createLogin}
          busy={session.signingIn}
          error={session.authError}
        />
      )
    case 'signedOut':
      return <SignIn onSignIn={session.signIn} busy={session.signingIn} error={session.authError} notice={session.notice} />
    default:
      return <Dashboard key={session.user.email} session={session} />
  }
}
