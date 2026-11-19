import { useRef, useState } from 'react'
import { backupJson, dateStamp, downloadFile, jobsCsv, parseBackup } from '../lib/io.js'
import { Icon } from './Icon.jsx'
import { Modal } from './Modal.jsx'

export function DataPanel({ user, jobs, statuses, statusById, onImport, onClose }) {
  const [pending, setPending] = useState(null)
  const [message, setMessage] = useState(null)
  const fileRef = useRef(null)

  async function pickFile(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      setPending({ ...parseBackup(await file.text()), name: file.name })
      setMessage(null)
    } catch (err) {
      setMessage({ kind: 'error', text: err.message })
    }
  }

  async function runImport(how) {
    if (how === 'replace' && !window.confirm(`Replace all ${jobs.length} of your jobs with the ${pending.jobs.length} in this backup?`)) return
    const r = onImport(pending, how)
    setPending(null)
    if (!(await r.saved)) {
      setMessage({ kind: 'error', text: 'The import could not be saved. Nothing was changed.' })
      return
    }
    setMessage({
      kind: 'success',
      text: how === 'replace'
        ? `Done. You now have the ${r.added} jobs from the backup.`
        : `Done. ${r.added} new, ${r.updated} updated, ${r.skipped} already up to date.`,
    })
  }

  return (
    <Modal title="Backup & data" onClose={onClose}>
      <div className="storage-note">
        <Icon name="server" size={20} />
        {user.role !== 'admin' ? (
          <div>
            <strong>Stored on the Job Tracker server</strong>
            <p>
              Signed in as {user.email}. Only you, and friends whose requests you accept, can see your jobs. You can
              export a copy below at any time.
            </p>
          </div>
        ) : user.hosted ? (
          <div>
            <strong>Stored in your Turso database</strong>
            <p>
              Signed in as {user.email}. Your jobs live in the hosted SQLite database connected to your Vercel project.
              Turso keeps backups; you can also export a copy below.
            </p>
          </div>
        ) : (
          <div>
            <strong>Stored on this computer</strong>
            <p>
              Signed in as {user.email}. Everything is kept in the SQLite file <code>data/job-tracker.db</code> in the
              project folder. Copy that file (and <code>.env</code>, separately) to back it up, or export below.
            </p>
          </div>
        )}
      </div>

      <section className="data-section">
        <h3>Export</h3>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => downloadFile(`job-tracker-backup-${dateStamp()}.json`, backupJson(jobs, statuses), 'application/json')}
          >
            <Icon name="download" /> Backup (.json)
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => downloadFile(`job-tracker-${dateStamp()}.csv`, jobsCsv(jobs, statusById), 'text/csv;charset=utf-8')}
          >
            <Icon name="download" /> Spreadsheet (.csv)
          </button>
        </div>
      </section>

      <section className="data-section">
        <h3>Import a backup</h3>
        <p className="muted">Restore a .json backup, or bring in jobs saved on another device.</p>
        <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={pickFile} />
        {pending ? (
          <div className="import-confirm">
            <p>
              <strong>{pending.name}</strong>: {pending.jobs.length} jobs, {pending.statuses.length} statuses.
            </p>
            <div className="btn-row">
              <button type="button" className="btn btn-primary" onClick={() => runImport('merge')}>
                Merge into my jobs
              </button>
              <button type="button" className="btn btn-danger" onClick={() => runImport('replace')}>
                Replace everything
              </button>
              <button type="button" className="btn" onClick={() => setPending(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="btn-row">
            <button type="button" className="btn" onClick={() => fileRef.current.click()}>
              <Icon name="upload" /> Choose backup file…
            </button>
          </div>
        )}
        {message && (
          <p className={`alert alert-${message.kind}`} role="status">
            {message.text}
          </p>
        )}
      </section>
    </Modal>
  )
}
