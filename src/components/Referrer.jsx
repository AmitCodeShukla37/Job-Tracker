import { referrerLabel } from '../lib/referrer.js'
import { safeHref } from '../lib/format.js'
import { Icon } from './Icon.jsx'

/** "Referred by" name, linking to the person's LinkedIn profile when there is one. */
export function ReferrerLink({ referrer }) {
  const label = referrerLabel(referrer)
  if (!label) return null
  const href = safeHref(referrer.url)
  if (!href) {
    return (
      <span className="referrer">
        <Icon name="user" size={14} />
        <span className="referrer-name">{label}</span>
      </span>
    )
  }
  const where = referrer.isProfile ? 'LinkedIn profile' : referrer.isLinkedIn ? 'LinkedIn page' : 'link'
  const generic = label === where
  return (
    <a
      className="referrer referrer-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={generic ? `Open ${where}` : `${label}: open ${where}`}
    >
      <Icon name="user" size={14} />
      <span className="referrer-name">{label}</span>
      <Icon name="external" size={12} />
      <span className="sr-only">{generic ? '(opens in a new tab)' : `(${where}, opens in a new tab)`}</span>
    </a>
  )
}
