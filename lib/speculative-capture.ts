// @ts-expect-error Node strip-types tests require the source extension.
import { CAPTURE_SPEC_FRESH_MS } from './capture-protocol.ts'

export interface SpeculativeShot {
  images: { mimeType: string; data: string }[]
  width?: number
  height?: number
  truncated?: boolean
  capturedAt: number
}

interface CacheEntry {
  sessionId: string
  revision: number
  full: boolean
  width?: number
  bytes: number
  expiresAt: number
  shot: SpeculativeShot
}

const MAX_CACHE_BYTES = 32 * 1024 * 1024
const MAX_SESSION_ENTRIES = 4
export const SPEC_TTL_SECONDS = 30
const SPEC_TTL_MS = SPEC_TTL_SECONDS * 1000

const g = globalThis as unknown as {
  __fx0SpecCache?: { map: Map<string, CacheEntry>; totalBytes: number }
}
const store = g.__fx0SpecCache ??= { map: new Map(), totalBytes: 0 }

export function specCacheKey(sessionId: string, revision: number, full: boolean, width?: number): string {
  return `${sessionId}:${revision}:${full ? '1' : '0'}:${width != null ? Math.round(width) : 'auto'}`
}

function shotBytes(shot: SpeculativeShot): number {
  let sum = 256
  for (const image of shot.images) sum += image.data.length
  return sum
}

function removeKey(key: string): void {
  const existing = store.map.get(key)
  if (!existing) return
  store.map.delete(key)
  store.totalBytes = Math.max(0, store.totalBytes - existing.bytes)
}

function pruneExpired(now: number): void {
  for (const [key, entry] of store.map) {
    if (entry.expiresAt <= now) removeKey(key)
  }
}

export function isFreshSpeculativeShot(shot: SpeculativeShot | null | undefined, now = Date.now()): shot is SpeculativeShot {
  if (!shot || !Array.isArray(shot.images) || !shot.images.length) return false
  return typeof shot.capturedAt === 'number' && now - shot.capturedAt <= CAPTURE_SPEC_FRESH_MS && now >= shot.capturedAt - 5_000
}

export function putLocalSpeculativeCapture(
  sessionId: string,
  revision: number,
  full: boolean,
  width: number | undefined,
  shot: SpeculativeShot,
): void {
  const now = Date.now()
  pruneExpired(now)
  const key = specCacheKey(sessionId, revision, full, width)
  removeKey(key)
  const bytes = shotBytes(shot)
  if (bytes > MAX_CACHE_BYTES) return
  let sessionCount = 0
  for (const entry of store.map.values()) {
    if (entry.sessionId === sessionId) sessionCount++
  }
  while (sessionCount >= MAX_SESSION_ENTRIES) {
    let evicted = false
    for (const [k, entry] of store.map) {
      if (entry.sessionId === sessionId) {
        removeKey(k)
        sessionCount--
        evicted = true
        break
      }
    }
    if (!evicted) break
  }
  while (store.totalBytes + bytes > MAX_CACHE_BYTES && store.map.size > 0) {
    const oldest = store.map.keys().next().value!
    removeKey(oldest)
  }
  store.map.set(key, { sessionId, revision, full, width, bytes, expiresAt: now + SPEC_TTL_MS, shot })
  store.totalBytes += bytes
}

export function getLocalSpeculativeCapture(
  sessionId: string,
  revision: number,
  full: boolean,
  width?: number,
): SpeculativeShot | null {
  const now = Date.now()
  if (width != null) {
    const exact = store.map.get(specCacheKey(sessionId, revision, full, width))
    if (exact && exact.expiresAt > now && isFreshSpeculativeShot(exact.shot, now)) {
      // Refresh LRU recency.
      store.map.delete(specCacheKey(sessionId, revision, full, width))
      store.map.set(specCacheKey(sessionId, revision, full, width), exact)
      return exact.shot
    }
    // Tolerate ±1 px rounding differences between requested and reported CSS width.
    for (const [key, entry] of store.map) {
      if (entry.sessionId === sessionId && entry.revision === revision && entry.full === full && entry.width != null && Math.abs(entry.width - width) <= 1) {
        if (entry.expiresAt <= now) { removeKey(key); continue }
        if (isFreshSpeculativeShot(entry.shot, now)) return entry.shot
      }
    }
    return null
  }
  // When no explicit width was requested, return the newest fresh entry for (sessionId, revision, full).
  let best: SpeculativeShot | null = null
  for (const [key, entry] of store.map) {
    if (entry.sessionId !== sessionId || entry.revision !== revision || entry.full !== full) continue
    if (entry.expiresAt <= now) { removeKey(key); continue }
    if (isFreshSpeculativeShot(entry.shot, now) && (!best || entry.shot.capturedAt > best.capturedAt)) {
      best = entry.shot
    }
  }
  return best
}

export function invalidateLocalSpeculativeCapture(sessionId: string, revision: number): number[] {
  const widths: number[] = []
  for (const [key, entry] of store.map) {
    if (entry.sessionId === sessionId && entry.revision === revision) {
      if (entry.width != null) widths.push(entry.width)
      removeKey(key)
    }
  }
  return widths
}

export function clearLocalSpeculativeCaptures(): void {
  store.map.clear()
  store.totalBytes = 0
}
