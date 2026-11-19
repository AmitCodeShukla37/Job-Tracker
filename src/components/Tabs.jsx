import { useId, useRef } from 'react'
import { cls } from '../lib/format.js'

/**
 * Accessible tabs: a tablist (Left/Right/Home/End move between tabs) and one panel for the open tab.
 *  tabs: [{ id, label, attention? }] (attention adds a dot, e.g. requests waiting)
 *  current / onChange(id): the open tab
 *  label: what the tabs are, for screen readers
 */
export function Tabs({ tabs, current, onChange, label, className, children }) {
  const base = useId()
  const refs = useRef({})
  const tabId = (id) => `${base}-tab-${id}`
  const panelId = `${base}-panel`

  function onKeyDown(e) {
    const i = tabs.findIndex((t) => t.id === current)
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key]
    let next = null
    if (step) next = tabs[(i + step + tabs.length) % tabs.length]
    else if (e.key === 'Home') next = tabs[0]
    else if (e.key === 'End') next = tabs[tabs.length - 1]
    if (!next) return
    e.preventDefault()
    onChange(next.id)
    refs.current[next.id]?.focus()
  }

  return (
    <div className="tabs-wrap">
      <div
        className={cls('tabs', className)}
        role="tablist"
        aria-label={label}
        style={{ '--tab-count': tabs.length }}
        onKeyDown={onKeyDown}
      >
        {tabs.map((t) => {
          const selected = t.id === current
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[t.id] = el
              }}
              type="button"
              role="tab"
              id={tabId(t.id)}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              className={cls('tab', selected && 'is-active')}
              onClick={() => onChange(t.id)}
            >
              {t.label}
              {t.attention && <span className="attention-dot" aria-hidden="true" />}
            </button>
          )
        })}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={tabId(current)} className="tab-panel" tabIndex={0}>
        {children}
      </div>
    </div>
  )
}
