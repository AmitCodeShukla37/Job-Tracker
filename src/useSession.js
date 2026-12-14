import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, authedFetch, createApiBackend } from './backends/api.js'

const SESSION_ENDED = 'Your session has ended. Sign in again.'

/** What a session reply says about the site itself. */
const siteInfo = (s) => ({
  hosted: Boolean(s.hosted),
  signupsOpen: Boolean(s.signupsOpen),
  setupRequired: Boolean(s.setupRequired),
  webSetup: Boolean(s.webSetup),
  canEmail: Boolean(s.canEmail), // the server can send email (confirming addresses, away-emails)
})

/** Company, role and college as the server last saved them ('' when not given). */
const detailsFrom = (d) => ({ company: String(d?.company ?? ''), jobTitle: String(d?.jobTitle ?? ''), college: String(d?.college ?? '') })

/**
 * The signed-in person, with `hosted` copied in (the Data panel reads user.hosted). name and
 * username are '' until chosen; avatarVersion is 0 without a photo. showPresence is copied only when
 * the server sends it (the Account page offers the online-status switch once it is there).
 */
const userFrom = (s) => ({
  id: s.user.id,
  email: String(s.user.email ?? ''),
  name: String(s.user.name ?? ''),
  username: String(s.user.username ?? ''),
  role: s.user.role === 'admin' ? 'admin' : 'user',
  mustChangePassword: Boolean(s.user.mustChangePassword),
  createdAt: String(s.user.createdAt ?? ''), // "member since"
  hosted: Boolean(s.hosted),
  ...detailsFrom(s.user),
  avatarVersion: Math.max(0, Number(s.user.avatarVersion) || 0),
  ...(typeof s.user.showPresence === 'boolean' && { showPresence: s.user.showPresence }),
  // Notification and suggestion settings, once the server reports them (the Account page offers them then).
  ...(typeof s.user.notifyBell === 'boolean' && {
    notifyBell: s.user.notifyBell,
    notifyEmail: s.user.notifyEmail !== false,
    emailVerified: s.user.emailVerified === true,
    suggestMe: s.user.suggestMe !== false,
  }),
})

/**
 * An error about one field ({ error, field, suggestions? }) goes back to the form, to show at that
 * field: { field, message, suggestions, taken }.
 */
const fieldError = (err) =>
  err.data?.field
    ? {
        field: String(err.data.field),
        message: err.message,
        suggestions: Array.isArray(err.data.suggestions) ? err.data.suggestions : [],
        taken: err.status === 409,
      }
    : null

/**
 * Who is signed in, and how this site lets people in.
 *  status: 'loading' | 'signedOut' | 'ready' | 'error'
 *  message (when error): why the session couldn't be read; retry() tries again
 *  user (when ready): { id, email, name, username, role: 'admin' | 'user', mustChangePassword, createdAt, hosted,
 *                       company, jobTitle, college, avatarVersion, showPresence?,
 *                       notifyBell?, notifyEmail?, emailVerified?, suggestMe? }
 *  hosted: running online; signupsOpen: anyone can create an account; canEmail: the server can send email
 *  setupRequired: no admin account exists yet; webSetup: the private setup link can create one
 *  notice: a message for the sign-in screen
 *  backend, api (when ready): the signed-in person's jobs, and fetch for everything else
 */
export function useSession() {
  const [state, setState] = useState({ status: 'loading' })
  const [authError, setAuthError] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const stateRef = useRef(state)
  stateRef.current = state
  // Request helpers for the signed-in person. A 401 seen by an earlier session's helpers is ignored.
  const clients = useRef(null)

  /** Signed out. What we know about the site is kept unless `info` (a session reply) says otherwise. */
  const toSignedOut = useCallback((info = {}, notice = '') => {
    clients.current = null
    setState((prev) => ({
      status: 'signedOut',
      hosted: Boolean(info.hosted ?? prev.hosted),
      signupsOpen: Boolean(info.signupsOpen ?? prev.signupsOpen),
      setupRequired: Boolean(info.setupRequired),
      webSetup: Boolean(info.webSetup ?? prev.webSetup),
      notice,
    }))
  }, [])

  /** Show what a session reply says: signed in (as whom) or signed out. */
  const apply = useCallback(
    (s, notice = '') => {
      if (!s || typeof s !== 'object') throw new Error('The ReferBuddy server sent an empty reply.')
      if (!s.authenticated || !s.user) return toSignedOut(s, notice)
      const user = userFrom(s)
      if (clients.current?.userId !== user.id) {
        const mine = { userId: user.id }
        const ended = () => {
          if (clients.current === mine) toSignedOut({}, SESSION_ENDED)
        }
        mine.backend = createApiBackend({ onUnauthorized: ended, userId: user.id })
        mine.api = authedFetch(ended, user.id)
        clients.current = mine
      }
      const { backend, api } = clients.current
      setState({ status: 'ready', ...siteInfo(s), setupRequired: false, user, backend, api, notice: '' })
    },
    [toSignedOut],
  )

  // Read the session when the page opens, and again on each retry().
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    apiFetch('/api/session')
      .then((s) => {
        if (!cancelled) apply(s)
      })
      .catch((err) => {
        if (!cancelled) setState({ status: 'error', message: err.message })
      })
    return () => {
      cancelled = true
    }
  }, [apply, attempt])

  /**
   * After an error: back to 'loading' and read the session again. The page isn't reloaded, so the
   * app keeps what it holds in memory (such as the setup link's token).
   */
  const retry = useCallback(() => {
    setState({ status: 'loading' })
    setAttempt((n) => n + 1)
  }, [])

  /**
   * Read the session again. Picks up changes made elsewhere (every tab shares the cookie): signed out
   * in another tab, signed in there as someone else, your role changed, sign-ups opened or closed.
   */
  const refresh = useCallback(async () => {
    const s = await apiFetch('/api/session')
    if (!s || typeof s !== 'object') return
    const prev = stateRef.current
    const signedIn = Boolean(s.authenticated && s.user)
    if (prev.status === 'ready') {
      if (!signedIn) return toSignedOut(s, SESSION_ENDED)
      if (s.user.id !== prev.user.id) return apply(s) // someone else signed in on this browser
      const same = (cur) => cur.status === 'ready' && cur.user.id === s.user.id
      setState((cur) => (same(cur) ? { ...cur, ...siteInfo(s), setupRequired: false, user: userFrom(s) } : cur))
    } else if (!signedIn) {
      setState((cur) => (cur.status === 'signedOut' ? { ...cur, ...siteInfo(s) } : cur))
    }
  }, [apply, toSignedOut])

  /** While signed out: re-read what the site allows (e.g. whether sign-ups are open). Changes nothing else. */
  const syncSiteInfo = useCallback(() => {
    apiFetch('/api/session').then(
      (s) => {
        if (s && typeof s === 'object' && !s.authenticated) {
          setState((cur) => (cur.status === 'signedOut' ? { ...cur, ...siteInfo(s) } : cur))
        }
      },
      () => {}, // keep what we know
    )
  }, [])

  // Coming back to this tab: the cookie is shared by every tab, so check it is still the same person.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && stateRef.current.status === 'ready') refresh().catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

  /**
   * Sign in, sign up or set up: on success the reply is the new session. Resolves to { ok: true }, or
   * { ok: false, ...whatever onError(err) returns } after onError has shown why.
   */
  const authenticate = useCallback(
    async (path, body, onError) => {
      setAuthError('')
      setSigningIn(true)
      try {
        apply(await apiFetch(path, { method: 'POST', body }))
        return { ok: true }
      } catch (err) {
        return { ok: false, ...onError(err) }
      } finally {
        setSigningIn(false)
      }
    },
    [apply],
  )

  /** Resolves to true when signed in. */
  const signIn = useCallback(
    async (email, password) =>
      (await authenticate('/api/login', { email, password }, (err) => setAuthError(err.message))).ok,
    [authenticate],
  )

  /**
   * account: { name, email, username, password }. Resolves to { ok }; when one field was refused,
   * also { field, message, suggestions, taken } for the form to show there (not as authError).
   */
  const signUp = useCallback(
    (account) =>
      authenticate('/api/signup', account, (err) => {
        const refused = fieldError(err)
        if (refused) return refused
        setAuthError(err.message)
        if (err.status === 403) syncSiteInfo() // sign-ups may have just been closed
      }),
    [authenticate, syncSiteInfo],
  )

  /** The first admin account, from the private one-time setup link (#setup=...). Resolves like signUp. */
  const createLogin = useCallback(
    async (account, token) => {
      const result = await authenticate('/api/setup', { ...account, token }, (err) => {
        const refused = fieldError(err)
        if (refused) return refused
        setAuthError(err.status === 403 ? 'This setup link is not valid.' : err.message)
        return { status: err.status }
      })
      if (result.status === 409) {
        // Either someone set the site up meanwhile (then sign in), or e.g. the email is taken (the error says so).
        const s = await apiFetch('/api/session').catch(() => null)
        if (s && !s.authenticated && !s.setupRequired) {
          setAuthError('')
          toSignedOut(s, 'This site is already set up. Sign in with your account.')
        }
      }
      return result
    },
    [authenticate, toSignedOut],
  )

  /** Resolves once changed (other sessions are signed out, this one stays). Rejects with a readable message. */
  const changePassword = useCallback(async (currentPassword, newPassword) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    await api('/api/password', { method: 'POST', body: { currentPassword, newPassword } })
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, mustChangePassword: false } } : cur))
  }, [])

  /** Resolves to the saved name. Rejects with the server's error (400 when the name isn't allowed). */
  const changeName = useCallback(async (name) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/name', { method: 'POST', body: { name } })
    const saved = String(res?.name ?? name)
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, name: saved } } : cur))
    return saved
  }, [])

  /** Show or hide your online status (from the people you're connected to). Resolves to the saved choice. */
  const changePresence = useCallback(async (show) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/presence', { method: 'POST', body: { show } })
    const saved = res?.showPresence !== false
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, showPresence: saved } } : cur))
    return saved
  }, [])

  /** { bell?, email? }: turn the bell or the away-email on or off. Resolves to { notifyBell, notifyEmail } as saved. */
  const changeNotifications = useCallback(async (changes) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/notifications', { method: 'POST', body: changes })
    const saved = { notifyBell: res?.notifyBell !== false, notifyEmail: res?.notifyEmail !== false }
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, ...saved } } : cur))
    return saved
  }, [])

  /** Whether you may be suggested to other people. Resolves to the saved choice. */
  const changeSuggestMe = useCallback(async (show) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/suggest-me', { method: 'POST', body: { show } })
    const saved = res?.suggestMe !== false
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, suggestMe: saved } } : cur))
    return saved
  }, [])

  /** Email a confirmation link to your address. Resolves to { sent, verified, email }. */
  const confirmEmail = useCallback(async () => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/email/verify', { method: 'POST', body: {} })
    if (res?.verified) setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, emailVerified: true } } : cur))
    return { sent: res?.sent === true, verified: res?.verified === true, email: String(res?.email ?? '') }
  }, [])

  /**
   * Saves { company, jobTitle, college } (each may be ''). Resolves to what the server stored (cleaned up).
   * Rejects with the server's error; a 400 about one of them says which in err.data.field.
   */
  const changeDetails = useCallback(async (details) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const saved = detailsFrom(await api('/api/account/profile', { method: 'POST', body: details }))
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, ...saved } } : cur))
    return saved
  }, [])

  /** Saves a new photo ({ type, data: base64 }), or removes it (null). Resolves to the new avatarVersion. */
  const changePhoto = useCallback(async (photo) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/avatar', photo ? { method: 'PUT', body: photo } : { method: 'DELETE' })
    const avatarVersion = Math.max(0, Number(res?.avatarVersion) || 0)
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, avatarVersion } } : cur))
    return avatarVersion
  }, [])

  /**
   * Resolves to { username, changesLeft, nextChangeAt }. Rejects with the server's error: a 409
   * carries { field: 'username', suggestions } in err.data, a 429 (no changes left) { nextChangeAt }.
   */
  const changeUsername = useCallback(async (username) => {
    const api = clients.current?.api
    if (!api) throw new Error(SESSION_ENDED)
    const res = await api('/api/account/username', { method: 'POST', body: { username } })
    const saved = String(res?.username || username)
    setState((cur) => (cur.status === 'ready' ? { ...cur, user: { ...cur.user, username: saved } } : cur))
    return { username: saved, changesLeft: res?.changesLeft, nextChangeAt: res?.nextChangeAt ?? null }
  }, [])

  /** Resolves once signed out. Rejects, still signed in, when the server could not be told. */
  const signOut = useCallback(async () => {
    try {
      await apiFetch('/api/logout', { method: 'POST', body: {} })
    } catch (err) {
      if (err.status !== 401) throw err // 401: the session had already ended
    }
    toSignedOut({}, 'You have signed out.')
    syncSiteInfo()
  }, [syncSiteInfo, toSignedOut])

  /** Clear the sign-in screen's messages (when switching between signing in and signing up). */
  const clearAuthMessages = useCallback(() => {
    setAuthError('')
    setState((cur) => (cur.notice ? { ...cur, notice: '' } : cur))
  }, [])

  return {
    ...state,
    authError,
    signingIn,
    signIn,
    signUp,
    createLogin,
    changePassword,
    changeName,
    changeUsername,
    changePresence,
    changeNotifications,
    changeSuggestMe,
    confirmEmail,
    changeDetails,
    changePhoto,
    signOut,
    refresh,
    retry,
    clearAuthMessages,
  }
}
