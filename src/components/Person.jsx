import { useEffect, useId, useRef, useState } from 'react'
import { cls } from '../lib/format.js'
import { Icon } from './Icon.jsx'
import { at } from './Username.jsx'

/** "2026-11-19T10:00:00.000Z" -> "Nov 19, 2026" (in the viewer's language and timezone). */
export function formatDay(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** The name to show for someone: their name, else @username. */
export const displayName = (person) => person.name || (person.username ? at(person.username) : '')

/** "1 follower", "3 followers". */
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** A circle with the first letter of their name (or username). */
export function Avatar({ person, large = false }) {
  const first = [...String(person.name || person.username || person.email || '?').trim()][0] || '?'
  return (
    <span className={cls('avatar', large && 'avatar-lg')} aria-hidden="true">
      {first.toUpperCase()}
    </span>
  )
}

/**
 * Closes a pop-up menu on a click outside it, on Escape (focus back on its button) and when focus
 * moves out of it. Returns the onBlur handler for the menu's root element.
 */
export function useDismiss(open, setOpen, rootRef, buttonRef) {
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (e) => {
      if (!rootRef.current?.contains(e.target)) setOpen(false)
    }
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, setOpen, rootRef, buttonRef])
  // Tabbing away closes it. (A click elsewhere is handled above; relatedTarget is null for those.)
  return (e) => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false)
  }
}

/** A "⋯" button with a small menu. items: [{ label, icon?, danger?, onSelect }] */
export function MoreMenu({ label, items }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const menuId = useId()
  const onBlur = useDismiss(open, setOpen, rootRef, buttonRef)

  return (
    <div ref={rootRef} className="more-menu" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-icon"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
      >
        <Icon name="more" size={18} strokeWidth={3.5} />
      </button>
      {open && (
        <div id={menuId} className="popover-menu">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              className={cls('menu-item', item.danger && 'danger')}
              onClick={() => {
                setOpen(false)
                buttonRef.current?.focus()
                item.onSelect()
              }}
            >
              {item.icon && <Icon name={item.icon} />} {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * The top of a profile (yours, or someone else's): avatar, name, @username, badges, actions on the
 * right, and anything else (children) under the name.
 */
export function ProfileHeader({ person, headingRef, badges, actions, children }) {
  const headingId = useId()
  return (
    <section className="card profile" aria-labelledby={headingId}>
      <Avatar person={person} large />
      <div className="profile-main">
        <h1 id={headingId} ref={headingRef} tabIndex={-1} className="profile-name">
          {displayName(person)}
        </h1>
        {((person.name && person.username) || badges) && (
          <div className="profile-sub">
            {person.name && person.username && <span className="profile-username">{at(person.username)}</span>}
            {badges}
          </div>
        )}
        {children}
      </div>
      {actions && <div className="profile-actions">{actions}</div>}
    </section>
  )
}
