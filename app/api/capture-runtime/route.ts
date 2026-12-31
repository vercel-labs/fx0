import { FAST_HTML_TO_IMAGE } from '../../../lib/vendor/fast-html-to-image'
import { FAST_HTML_TO_IMAGE_VERSION } from '../../../lib/vendor/fast-html-to-image-version'

export const maxDuration = 800

// Serves the vendored fast-html-to-image IIFE on demand so /api/artifact-frame
// does not inline ~100 KB into every preview HTML response.
export function GET(request: Request): Response {
  const version = new URL(request.url).searchParams.get('v')
  const etag = `"${FAST_HTML_TO_IMAGE_VERSION}"`
  const cacheControl = version === FAST_HTML_TO_IMAGE_VERSION
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=300, stale-while-revalidate=86400'
  if (request.headers.get('if-none-match')?.includes(etag)) {
    return new Response(null, { status: 304, headers: { 'cache-control': cacheControl, etag } })
  }
  return new Response(FAST_HTML_TO_IMAGE, {
    status: 200,
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': cacheControl,
      etag,
      'x-content-type-options': 'nosniff',
    },
  })
}
