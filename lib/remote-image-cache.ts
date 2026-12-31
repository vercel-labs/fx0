import { cacheLife } from 'next/cache.js'
import { MAX_DESIGN_ARTIFACT_BYTES, MAX_FONT_STYLESHEETS, remoteImagesEnabled, remoteImageUrl, scanDesignMedia } from './design-artifact'
import type { DesignDraftObserver } from './gateway-session'
import { loadGoogleFontCss } from './google-fonts'
import { loadRemoteImage, MAX_REMOTE_IMAGES } from './remote-image'

// Shared by every instance in the region (Runtime Cache), so a design's images are
// fetched once, not on every preview. A failed fetch throws and is never cached.
export async function cachedRemoteImage(url: string): Promise<string> {
  'use cache: remote'
  cacheLife({ revalidate: 86400, expire: 7 * 86400 })
  return loadRemoteImage(url)
}

// A Google Fonts stylesheet with its files embedded (lib/google-fonts.ts), bounded
// by the rendered-CSS budget so one entry holds it. This is a cache, not a snapshot:
// the stylesheet query can resolve to different font files after revalidation.
export async function cachedGoogleFontCss(url: string): Promise<string> {
  'use cache: remote'
  cacheLife({ revalidate: 86400, expire: 7 * 86400 })
  return loadGoogleFontCss(url)
}

const SCAN_MS = 250

// Starts fetching a design's remote images and fonts into the cache while the model is still
// writing it, so the published preview need not wait for them. Only tags the model
// has finished are read, and only the model's markup decides what is fetched.
export function prefetchRemoteImages(observer: DesignDraftObserver | undefined, load = cachedRemoteImage, loadFonts = cachedGoogleFontCss): DesignDraftObserver | undefined {
  if (!remoteImagesEnabled()) return observer
  const drafts = new Map<string, { html: string; scannedAt: number; scannedLength: number; pending: boolean; closed: boolean }>()
  const started = new Set<string>()
  const fonts = new Set<string>()
  const saturated = () => started.size >= MAX_REMOTE_IMAGES && fonts.size >= MAX_FONT_STYLESHEETS
  const onImage = (url: string) => {
    if (remoteImageUrl(url) && !started.has(url) && started.size < MAX_REMOTE_IMAGES) {
      started.add(url)
      void load(url).catch(() => {})
    }
  }
  const onFont = (url: string) => {
    if (!fonts.has(url) && fonts.size < MAX_FONT_STYLESHEETS) {
      fonts.add(url)
      void loadFonts(url).catch(() => {})
    }
  }
  const scan = (html: string) => {
    scanDesignMedia(
      html,
      started.size < MAX_REMOTE_IMAGES ? onImage : undefined,
      fonts.size < MAX_FONT_STYLESHEETS ? onFont : undefined,
    )
  }
  return {
    delta(callId, chunk) {
      observer?.delta(callId, chunk)
      if (!chunk || saturated()) return
      const draft = drafts.get(callId) ?? { html: '', scannedAt: 0, scannedLength: 0, pending: false, closed: false }
      if (draft.html.length + chunk.length > MAX_DESIGN_ARTIFACT_BYTES) return
      draft.html += chunk
      drafts.set(callId, draft)
      const now = Date.now()
      if (draft.pending || now - draft.scannedAt < SCAN_MS) return
      draft.scannedAt = now
      draft.pending = true
      // Off the stream's path: the model's tokens reach libfx before this runs.
      const html = draft.html
      setImmediate(() => {
        draft.pending = false
        if (draft.closed || html.length <= draft.scannedLength || saturated()) return
        draft.scannedLength = html.length
        scan(html)
      })
    },
    end(callId) {
      const draft = drafts.get(callId)
      drafts.delete(callId)
      if (draft) {
        draft.closed = true
        if (draft.html.length > draft.scannedLength && !saturated()) scan(draft.html)
      }
      return observer?.end?.(callId)
    },
    abort() {
      for (const draft of drafts.values()) draft.closed = true
      drafts.clear()
      return observer?.abort?.()
    },
  }
}
