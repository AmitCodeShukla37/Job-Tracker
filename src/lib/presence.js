// Online status. Someone is online while they have ReferBuddy open in a visible tab: the app checks in
// with the server every few seconds there, and stops when the tab is hidden or closed. Their status is
// shown only to people connected to them (either follows the other, request accepted), never across a
// block, and only while both share their own ("Show when I'm online" in Account). Shared by the server
// and the browser.

/** Online means active within this long (the app checks in at least every 30 seconds while visible). */
export const ONLINE_WINDOW_MS = 2 * 60 * 1000

/** Activity is written to the database at most this often per person. */
export const SEEN_EVERY_MS = 60 * 1000

/** { online, lastSeenAt } from someone's last-seen time, judged at `now`. */
export function presenceAt(lastSeenAt, now = Date.now()) {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN
  return { online: Number.isFinite(seen) && now - seen < ONLINE_WINDOW_MS, lastSeenAt: lastSeenAt || null }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "Online", "Last seen 5 minutes ago", "Last seen yesterday", "Last seen 12 Nov"...; '' when hidden from you. */
export function presenceLabel(presence, now = Date.now()) {
  if (!presence) return ''
  if (presence.online) return 'Online'
  const seen = presence.lastSeenAt ? new Date(presence.lastSeenAt) : null
  if (!seen || Number.isNaN(seen.getTime())) return 'Offline'
  const minutes = Math.max(1, Math.round((now - seen.getTime()) / 60000))
  if (minutes < 60) return `Last seen ${plural(minutes, 'minute')} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `Last seen ${plural(hours, 'hour')} ago`
  const days = Math.round(hours / 24)
  if (days === 1) return 'Last seen yesterday'
  if (days < 7) return `Last seen ${days} days ago`
  return `Last seen ${seen.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(seen.getFullYear() !== new Date(now).getFullYear() && { year: 'numeric' }) })}`
}
