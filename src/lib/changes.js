/** Apply a { upsert, remove, statuses } change set to { jobs, statuses, ... } without mutating it. */
export function applyChanges(state, { upsert = [], remove = [], statuses } = {}) {
  const byId = new Map(state.jobs.map((job) => [job.id, job]))
  for (const id of remove) byId.delete(id)
  for (const job of upsert) byId.set(job.id, job)
  return { ...state, jobs: [...byId.values()], statuses: statuses || state.statuses }
}
