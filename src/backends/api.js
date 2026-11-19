// Data lives on the Job Tracker server (SQLite). Contract used by useJobStore:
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

export async function apiFetch(path, { method = 'GET', body } = {}) {
  let res
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError("Can't reach the Job Tracker server. Is it still running?", 0)
  }
  const text = res.status === 204 ? '' : await res.text().catch(() => '')
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      // e.g. an HTML page from some other program listening on the same port
      throw new ApiError(
        res.ok
          ? `Got an unexpected reply from ${window.location.host}. Another program may be using this port: make sure Job Tracker is running, or try http://127.0.0.1:${window.location.port || 80}.`
          : `Request failed (${res.status}).`,
        res.status,
      )
    }
  }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status}).`, res.status, data)
  return data
}

export function createApiBackend({ onUnauthorized }) {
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
  const call = async (path, options) => {
    try {
      return await apiFetch(path, options)
    } catch (err) {
      if (err.status === 401) onUnauthorized()
      throw err
    }
  }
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
