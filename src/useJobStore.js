import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createJob, editJob, withStatus } from './lib/jobs.js'

function describeError(err) {
  if (err?.status === 401) return '' // the sign-in screen explains it
  if (err?.status === 0) return "Can't reach the Job Tracker server. Is it still running? Unsaved changes were not kept."
  return `Couldn't save: ${err?.message || err}`
}

/** Jobs + statuses from the active backend, and every action that changes them. */
export function useJobStore(backend) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const dataRef = useRef(data)
  dataRef.current = data

  useEffect(() => {
    setData(null)
    return backend.subscribe(setData, (err) => setError(describeError(err)))
  }, [backend])

  /** Send changes; the screen updates immediately. Resolves to true once the server has saved them. */
  const write = useCallback(
    (changes) =>
      backend.write(changes).then(
        () => true,
        (err) => {
          setError(describeError(err))
          return false
        },
      ),
    [backend],
  )

  const actions = useMemo(() => {
    const current = () => dataRef.current
    const statusMap = () => new Map(current().statuses.map((s) => [s.id, s]))
    const findJob = (id) => current().jobs.find((j) => j.id === id)

    return {
      /** Resolves to true once the server has saved the job. */
      addJob(fields) {
        return write({ upsert: [createJob(fields, statusMap())] })
      },
      /** Apply only the given fields to the latest copy of the job; resolves to true once saved. */
      updateJob(id, fields) {
        const job = findJob(id)
        return job ? write({ upsert: [editJob(job, fields, statusMap())] }) : Promise.resolve(false)
      },
      setStatus(id, statusId) {
        const job = findJob(id)
        if (job && job.status !== statusId) write({ upsert: [withStatus(job, statusId, statusMap())] })
      },
      deleteJob(id) {
        write({ remove: [id] })
      },
      saveStatuses(statuses) {
        write({ statuses })
      },
      /** Remove a status; jobs that had it move to `replacementId`. */
      deleteStatus(id, replacementId) {
        const { jobs, statuses } = current()
        const map = statusMap()
        const now = new Date().toISOString()
        const moved = replacementId
          ? jobs.filter((j) => j.status === id).map((j) => withStatus(j, replacementId, map, now))
          : []
        write({ upsert: moved, statuses: statuses.filter((s) => s.id !== id) })
      },
      /**
       * mode 'merge': add new jobs, update ones that are newer in the file. 'replace': file wins.
       * Returns counts plus `saved`, a promise of whether the server stored the import.
       */
      importData(incoming, mode) {
        const { jobs, statuses } = current()
        if (mode === 'replace') {
          const keep = new Set(incoming.jobs.map((j) => j.id))
          const saved = write({
            upsert: incoming.jobs,
            remove: jobs.filter((j) => !keep.has(j.id)).map((j) => j.id),
            statuses: incoming.statuses.length ? incoming.statuses : statuses,
          })
          return { added: incoming.jobs.length, updated: 0, skipped: 0, saved }
        }

        const merged = [...statuses]
        const remap = new Map() // incoming status id -> existing id with the same label
        for (const s of incoming.statuses) {
          if (merged.some((m) => m.id === s.id)) continue
          const sameLabel = merged.find((m) => m.label.toLowerCase() === s.label.toLowerCase())
          if (sameLabel) remap.set(s.id, sameLabel.id)
          else merged.push(s)
        }
        const fix = (id) => remap.get(id) || id

        const existing = new Map(jobs.map((j) => [j.id, j]))
        const upsert = []
        let added = 0
        let updated = 0
        for (const raw of incoming.jobs) {
          const job = { ...raw, status: fix(raw.status), history: raw.history.map((h) => ({ ...h, status: fix(h.status) })) }
          const mine = existing.get(job.id)
          if (!mine) {
            upsert.push(job)
            added++
          } else if (job.updatedAt > (mine.updatedAt || '')) {
            upsert.push(job)
            updated++
          }
        }
        const saved = upsert.length || merged.length !== statuses.length
          ? write({ upsert, statuses: merged.length !== statuses.length ? merged : undefined })
          : Promise.resolve(true)
        return { added, updated, skipped: incoming.jobs.length - added - updated, saved }
      },
    }
  }, [write])

  return {
    loading: data === null,
    jobs: data?.jobs || [],
    statuses: data?.statuses || [],
    error,
    clearError: () => setError(''),
    actions,
  }
}
