// Messages between two people while one of them follows the other. Shared by the server and the browser.

export const MESSAGE_MAX = 2000

// ---------- attachments ----------
/** Files people can attach to a message: PDFs and images, up to 5 MB. */
export const ATTACHMENT_MAX = 5 * 1024 * 1024
/** Files travel in 1 MB pieces both ways: Vercel limits a request or a reply to 4.5 MB. */
export const ATTACHMENT_PART = 1024 * 1024
export const ATTACHMENT_TYPES = {
  'application/pdf': 'PDF',
  'image/png': 'PNG image',
  'image/jpeg': 'JPEG image',
  'image/gif': 'GIF image',
  'image/webp': 'WebP image',
}
const TYPE_BY_EXTENSION = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
/** For <input type="file" accept>. */
export const ATTACHMENT_ACCEPT = [...Object.keys(ATTACHMENT_TYPES), ...Object.keys(TYPE_BY_EXTENSION).map((e) => `.${e}`)].join(',')
export const isImageType = (type) => String(type).startsWith('image/')

/** A file's type: what the browser says, or (when it says nothing useful) what its extension says. */
export function attachmentType(name, browserType) {
  if (ATTACHMENT_TYPES[browserType]) return browserType
  const ext = String(name ?? '').split('.').pop().toLowerCase()
  return TYPE_BY_EXTENSION[ext] || String(browserType || '')
}

/** A file name safe to store and show: no folders, control or direction characters; at most 120 characters. */
export function cleanFileName(raw) {
  const backslash = String.fromCharCode(92)
  const kept = [...String(raw ?? '')]
    .map((ch) => (ch === '/' || ch === backslash ? '_' : ch))
    .filter((ch) => {
      const c = ch.codePointAt(0)
      return c >= 32 && c !== 127 && !(c >= 0x202a && c <= 0x202e) && !(c >= 0x2066 && c <= 0x2069)
    })
    .join('')
    .split(' ')
    .filter(Boolean)
    .join(' ')
  if (!kept) return 'file'
  const chars = [...kept]
  if (chars.length <= 120) return kept
  const dot = kept.lastIndexOf('.')
  const ext = dot > 0 && kept.length - dot <= 10 ? kept.slice(dot) : ''
  return chars.slice(0, 120 - [...ext].length).join('') + ext
}

const EXTENSIONS = { 'application/pdf': ['pdf'], 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'] }

/** The name, ending in an extension that matches the type, so a download can't pose as another kind of file. */
export function nameForType(name, type) {
  const extensions = EXTENSIONS[type]
  if (!extensions) return name
  const dot = name.lastIndexOf('.')
  return dot > 0 && extensions.includes(name.slice(dot + 1).toLowerCase()) ? name : `${name}.${extensions[0]}`
}

/**
 * What a file really is, from its first bytes (not its name or what the browser says), if it is a type
 * we accept; null otherwise. head: the file's first 1 KB (or all of it), as bytes (Uint8Array, Buffer or
 * ArrayBuffer). The server checks every upload with this; the browser can too, before uploading anything.
 */
export function sniffFileType(head) {
  const bytes = head instanceof ArrayBuffer ? new Uint8Array(head) : head
  if (!bytes?.length) return null
  const text = (from, to) => String.fromCharCode(...bytes.subarray(from, to)) // one character per byte
  if (text(0, 1024).includes('%PDF-')) return 'application/pdf'
  if (bytes[0] === 0x89 && text(1, 4) === 'PNG') return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a') return 'image/gif'
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** Why this file can't be attached, or null. */
export function attachmentProblem({ type, size }) {
  if (!ATTACHMENT_TYPES[type]) return 'Only PDFs and images (PNG, JPG, GIF or WebP) can be attached.'
  if (!Number.isSafeInteger(size) || size < 1) return 'That file is empty.'
  if (size > ATTACHMENT_MAX) return 'Files can be at most 5 MB.'
  return null
}

/** 2048 -> "2 KB", 1572864 -> "1.5 MB". */
export function formatBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1).replace(/[.]0$/, '')} MB`
}

/** Your own messages can be edited for this long after sending (the server enforces it). */
export const EDIT_WINDOW_MINUTES = 10
export const EDIT_WINDOW_MS = EDIT_WINDOW_MINUTES * 60 * 1000

/** May this message still be edited (by you, its sender) at time `now`? */
export const canEditMessage = (m, now = Date.now()) => Boolean(m?.fromMe && !m.deleted && now - Date.parse(m.at) < EDIT_WINDOW_MS)

// Emoji pictures, plus the pieces emoji are built from (skin tones, joiners, variation selectors, flags, keycaps).
const EMOJI_PARTS = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component})+$/u
const EMOJI_PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u

/** A message of just one to three emoji (shown larger, like other chat apps do). */
export function isEmojiOnly(text) {
  const t = String(text ?? '').replace(/\s+/g, '')
  if (!t || t.length > 40 || !EMOJI_PARTS.test(t) || !EMOJI_PICTURE.test(t)) return false
  const count = typeof Intl.Segmenter === 'function' ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(t)].length : [...t].length
  return count <= 3
}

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
