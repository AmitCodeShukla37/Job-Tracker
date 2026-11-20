// Data lives on the ReferBuddy server (SQLite). Contract used by useJobStore:
//   subscribe(onData, onError) -> unsubscribe      onData({ revision, jobs, statuses })
//   write({ upsert?, remove?, statuses? }) -> Promise
import { applyChanges } from '../lib/changes.js'

export class ApiError extends Error {
  constructor(message, status, data = null) {
    super(message)
    this.status = status
    this.data = data
  }
}

/**
 * userId: the account this request is meant for. Every tab shares one sign-in cookie, so if another
 * tab has since signed in as someone else, the server refuses the request instead of applying it
 * to the wrong account.
 * signal: an AbortSignal; once aborted, the request rejects with the browser's AbortError.
 * raw: bytes (a Blob or ArrayBuffer) to send as they are instead of a JSON body.
 * binary: the reply is bytes; resolves to an ArrayBuffer.
 */
export async function apiFetch(path, { method = 'GET', body, raw, binary = false, userId, signal } = {}) {
  const headers = {}
  if (raw !== undefined) headers['Content-Type'] = 'application/octet-stream'
  else if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (userId !== undefined) headers['X-Job-Tracker-User'] = String(userId)
  let res
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if (signal?.aborted) throw err
    throw new ApiError("Can't reach the ReferBuddy server. Is it still running?", 0)
  }
  if (binary && res.ok) return res.arrayBuffer()
  const text = res.status === 204 ? '' : await res.text().catch(() => '')
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      // e.g. an HTML page from some other program listening on the same port
      throw new ApiError(
        res.ok
          ? `Got an unexpected reply from ${window.location.host}. Another program may be using this port: make sure ReferBuddy is running, or try http://127.0.0.1:${window.location.port || 80}.`
          : `Request failed (${res.status}).`,
        res.status,
      )
    }
  }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status}).`, res.status, data)
  return data
}

/**
 * apiFetch for one signed-in person's requests: a 401 (session ended) or a 409 "accountChanged"
 * (another tab signed in as someone else) both end this tab's session.
 */
export function authedFetch(onUnauthorized, userId) {
  return async (path, options = {}) => {
    try {
      return await apiFetch(path, { ...options, userId })
    } catch (err) {
      if (err.status === 401 || (err.status === 409 && err.data?.accountChanged)) onUnauthorized()
      throw err
    }
  }
}

export function createApiBackend({ onUnauthorized, userId }) {
  let confirmed = null // latest state from the server
  const pending = [] // changes sent but not yet confirmed, shown optimistically
  const listeners = new Set()

  const current = () => (confirmed ? pending.reduce((state, changes) => applyChanges(state, changes), confirmed) : null)
  const emit = () => {
    const state = current()
    if (state) for (const fn of listeners) fn(state)
  }
  /** Take a write's response unless a newer one already arrived (responses can come out of order). */
  const accept = (state) => {
    if (confirmed && state.revision < confirmed.revision) return false
    confirmed = state
    return true
  }
  const call = authedFetch(onUnauthorized, userId)
  // A full read is always the truth, even if its revision went down (e.g. the database was restored).
  const refresh = async () => {
    confirmed = await call('/api/data')
    emit()
  }

  return {
    subscribe(onData, onError) {
      listeners.add(onData)
      if (confirmed) onData(current())
      else refresh().catch(onError)
      // Pick up changes made in another tab or on another device when this tab comes back into view.
      const onVisible = () => {
        if (document.visibilityState === 'visible') refresh().catch(onError)
      }
      document.addEventListener('visibilitychange', onVisible)
      return () => {
        listeners.delete(onData)
        document.removeEventListener('visibilitychange', onVisible)
      }
    },
    async write(changes) {
      pending.push(changes)
      emit()
      try {
        // An older revision than we already have means something else changed the data: resync.
        if (!accept(await call('/api/write', { method: 'POST', body: changes }))) refresh().catch(() => {})
      } catch (err) {
        refresh().catch(() => {})
        throw err
      } finally {
        pending.splice(pending.indexOf(changes), 1)
        emit()
      }
    },
  }
}
