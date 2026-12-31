import { createHash } from 'node:crypto'
import { DESIGN_FRAME_CSP, designCaptureShellHtml } from '../../../lib/design-artifact'
import { DESIGN_CAPTURE_RELAY, designCaptureStub } from '../../../lib/design-capture'

// Match /api/prompt so this tiny static shell shares the warm function pool.
export const maxDuration = 800

const PERMISSIONS_POLICY =
  'accelerometer=(), camera=(), clipboard-read=(), clipboard-write=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()'

const SHELL_HTML = designCaptureShellHtml({ relay: DESIGN_CAPTURE_RELAY, script: designCaptureStub })
const ETAG = `"${createHash('sha256').update(SHELL_HTML).digest('base64url').slice(0, 16)}"`

// Serves a content-free, cacheable preview wrapper with no network access (DESIGN_FRAME_CSP).
// DesignCapture loads it once from cache and populates it with PreviewPane's already-prepared
// HTML via same-origin postMessage, avoiding a duplicate /api/artifact-frame fetch on rev 1.
export function GET(request: Request): Response {
  const version = new URL(request.url).searchParams.get('v')
  const deployId = process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  const cacheControl = deployId && version === deployId
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=300, stale-while-revalidate=86400'
  if (request.headers.get('if-none-match')?.includes(ETAG)) {
    return new Response(null, { status: 304, headers: { 'cache-control': cacheControl, etag: ETAG } })
  }
  return new Response(SHELL_HTML, {
    status: 200,
    headers: {
      'cache-control': cacheControl,
      'content-security-policy': DESIGN_FRAME_CSP,
      'content-type': 'text/html; charset=utf-8',
      etag: ETAG,
      'permissions-policy': PERMISSIONS_POLICY,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}
