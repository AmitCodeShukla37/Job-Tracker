import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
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

/**
 * Where someone's photo is, or null when they have none (avatarVersion 0). The version is part of the
 * address, so a new photo is a new address and the browser may keep each one cached for good.
 * The signed-in person (and the admin's list) has `id`; everyone else the API returns has `userId`.
 */
export function avatarUrl(person) {
  const id = person?.userId ?? person?.id
  const version = Number(person?.avatarVersion)
  if (id == null || !Number.isSafeInteger(version) || version < 1) return null
  return `/api/avatars/${encodeURIComponent(id)}?v=${version}`
}

/**
 * Their photo, round; or a circle with the first letter of their name (or username) when they have
 * none, or it can't be loaded (e.g. they have blocked you since this page loaded).
 */
export function Avatar({ person, large = false, className }) {
  const url = avatarUrl(person)
  const [failed, setFailed] = useState(null) // the address that didn't load; a newer photo is tried again
  const classes = cls('avatar', large && 'avatar-lg', className)
  if (url && url !== failed) {
    return <img className={classes} src={url} alt="" decoding="async" onError={() => setFailed(url)} />
  }
  const first = [...String(person.name || person.username || person.email || '?').trim()][0] || '?'
  return (
    <span className={classes} aria-hidden="true">
      {first.toUpperCase()}
    </span>
  )
}

/** "Software Engineer at Acme · IIT Delhi": only the parts they've filled in; '' when none. */
export function headline(person) {
  const part = (value) => String(value ?? '').trim()
  const [role, company, college] = [part(person?.jobTitle), part(person?.company), part(person?.college)]
  const work = role && company ? `${role} at ${company}` : role || company
  return [work, college].filter(Boolean).join(' · ')
}

/** The headline on one muted line, cut short with "…" when it doesn't fit (the whole of it shows on hover). */
export function Headline({ person, className }) {
  const text = headline(person)
  if (!text) return null
  return (
    <span className={cls('headline', className)} title={text}>
      {text}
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

const MENU_GAP = 6 // px between a menu and its button (as in .popover-menu in index.css)
const MENU_EDGE = 8 // px a menu keeps from the edge of whatever cuts it off

/**
 * The part of the window that a pop-up inside el can be seen in: the window, cut down by every box
 * around el that clips what overflows it. A scrolling box (like the chat log) clips both sides as
 * well as the top and bottom, and what sticks out on the left can't even be scrolled to.
 */
function visibleArea(el) {
  const view = document.documentElement
  const area = { left: 0, top: 0, right: view.clientWidth, bottom: view.clientHeight }
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(p)
    if (overflowX === 'visible' && overflowY === 'visible') continue
    const box = p.getBoundingClientRect()
    const left = box.left + p.clientLeft // inside its border, and not under its scrollbar
    const top = box.top + p.clientTop
    if (overflowX !== 'visible') {
      area.left = Math.max(area.left, left)
      area.right = Math.min(area.right, left + p.clientWidth)
    }
    if (overflowY !== 'visible') {
      area.top = Math.max(area.top, top)
      area.bottom = Math.min(area.bottom, top + p.clientHeight)
    }
  }
  return area
}

/**
 * Where an open (so measurable) menu fits around its button (root): below it, else above it; lined up
 * with the button's right edge, else with its left edge ("start"). Where neither side has room (a short
 * chat log, a narrow phone), it slides into view instead, over the button if need be. { up, start, style }
 */
function placeMenu(root, menu) {
  const area = visibleArea(root)
  const button = root.getBoundingClientRect()
  const { offsetWidth: width, offsetHeight: height } = menu
  const fits = (room) => room - MENU_GAP - MENU_EDGE >= height
  const place = { up: false, start: false, style: {} }
  if (!fits(area.bottom - button.bottom)) {
    if (fits(button.top - area.top)) place.up = true
    else {
      const top = Math.max(area.top + MENU_EDGE, Math.min(button.bottom + MENU_GAP, area.bottom - MENU_EDGE - height))
      place.style = { top: top - button.top, bottom: 'auto' }
    }
  }
  if (button.right - width < area.left + MENU_EDGE) {
    if (button.left + width <= area.right - MENU_EDGE) place.start = true
    else {
      const w = Math.max(0, Math.min(width, area.right - area.left - 2 * MENU_EDGE))
      const left = Math.max(area.left + MENU_EDGE, Math.min(button.right - w, area.right - MENU_EDGE - w))
      Object.assign(place.style, { left: left - button.left, right: 'auto', width: w, minWidth: 0 })
    }
  }
  return place
}

/**
 * A "⋯" button with a small menu. items: [{ label, icon?, danger?, onSelect }]
 * small: a compact button (e.g. beside a chat message). The menu opens on whichever side of the button
 * it fits (e.g. upwards for the last messages of a conversation), so none of it is cut off.
 */
export function MoreMenu({ label, items, small = false, className }) {
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState(null) // where the open menu fits: { up, start, style }
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const menuRef = useRef(null)
  const menuId = useId()
  const onBlur = useDismiss(open, setOpen, rootRef, buttonRef)

  // Measure the menu as it opens and move it into view before the browser paints it.
  useLayoutEffect(() => {
    setPlace(open && rootRef.current && menuRef.current ? placeMenu(rootRef.current, menuRef.current) : null)
  }, [open])

  return (
    <div ref={rootRef} className={cls('more-menu', className, open && 'is-open')} onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className={cls('btn btn-icon', small && 'btn-icon-sm')}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
      >
        <Icon name="more" size={small ? 15 : 18} strokeWidth={3.5} />
      </button>
      {open && (
        <div ref={menuRef} id={menuId} className={cls('popover-menu', place?.up && 'up', place?.start && 'start')} style={place?.style}>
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
 * The top of a profile (yours, or someone else's): avatar (or `avatar`, e.g. one with an online dot),
 * name, headline, @username, badges, actions on the right, and anything else (children) under the name.
 */
export function ProfileHeader({ person, avatar, headingRef, badges, actions, children }) {
  const headingId = useId()
  return (
    <section className="card profile" aria-labelledby={headingId}>
      {avatar ?? <Avatar person={person} large />}
      <div className="profile-main">
        <h1 id={headingId} ref={headingRef} tabIndex={-1} className="profile-name">
          {displayName(person)}
        </h1>
        <Headline person={person} className="profile-headline" />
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
