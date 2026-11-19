import { useCallback, useEffect, useState } from 'react'
import { apiFetch, createApiBackend } from './backends/api.js'

/**
 * Who is signed in.
 *  status: 'loading' | 'setup' (no account yet) | 'signedOut' | 'ready' | 'error'
 */
export function useSession() {
  const [state, setState] = useState({ status: 'loading' })
  const [authError, setAuthError] = useState('')
  const [signingIn, setSigningIn] = useState(false)

  const signedOut = useCallback((notice = '') => setState({ status: 'signedOut', notice }), [])
  const needsSetup = useCallback(
    (info = {}) => setState({ status: 'setup', hosted: Boolean(info.hosted), webSetup: Boolean(info.webSetup) }),
    [],
  )
  const signedIn = useCallback(
    (s) => {
      if (!s?.authenticated) return signedOut()
      setState({
        status: 'ready',
        user: { email: s.email, hosted: Boolean(s.hosted) },
        backend: createApiBackend({ onUnauthorized: () => signedOut('Your session has ended. Sign in again.') }),
      })
    },
    [signedOut],
  )

  useEffect(() => {
    let cancelled = false
    apiFetch('/api/session')
      .then((s) => {
        if (cancelled) return
        if (!s) throw new Error('The Job Tracker server sent an empty reply.')
        if (s.setupRequired) needsSetup(s)
        else signedIn(s)
      })
      .catch((err) => {
        if (!cancelled) setState({ status: 'error', message: err.message })
      })
    return () => {
      cancelled = true
    }
  }, [needsSetup, signedIn])

  const signIn = useCallback(
    async (email, password) => {
      setAuthError('')
      setSigningIn(true)
      try {
        signedIn(await apiFetch('/api/login', { method: 'POST', body: { email, password } }))
        return true
      } catch (err) {
        if (err.status === 409) needsSetup(err.data || {})
        else setAuthError(err.message)
        return false
      } finally {
        setSigningIn(false)
      }
    },
    [needsSetup, signedIn],
  )

  /** One-time setup in the browser (needs the server's JOB_TRACKER_SETUP_TOKEN). */
  const createLogin = useCallback(
    async (email, password, token) => {
      setAuthError('')
      setSigningIn(true)
      try {
        signedIn(await apiFetch('/api/setup', { method: 'POST', body: { email, password, token } }))
        return true
      } catch (err) {
        if (err.status === 409) signedOut('A login already exists. Sign in with it.')
        else setAuthError(err.message)
        return false
      } finally {
        setSigningIn(false)
      }
    },
    [signedIn, signedOut],
  )

  const signOut = useCallback(async () => {
    try {
      await apiFetch('/api/logout', { method: 'POST', body: {} })
    } catch {
      // signed out locally either way
    }
    signedOut()
  }, [signedOut])

  return { ...state, signIn, createLogin, signOut, authError, signingIn }
}
