import { createHmac } from 'node:crypto'
// @ts-expect-error Node strip-types tests require the source extension.
import { equalSecret } from './auth-crypto.ts'

// Short-lived, write-only capability tokens scoped to one (sessionId, cid, kind) so
// /api/capture can authorize uploads in <0.1 ms without iron-session unseal, Redis
// revocation checks, OAuth token renewal, or Neon ownership queries.
export type CaptureTokenKind = 'capture' | 'spec'

const DEFAULT_TTL_MS = 60_000

let cachedSecret: string | undefined
let cachedKey: Buffer | undefined

function signingKey(): Buffer | null {
  const secret = process.env.SESSION_SECRET
  if (!secret || secret.length < 32) return null
  if (secret !== cachedSecret || !cachedKey) {
    cachedSecret = secret
    cachedKey = createHmac('sha256', secret).update('fx0:capture-token:v1').digest()
  }
  return cachedKey
}

function digest(key: Buffer, kind: CaptureTokenKind, sessionId: string, scope: string, exp: number): string {
  return createHmac('sha256', key)
    .update(kind).update('\0')
    .update(sessionId).update('\0')
    .update(scope).update('\0')
    .update(String(exp))
    .digest('base64url')
}

export function signCaptureToken(
  sessionId: string,
  scope: string,
  kind: CaptureTokenKind = 'capture',
  ttlMs = DEFAULT_TTL_MS,
): string | null {
  const key = signingKey()
  if (!key) return null
  const exp = Date.now() + ttlMs
  return `${exp}.${digest(key, kind, sessionId, scope, exp)}`
}

export function verifyCaptureToken(
  token: string | null | undefined,
  sessionId: string,
  scope: string,
  kind: CaptureTokenKind = 'capture',
): boolean {
  if (!token || token.length > 128) return false
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) >= 0) return false
  const expStr = token.slice(0, dot)
  if (!/^\d{1,16}$/.test(expStr)) return false
  const exp = Number(expStr)
  if (!Number.isSafeInteger(exp) || exp <= Date.now()) return false
  const key = signingKey()
  if (!key) return false
  const expected = digest(key, kind, sessionId, scope, exp)
  return equalSecret(token.slice(dot + 1), expected)
}
