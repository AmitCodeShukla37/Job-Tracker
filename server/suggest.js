// "Suggested for you": a few people picked from the candidates db.js suggestionCandidates() finds. The more
// relevant someone is, the likelier they come up, but the pick is random, so every visit shows a new mix
// (more so as more people join).

const DAY = 24 * 60 * 60 * 1000
/** Someone who joined this recently counts as new. */
export const NEW_MEMBER_DAYS = 14

const isNew = (c, now) => now - Date.parse(c.createdAt) < NEW_MEMBER_DAYS * DAY

/** How strongly to suggest a candidate: at least 1, so anyone can come up. */
export function suggestionWeight(c, now) {
  let weight = 1
  if (c.followsYou) weight += 6
  weight += 2 * Math.min(c.mutual, 4) // people you follow follow them
  if (c.sameCompany) weight += 4
  if (c.sameCollege) weight += 3
  if (isNew(c, now)) weight += 1.5
  if (c.lastSeenAt && now - Date.parse(c.lastSeenAt) < 7 * DAY) weight += 1 // still uses ReferBuddy
  return weight
}

/**
 * Why someone is suggested, in a few words. Never who follows whom (follow lists are private), nor when
 * someone was last active (only people connected to them may see that).
 */
export function suggestionReason(c, now) {
  if (c.followsYou) return 'Follows you'
  if (c.sameCompany && c.company) return `Also at ${c.company}`
  if (c.sameCollege && c.college) return `Also from ${c.college}`
  if (isNew(c, now)) return 'New to ReferBuddy'
  return 'Suggested for you'
}

/**
 * `count` of the candidates, picked at random with chances in proportion to their weights (sampling
 * without replacement with Efraimidis–Spirakis keys), as { userId, username, name, details, reason }.
 * random: () => a number in [0, 1), replaceable in tests.
 */
export function pickSuggestions(candidates, { count, now = Date.now(), random = Math.random }) {
  return candidates
    .map((c) => ({ c, key: random() ** (1 / suggestionWeight(c, now)) }))
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map(({ c }) => ({
      userId: c.userId,
      username: c.username,
      name: c.name,
      avatarVersion: c.avatarVersion,
      company: c.company,
      jobTitle: c.jobTitle,
      college: c.college,
      reason: suggestionReason(c, now),
    }))
}
