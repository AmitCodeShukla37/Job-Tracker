import { useEffect, useId, useRef, useState } from 'react'
import { Icon } from './Icon.jsx'
import { useDismiss } from './Person.jsx'

// A hand-picked set (no library: it all comes from the system's emoji font).
const GROUPS = [
  ['Smileys', '😀 😃 😄 😁 😆 😅 😂 🤣 😊 🙂 😉 😍 🥰 😘 😎 🤩 🥳 🤔 🤨 😐 🙄 😏 😬 😮 😲 😢 😭 😤 😠 🤯 😳 🥺 😴 🤗 🤭 🤫 😇 🫡'],
  ['Gestures', '👍 👎 👏 🙌 🙏 🤝 👋 ✌️ 🤞 👌 🤙 💪 👀 🫶 ☝️ 👉'],
  ['Hearts and sparkle', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💖 💯 ✨ 🔥 ⭐ 🌟 🎉'],
  ['Job hunt', '💼 📄 📝 📎 📌 📅 🗓️ ⏰ ⏳ ✅ ☑️ ❌ ⚠️ 📞 📧 💬 💻 📈 📉 💰 🏢 🎯 🚀 🎊 🏆 🥇 🍀 🧠 💡 📚'],
  ['Food and travel', '☕ 🍕 🍔 🍰 🍻 🎂 🎁 🎈 🏖️ ✈️ 🌍 🎵'],
].map(([name, list]) => ({ name, emojis: list.split(' ') }))

// The emoji you picked most recently, in this browser only.
const RECENT_KEY = 'job-tracker:recent-emoji'
const RECENT_MAX = 16

function readRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(list) ? list.filter((e) => typeof e === 'string' && e.length <= 16).slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

function remember(emoji) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([emoji, ...readRecent().filter((e) => e !== emoji)].slice(0, RECENT_MAX)))
  } catch {
    // storage blocked: no recent row, nothing else changes
  }
}

/** The emoji button in the row below the one with focus (dir 1) or above it (dir -1), nearest to it. */
function nearestInNextRow(buttons, from, dir) {
  const r = from.getBoundingClientRect()
  const center = r.left + r.width / 2
  const rest = buttons.filter((b) => {
    const br = b.getBoundingClientRect()
    return dir > 0 ? br.top >= r.bottom - 1 : br.bottom <= r.top + 1
  })
  if (!rest.length) return null
  const tops = rest.map((b) => b.getBoundingClientRect().top)
  const rowTop = dir > 0 ? Math.min(...tops) : Math.max(...tops)
  let best = null
  for (const b of rest) {
    const br = b.getBoundingClientRect()
    if (Math.abs(br.top - rowTop) > 2) continue
    const distance = Math.abs(br.left + br.width / 2 - center)
    if (!best || distance < best.distance) best = { b, distance }
  }
  return best?.b ?? null
}

/**
 * The emoji button next to the message box. onPick(emoji) inserts one; the picker stays open so you
 * can add several. Arrow keys move around the grid (one tab stop); Escape closes it and goes back to
 * the message box (inputRef).
 */
export function EmojiPicker({ onPick, inputRef, disabled = false }) {
  const [open, setOpen] = useState(false)
  const [recent, setRecent] = useState(readRecent)
  const rootRef = useRef(null)
  const gridRef = useRef(null)
  const id = useId()
  const onBlur = useDismiss(open, setOpen, rootRef, inputRef)
  const groups = recent.length ? [{ name: 'Recently used', emojis: recent }, ...GROUPS] : GROUPS

  useEffect(() => {
    if (open) gridRef.current?.querySelector('button[data-emoji]')?.focus()
  }, [open])

  function toggle() {
    if (!open) setRecent(readRecent()) // refreshed only when opening, so nothing moves under the pointer
    setOpen((v) => !v)
  }

  function pick(emoji) {
    remember(emoji)
    onPick(emoji)
  }

  function onKeyDown(event) {
    const buttons = [...gridRef.current.querySelectorAll('button[data-emoji]')]
    const at = buttons.indexOf(document.activeElement)
    if (at < 0) return
    let next = null
    if (event.key === 'ArrowRight') next = buttons[at + 1]
    else if (event.key === 'ArrowLeft') next = buttons[at - 1]
    else if (event.key === 'ArrowDown') next = nearestInNextRow(buttons, buttons[at], 1)
    else if (event.key === 'ArrowUp') next = nearestInNextRow(buttons, buttons[at], -1)
    else if (event.key === 'Home') next = buttons[0]
    else if (event.key === 'End') next = buttons[buttons.length - 1]
    else return
    event.preventDefault()
    next?.focus()
  }

  let first = true
  return (
    <div ref={rootRef} className="emoji" onBlur={onBlur}>
      <button
        type="button"
        className="btn btn-icon chat-tool"
        onClick={toggle}
        disabled={disabled}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label="Add an emoji"
        title="Emoji"
      >
        <Icon name="smile" />
      </button>
      {open && (
        <div id={id} className="emoji-picker" role="group" aria-label="Emoji">
          <div ref={gridRef} className="emoji-scroll" onKeyDown={onKeyDown}>
            {groups.map((group) => (
              <section key={group.name} className="emoji-group">
                <h4 className="emoji-group-name">{group.name}</h4>
                <div className="emoji-grid">
                  {group.emojis.map((emoji) => {
                    const tabbable = first
                    first = false
                    return (
                      <button
                        key={emoji}
                        type="button"
                        data-emoji
                        className="emoji-btn"
                        tabIndex={tabbable ? 0 : -1}
                        onClick={() => pick(emoji)}
                        aria-label={emoji}
                      >
                        {emoji}
                      </button>
                    )
                  })}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
