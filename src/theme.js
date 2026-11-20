// Light, Dark or Automatic (the default: follows the device's light or dark setting).
//
// The choice is kept per browser, in localStorage, and shown as <html data-theme="light|dark"> (no
// attribute for Automatic); the colour tokens in index.css follow that attribute. public/theme-init.js
// applies the stored choice before the page is first drawn, so a dark page never flashes white. This
// module changes it, and follows changes made in this browser's other tabs.
import { useSyncExternalStore } from 'react'

const THEME_KEY = 'referbuddy:theme' // public/theme-init.js reads the same key
const DARK_QUERY = '(prefers-color-scheme: dark)'

/** 'light', 'dark' or 'auto'; anything else (nothing stored, an unknown value) means Automatic. */
const asTheme = (value) => (value === 'light' || value === 'dark' ? value : 'auto')

function stored() {
  try {
    return asTheme(window.localStorage.getItem(THEME_KEY))
  } catch {
    return 'auto' // storage blocked: follow the device
  }
}

let current = stored()
const listeners = new Set()

/** Shows `theme` on the page. The meta tag colours the page before the stylesheet has loaded. */
function apply(theme) {
  const root = document.documentElement
  // Every colour changes at once: without this, buttons would fade to their new colours after the rest.
  root.classList.add('theme-switching')
  if (theme === 'auto') delete root.dataset.theme
  else root.dataset.theme = theme
  const meta = document.querySelector('meta[name="color-scheme"]')
  if (meta) meta.content = theme === 'auto' ? 'light dark' : theme
  void getComputedStyle(root).color // works out the new colours now, while transitions are off
  root.classList.remove('theme-switching')
}

function update(theme) {
  current = theme
  apply(theme)
  for (const listener of listeners) listener()
}

/** Applies the stored choice and follows changes made in other tabs. Called once, before the first render. */
export function startTheme() {
  update(stored())
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY || e.key === null) update(stored()) // null: the whole storage was cleared
  })
}

/** Light, Dark or Automatic: shown at once, remembered in this browser, and picked up by its other open tabs. */
export function setTheme(theme) {
  const next = asTheme(theme)
  try {
    if (next === 'auto') window.localStorage.removeItem(THEME_KEY)
    else window.localStorage.setItem(THEME_KEY, next)
  } catch {
    // Storage blocked: it still applies in this tab, until the page is reloaded.
  }
  update(next)
}

function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const getTheme = () => current

/** The choice: 'light', 'dark' or 'auto'. */
export function useTheme() {
  return useSyncExternalStore(subscribe, getTheme, getTheme)
}

function subscribeDevice(listener) {
  const query = window.matchMedia?.(DARK_QUERY)
  query?.addEventListener('change', listener)
  return () => query?.removeEventListener('change', listener)
}
const deviceTheme = () => (window.matchMedia?.(DARK_QUERY).matches ? 'dark' : 'light')

/** What the device is set to, 'light' or 'dark': what Automatic follows. */
export function useDeviceTheme() {
  return useSyncExternalStore(subscribeDevice, deviceTheme, () => 'light')
}
