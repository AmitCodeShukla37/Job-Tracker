import { useEffect, useState } from 'react'
import { colorVar, newId, nextColor } from '../lib/constants.js'
import { STATUS_LABEL_MAX } from '../lib/jobs.js'
import { Icon } from './Icon.jsx'
import { Modal } from './Modal.jsx'
import { ColorPicker } from './Status.jsx'

function StatusRow({ status, index, total, count, pickerOpen, onTogglePicker, onRename, onRecolor, onMove, onDelete, children }) {
  const [draft, setDraft] = useState(status.label)
  useEffect(() => setDraft(status.label), [status.label])
  const commit = () => {
    if (!onRename(status, draft)) setDraft(status.label)
  }

  return (
    <li className="status-row">
      <button
        type="button"
        className="swatch-btn"
        style={{ '--chip': colorVar(status.color) }}
        onClick={onTogglePicker}
        aria-expanded={pickerOpen}
        aria-label={`Change colour of ${status.label}`}
        title="Change colour"
      >
        <span className="swatch" />
      </button>
      <input
        className="input input-sm"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        maxLength={STATUS_LABEL_MAX}
        aria-label={`Name of status ${status.label}`}
      />
      <span className="count muted">
        {count} job{count === 1 ? '' : 's'}
      </span>
      <span className="row-actions">
        <button type="button" className="icon-btn" onClick={() => onMove(index, -1)} disabled={index === 0} aria-label={`Move ${status.label} up`} title="Move up">
          <Icon name="up" />
        </button>
        <button type="button" className="icon-btn" onClick={() => onMove(index, 1)} disabled={index === total - 1} aria-label={`Move ${status.label} down`} title="Move down">
          <Icon name="down" />
        </button>
        <button type="button" className="icon-btn danger" onClick={() => onDelete(status)} aria-label={`Delete ${status.label}`} title="Delete">
          <Icon name="trash" />
        </button>
      </span>
      {pickerOpen && <ColorPicker value={status.color} onChange={(c) => onRecolor(status, c)} label={`Colour of ${status.label}`} />}
      {children}
    </li>
  )
}

export function StatusManager({ statuses, counts, onSave, onDelete, onClose }) {
  const [error, setError] = useState('')
  const [pickerFor, setPickerFor] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [moveTo, setMoveTo] = useState('')
  const [newLabel, setNewLabel] = useState('')
  const [newColor, setNewColor] = useState(() => nextColor(statuses))

  const labelTaken = (label, exceptId) =>
    statuses.some((s) => s.id !== exceptId && s.label.toLowerCase() === label.toLowerCase())

  function rename(status, label) {
    const name = label.trim()
    if (!name || name === status.label) return false
    if (labelTaken(name, status.id)) {
      setError(`There's already a status called "${name}".`)
      return false
    }
    setError('')
    onSave(statuses.map((s) => (s.id === status.id ? { ...s, label: name } : s)))
    return true
  }

  function recolor(status, color) {
    onSave(statuses.map((s) => (s.id === status.id ? { ...s, color } : s)))
    setPickerFor(null)
  }

  function move(index, dir) {
    const j = index + dir
    if (j < 0 || j >= statuses.length) return
    const next = [...statuses]
    ;[next[index], next[j]] = [next[j], next[index]]
    onSave(next)
  }

  function requestDelete(status) {
    setError('')
    if (statuses.length <= 1) {
      setError('Keep at least one status.')
      return
    }
    if (!counts.get(status.id)) {
      if (window.confirm(`Delete the status "${status.label}"?`)) onDelete(status.id, null)
      return
    }
    setDeleting(status.id)
    setMoveTo(statuses.find((s) => s.id !== status.id).id)
  }

  function add(e) {
    e.preventDefault()
    const name = newLabel.trim()
    if (!name) return
    if (labelTaken(name)) {
      setError(`There's already a status called "${name}".`)
      return
    }
    const next = [...statuses, { id: newId(), label: name, color: newColor }]
    onSave(next)
    setNewLabel('')
    setNewColor(nextColor(next))
    setError('')
  }

  return (
    <Modal title="Statuses" onClose={onClose}>
      <p className="muted intro">
        Rename, recolour or reorder your statuses. Order sets how they appear in the pipeline and dropdowns.
      </p>
      <ul className="status-list">
        {statuses.map((s, i) => {
          const count = counts.get(s.id) || 0
          return (
            <StatusRow
              key={s.id}
              status={s}
              index={i}
              total={statuses.length}
              count={count}
              pickerOpen={pickerFor === s.id}
              onTogglePicker={() => setPickerFor(pickerFor === s.id ? null : s.id)}
              onRename={rename}
              onRecolor={recolor}
              onMove={move}
              onDelete={requestDelete}
            >
              {deleting === s.id && (
                <div className="delete-panel">
                  <span>
                    {count} job{count === 1 ? ' has' : 's have'} this status. Move {count === 1 ? 'it' : 'them'} to
                  </span>
                  <select className="input input-sm" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} aria-label="Move jobs to status">
                    {statuses
                      .filter((o) => o.id !== s.id)
                      .map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.label}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => {
                      onDelete(s.id, moveTo)
                      setDeleting(null)
                    }}
                  >
                    Move &amp; delete
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setDeleting(null)}>
                    Cancel
                  </button>
                </div>
              )}
            </StatusRow>
          )
        })}
      </ul>

      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      <form className="add-status" onSubmit={add}>
        <h3>Add a status</h3>
        <div className="add-row">
          <span className="swatch-btn static" style={{ '--chip': colorVar(newColor) }} aria-hidden="true">
            <span className="swatch" />
          </span>
          <input
            className="input"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="e.g. Interview scheduled, Offer, Ghosted"
            maxLength={STATUS_LABEL_MAX}
            aria-label="New status name"
          />
          <button type="submit" className="btn btn-primary" disabled={!newLabel.trim()}>
            <Icon name="plus" /> Add
          </button>
        </div>
        <ColorPicker value={newColor} onChange={setNewColor} label="Colour for the new status" />
      </form>
    </Modal>
  )
}
