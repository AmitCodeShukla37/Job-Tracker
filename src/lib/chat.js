// Messages between two people while one of them follows the other. Shared by the server and the browser.

export const MESSAGE_MAX = 2000

// Control characters (except line breaks and tabs) and text-direction overrides, which can disguise text.
const UNWANTED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

/** A message as it is stored: line breaks normalised, unwanted characters dropped, trimmed. */
export const cleanMessage = (raw) => String(raw ?? '').replace(/\r\n?/g, '\n').replace(UNWANTED, '').trim()

/** Why a (cleaned) message can't be sent, or null when it is fine. */
export function messageProblem(body) {
  if (!body) return 'Write a message first.'
  if ([...body].length > MESSAGE_MAX) return `Messages can be at most ${MESSAGE_MAX.toLocaleString('en')} characters.`
  return null
}
