// Bloom filter for username availability.
//
// A Bloom filter is a compact bit array that answers "definitely not in the set" or "maybe in the
// set": no false negatives, a small tunable rate of false positives. It sits in front of the
// database so most "is this username free?" checks (and the search for free suggestions) need only
// a tiny version read instead of a username lookup. "Maybe" answers are confirmed by the database,
// whose UNIQUE index stays the final word, so two people racing for the same name can't both get it.
import { createHash } from 'node:crypto'
import { usernameCandidates } from '../src/lib/username.js'

export class BloomFilter {
  /** Sized for `capacity` items at about `errorRate` false positives (optimal bits and hash count). */
  constructor(capacity = 10_000, errorRate = 0.01) {
    this.capacity = Math.max(1, capacity)
    this.size = Math.max(64, Math.ceil((-this.capacity * Math.log(errorRate)) / Math.LN2 ** 2)) // bits
    this.hashCount = Math.max(1, Math.round((this.size / this.capacity) * Math.LN2))
    this.bits = new Uint8Array(Math.ceil(this.size / 8))
    this.count = 0
  }

  /** k bit positions from one SHA-256 digest (Kirsch-Mitzenmacher double hashing: h1 + i*h2). */
  positions(value) {
    const digest = createHash('sha256').update(String(value)).digest()
    const h1 = digest.readUInt32BE(0)
    const h2 = (digest.readUInt32BE(4) % (this.size - 1)) + 1 // never 0, so the k positions differ
    return Array.from({ length: this.hashCount }, (_, i) => (h1 + i * h2) % this.size)
  }

  add(value) {
    for (const p of this.positions(value)) this.bits[p >>> 3] |= 1 << (p & 7)
    this.count++
  }

  /** false: definitely not added. true: probably added (confirm elsewhere). */
  mightContain(value) {
    return this.positions(value).every((p) => (this.bits[p >>> 3] & (1 << (p & 7))) !== 0)
  }
}

/**
 * Username lookups with a Bloom filter in front of the database. Each server instance keeps its own
 * filter and rebuilds it whenever the database's username version changes (any sign-up, rename or
 * deletion, on any instance). A filter is only used if it covers the version the caller just read,
 * so a stale filter can never wrongly say "free".
 */
export function createUsernameIndex(repo, { capacity = 10_000, errorRate = 0.01 } = {}) {
  let filter = null
  let version = -1
  let building = null

  async function rebuild() {
    const snapshot = await repo.usernameSnapshot() // the version and the names, read together
    const next = new BloomFilter(Math.max(capacity, snapshot.names.length * 2), errorRate)
    for (const name of snapshot.names) next.add(name)
    if (snapshot.version >= version) {
      filter = next
      version = snapshot.version
    }
  }

  /**
   * A filter that includes every username as of this call, or null (then ask the database). A rebuild
   * this call joins may have started before the latest change; if so, build again.
   */
  async function current() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = Number(await repo.usernamesVersion())
      if (filter && version >= latest) return filter
      building ??= rebuild().finally(() => {
        building = null
      })
      await building
      if (filter && version >= latest) return filter
    }
    return null
  }

  return {
    /** Exact answer: the filter rules out free names instantly; "maybe" goes to the database. */
    async isTaken(name) {
      const f = await current()
      if (f && !f.mightContain(name)) return false
      return repo.usernameExists(name)
    },

    /** Up to `count` free alternatives to a taken name. */
    async suggest(name, count = 3) {
      const f = await current()
      const free = []
      for (const candidate of usernameCandidates(name, 24)) {
        if (free.length >= count) break
        if ((f && !f.mightContain(candidate)) || !(await repo.usernameExists(candidate))) free.push(candidate)
      }
      return free
    },

    stats: () => (filter ? { bits: filter.size, hashFunctions: filter.hashCount, names: filter.count, version } : null),
  }
}
