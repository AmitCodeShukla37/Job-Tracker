// Encryption at rest for chat messages and files: AES-256-GCM with a key derived from the password pepper.
// The pepper lives only in .env or the hosting settings, never in the database, so the database alone (a
// leaked backup or access token, a copied or edited file) neither reveals what people wrote or sent each
// other nor lets anyone change it unnoticed. GCM authenticates each value together with what it belongs to
// (its "additional data", below): a text or file piece that was changed, made up, or moved to another row,
// conversation, time, file or position fails to decrypt instead of showing something an attacker chose.
// Its limit: the server holds the key while it runs, so whoever runs the server can read messages.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'

const IV_BYTES = 12
const TAG_BYTES = 16
/** How many bytes longer an encrypted value is than the plain one: its random IV and its authentication tag. */
export const SEAL_OVERHEAD = IV_BYTES + TAG_BYTES

/** A key for one purpose, derived from the pepper with HKDF, so it is never the pepper itself. */
const derivedKey = (pepper, purpose) => Buffer.from(hkdfSync('sha256', pepper, 'referbuddy', purpose, 32))
/** The key for messages and files. */
export const messageKey = (pepper) => derivedKey(pepper, 'message encryption v1')
/** A separate key that signs the upgrade record (db.js), which says which rows may still be unencrypted. */
export const recordKey = (pepper) => derivedKey(pepper, 'upgrade record v1')
/** The key API keys are fingerprinted with: the database keeps only apiKeyHash(key, apiKey), never the API key. */
export const apiKeyHashKey = (pepper) => derivedKey(pepper, 'api key v1')
/**
 * An API key's fingerprint (HMAC-SHA256, hex). Keyed from the pepper, so a leaked database can't be used to call
 * the API, and someone who can edit the database but hasn't got the pepper can't add a key that works.
 */
export const apiKeyHash = (key, apiKey) => createHmac('sha256', key).update(apiKey).digest('hex')

/** iv | ciphertext | tag. `aad` isn't stored, but decryption fails unless the same text is given again. */
export function seal(key, plain, aad) {
  const iv = randomBytes(IV_BYTES) // fresh for every value: GCM must never reuse an IV with the same key
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

/** The plain bytes; null when `sealed` was changed, made with another key, or belongs with another `aad`. */
export function unseal(key, sealed, aad) {
  if (sealed.length < SEAL_OVERHEAD) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES))
    return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES)), decipher.final()])
  } catch {
    return null
  }
}

/**
 * What a message's text is bound to: its own row (id), its sender and recipient, its time and its file (if
 * any). So a text verifies only in the row it was written for: copied into another row, swapped with another
 * message's, duplicated, moved to another conversation or time, or given another file, it fails.
 */
export const messageAad = ({ id, senderId, recipientId, createdAt, attachmentId }) =>
  `msg:v1:${id}:${senderId}:${recipientId}:${createdAt}:${attachmentId ?? ''}`
/** What a file piece is bound to: its file, the file's sender and recipient, and its position in the file. */
export const partAad = ({ attachmentId, uploaderId, recipientId, part }) => `part:v1:${attachmentId}:${uploaderId}:${recipientId}:${part}`

/**
 * Encrypts and decrypts what the database stores, with keys from this pepper: message texts (as base64 text)
 * and file pieces (as bytes), each with what it belongs to (messageAad, partAad). The open* functions return
 * null for anything that fails verification. signRecord/checkRecord: an HMAC with a key of its own.
 */
export function createMessageBox(pepper) {
  const key = messageKey(pepper)
  const signingKey = recordKey(pepper)
  const mac = (text) => createHmac('sha256', signingKey).update(text, 'utf8').digest()
  return {
    sealText: (message, text) => seal(key, Buffer.from(text, 'utf8'), messageAad(message)).toString('base64'),
    openText: (message, stored) => {
      const sealed = Buffer.from(stored, 'base64')
      if (sealed.toString('base64') !== stored) return null // not exactly what was stored
      return unseal(key, sealed, messageAad(message))?.toString('utf8') ?? null
    },
    sealPart: (piece, bytes) => seal(key, bytes, partAad(piece)),
    openPart: (piece, sealed) => unseal(key, sealed, partAad(piece)),
    signRecord: (text) => mac(text).toString('hex'),
    checkRecord: (text, signature) => {
      const expected = mac(text)
      const given = Buffer.from(typeof signature === 'string' ? signature : '', 'hex')
      return given.length === expected.length && timingSafeEqual(given, expected)
    },
  }
}
