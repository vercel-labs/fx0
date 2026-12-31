'use client'

import { memo, useLayoutEffect, useRef, useState } from 'react'
import {
  CAPTURE_BAILOUT,
  CAPTURE_FAILURES,
  CAPTURE_PAINT_MS,
  CAPTURE_REPLY,
  CAPTURE_REQUEST,
  CAPTURE_TIMING_HEADER,
  CAPTURE_TAB_MS,
  CAPTURE_VIEWPORT,
  MAX_CAPTURE_BYTES,
  MAX_CAPTURE_TILES,
  isCaptureMimeType,
  type CaptureFailure,
  type CaptureReply,
  type FrameTiming,
} from '../lib/capture-protocol'
import { PREVIEW_PROTOCOL } from '../lib/preview-update'
import { FAST_HTML_TO_IMAGE_VERSION } from '../lib/vendor/fast-html-to-image-version'
import { fetchUi } from './auth-ui'

// The app side of the screenshot protocol (lib/capture-protocol.ts). The tab sends a
// delayed ACK only when capture exceeds CAPTURE_ACK_DELAY_MS; the preview on screen
// answers when it shows the asked revision (and width), otherwise DesignCapture loads
// (or reuses) a hidden copy and answers from it.

export interface CaptureRequest {
  cid: string
  sessionId: string
  onAccepted?: (images: Blob[]) => void
  // When this tab received the request, on this tab's clock: the preview wait counts from it.
  receivedAt: number
  // The revision the tool asked for; the preview on screen answers only if it shows it.
  revision: number
  // The whole page in viewport-high tiles instead of the visible viewport.
  full?: boolean
  // The viewport width in CSS px; reused from the preview when it already matches.
  width?: number
  // The preview on screen could not answer, so the hidden copy does.
  offscreen?: boolean
  // Short-lived HMAC capability token scoped to (sessionId, cid).
  token?: string
  // Fired once the tab begins uploading its photo or failure so any delayed ACK is cancelled.
  onSettled?: () => void
}

const captureUrl = (request: CaptureRequest, params: Record<string, string>) =>
  `/api/capture?${new URLSearchParams({ session: request.sessionId, cid: request.cid, ...(request.token ? { cap: request.token } : {}), ...params })}`

let runtimeSourcePromise: Promise<string | null> | null = null
let shellPrefetched = false

const CAPTURE_SHELL_URL = typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  ? `/api/capture-shell?v=${encodeURIComponent(process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID)}`
  : '/api/capture-shell'

/** Fetches the immutable fast-html-to-image IIFE once per page (and warms the empty capture shell). */
export function loadCaptureRuntime(): Promise<string | null> {
  if (!shellPrefetched && typeof window !== 'undefined') {
    shellPrefetched = true
    void fetch(CAPTURE_SHELL_URL, { credentials: 'same-origin' })
      .then(async (response) => {
        if (!response.ok) {
          shellPrefetched = false
          await response.body?.cancel()
          return
        }
        await response.text()
      })
      .catch(() => { shellPrefetched = false })
  }
  if (!runtimeSourcePromise) {
    const pending = fetch(`/api/capture-runtime?v=${encodeURIComponent(FAST_HTML_TO_IMAGE_VERSION)}`, {
      credentials: 'same-origin',
    })
      .then(async (response) => {
        if (!response.ok) return null
        const text = await response.text()
        return text.length > 0 ? text : null
      })
      .catch(() => null)
    runtimeSourcePromise = pending.then((source) => {
      if (!source) runtimeSourcePromise = null
      return source
    })
  }
  return runtimeSourcePromise
}

/** Tells the waiting call this tab took the request; false when it is no longer open. */
export async function acknowledgeCapture(request: CaptureRequest, { keepalive = false } = {}): Promise<boolean> {
  return postCapture(captureUrl(request, { ack: '1' }), keepalive ? { keepalive: true } : {})
}

/** Asks one preview wrapper for its design's photo; null if it sends no reply in time or is aborted. */
export async function captureFrame(target: Window, cid: string, full = false, signal?: AbortSignal): Promise<CaptureReply | null> {
  if (signal?.aborted) return null
  const runtime = await loadCaptureRuntime()
  if (signal?.aborted) return null
  return new Promise((resolve) => {
    let settled = false
    const done = (reply: CaptureReply | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      signal?.removeEventListener('abort', onAbort)
      resolve(reply)
    }
    const onAbort = () => done(null)
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== target) return
      if (event.data?.type !== CAPTURE_REPLY || event.data.cid !== cid) return
      const blobs: unknown = event.data.blobs
      if (!Array.isArray(blobs) || !blobs.every((blob) => blob instanceof Blob)) return
      if (blobs.some((blob) => !isCaptureMimeType(blob.type))) {
        done({ type: CAPTURE_REPLY, cid, blobs: [], error: 'refused' })
        return
      }
      done(event.data as CaptureReply)
    }
    const timer = setTimeout(() => done(null), CAPTURE_TAB_MS)
    window.addEventListener('message', onMessage)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      target.postMessage({ type: CAPTURE_REQUEST, cid, full, ...(runtime ? { runtime } : {}) }, window.location.origin)
    } catch {
      done(null)
    }
  })
}

/** Where a photo came from, and when this tab asked the frame for it (this tab's clock). */
export interface CaptureSource {
  path: 'preview' | 'hidden'
  askedAt: number
}

async function postCapture(url: string, init: RequestInit): Promise<boolean> {
  try {
    const response = await fetchUi(url, { method: 'POST', ...init })
    return response.ok && (await response.json()).ok === true
  } catch {
    return false
  }
}

/** Uploads a speculative screenshot after paint so a subsequent screenshot_design hits cache. */
export async function sendSpeculativeCapture(
  sessionId: string,
  revision: number,
  token: string,
  reply: CaptureReply | null,
  full = false,
): Promise<boolean> {
  if (!reply || reply.error || !reply.blobs.length) return false
  const bytes = reply.blobs.reduce((sum, blob) => sum + blob.size, 0)
  if (reply.blobs.length > MAX_CAPTURE_TILES || bytes > MAX_CAPTURE_BYTES) return false
  const form = new FormData()
  for (const blob of reply.blobs) form.append('image', blob)
  const size = (n: unknown) => (Number.isFinite(n) ? `${Math.round(n as number)}` : '')
  const params = new URLSearchParams({
    session: sessionId,
    spec: '1',
    rev: String(revision),
    cap: token,
    ...(full ? { full: '1' } : {}),
    ...(size(reply.width) ? { w: size(reply.width) } : {}),
    ...(size(reply.height) ? { h: size(reply.height) } : {}),
    ...(reply.truncated ? { truncated: '1' } : {}),
  })
  return postCapture(`/api/capture?${params}`, { body: form })
}

/** Invalidates a previously uploaded speculative screenshot after user interaction. */
export function invalidateSpeculativeCapture(sessionId: string, revision: number, token: string): void {
  const params = new URLSearchParams({ session: sessionId, spec: '1', invalidate: '1', rev: String(revision), cap: token })
  void postCapture(`/api/capture?${params}`, { keepalive: true })
}

/** Tells the waiting call this tab cannot send a photo, and why. */
export async function reportCaptureFailure(request: CaptureRequest, reason: CaptureFailure, { keepalive = false } = {}) {
  request.onSettled?.()
  await postCapture(captureUrl(request, { failed: reason }), keepalive ? { keepalive: true } : {})
}

/**
 * Sends a frame's reply to /api/capture: its photo with this tab's part of the trace, or
 * the failure. No reply in time, the frame's own error, or a photo past the limits (a
 * design can answer for itself) all become failures, so the call never waits for nothing.
 */
export async function sendCapture(request: CaptureRequest, reply: CaptureReply | null, source: CaptureSource): Promise<void> {
  if (!reply) return reportCaptureFailure(request, 'no-reply')
  if (reply.error || !reply.blobs.length) {
    return reportCaptureFailure(request, reply.error && Object.hasOwn(CAPTURE_FAILURES, reply.error) ? reply.error : 'capture-failed')
  }
  const bytes = reply.blobs.reduce((sum, blob) => sum + blob.size, 0)
  if (reply.blobs.length > MAX_CAPTURE_TILES || bytes > MAX_CAPTURE_BYTES) return reportCaptureFailure(request, 'too-large')
  request.onSettled?.()
  const size = (n: unknown) => (Number.isFinite(n) ? `${Math.round(n as number)}` : '')
  const form = new FormData()
  for (const blob of reply.blobs) form.append('image', blob)
  const sentAt = Date.now()
  // The frame's timing comes from the design's own document: kept only as plain numbers.
  const { fontsMs, libraryMs, encodeMs, phases: rawPhases, bailout: rawBailout } = reply.timing ?? {}
  let phases: Record<string, number> | undefined
  if (rawPhases && typeof rawPhases === 'object' && !Array.isArray(rawPhases)) {
    const clean: Record<string, number> = {}
    let count = 0
    for (const [key, val] of Object.entries(rawPhases)) {
      if (count >= 16) break
      if (/^[a-zA-Z0-9_]{1,32}$/.test(key) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        clean[key] = val
        count++
      }
    }
    if (count > 0) phases = clean
  }
  const bailout = typeof rawBailout === 'string' && CAPTURE_BAILOUT.test(rawBailout) ? rawBailout : undefined
  const frame = [fontsMs, libraryMs, encodeMs].every(Number.isFinite)
    ? { fontsMs, libraryMs, encodeMs, ...(phases ? { phases } : {}), ...(bailout ? { bailout } : {}) } as FrameTiming
    : null
  const timing = {
    path: source.path, receivedAt: request.receivedAt, sentAt,
    previewWaitMs: source.askedAt - request.receivedAt, roundTripMs: sentAt - source.askedAt, frame,
  }
  const accepted = await postCapture(captureUrl(request, { w: size(reply.width), h: size(reply.height), ...(reply.truncated ? { truncated: '1' } : {}) }), {
    body: form, headers: { [CAPTURE_TIMING_HEADER]: JSON.stringify(timing) },
  })
  if (accepted) request.onAccepted?.(reply.blobs)
}

const artifactFrameUrl = (sessionId: string, revision: number) =>
  `/api/artifact-frame?session=${encodeURIComponent(sessionId)}&v=${revision}`

let snapshotSeq = 0

/** Requests the already-prepared HTML of `revision` from a same-origin preview wrapper. */
export function requestPreviewSnapshot(
  target: Window,
  sessionId: string,
  revision: number,
  timeoutMs = 80,
): Promise<{ sourceHtml: string; renderHtml: string } | null> {
  return new Promise((resolve) => {
    const requestId = `snap-${++snapshotSeq}-${Date.now()}`
    let settled = false
    const done = (result: { sourceHtml: string; renderHtml: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      resolve(result)
    }
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== target) return
      const data = event.data
      if (
        data?.type !== 'fx0-preview-snapshot-reply' ||
        data.protocol !== PREVIEW_PROTOCOL ||
        data.requestId !== requestId ||
        data.sessionId !== sessionId ||
        data.revision !== revision ||
        typeof data.sourceHtml !== 'string' ||
        typeof data.renderHtml !== 'string'
      ) return
      done({ sourceHtml: data.sourceHtml, renderHtml: data.renderHtml })
    }
    const timer = setTimeout(() => done(null), timeoutMs)
    window.addEventListener('message', onMessage)
    try {
      target.postMessage({ type: 'fx0-preview-snapshot', protocol: PREVIEW_PROTOCOL, requestId, revision }, window.location.origin)
    } catch {
      done(null)
    }
  })
}

// Persistent warm hidden iframe: stays mounted across consecutive requests (including
// brief null gaps between queued widths like 1440 -> 390) and across revisions of the
// same session. When PreviewPane already painted the asked revision, its prepared HTML is
// pushed into the warm wrapper via fx0-preview-replace so DesignCapture skips a duplicate
// /api/artifact-frame round trip. Kept inside the viewport (opacity 0, -z-10) because
// Chrome stops rendering off-viewport cross-origin frames.
export default memo(function DesignCapture({
  request,
  warmTarget,
  getPreviewFrame,
  accessAllowed = true,
  onDone,
}: {
  request: CaptureRequest | null
  warmTarget?: { sessionId: string; revision: number } | null
  getPreviewFrame?: (sessionId: string, revision: number) => Window | null
  accessAllowed?: boolean
  onDone: (cid: string) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const latest = useRef({ request, onDone, getPreviewFrame })
  latest.current = { request, onDone, getPreviewFrame }
  const cid = request?.cid ?? null
  const sessionId = request?.sessionId ?? null
  const revision = request?.revision ?? null
  const lastWidthRef = useRef<number | undefined>(request?.width)
  if (request) lastWidthRef.current = request.width
  const [iframeSrc, setIframeSrc] = useState(() => {
    if (!accessAllowed) return ''
    if (sessionId && revision != null) {
      return getPreviewFrame?.(sessionId, revision) ? CAPTURE_SHELL_URL : artifactFrameUrl(sessionId, revision)
    }
    return warmTarget ? CAPTURE_SHELL_URL : ''
  })
  const iframeSrcRef = useRef(iframeSrc)
  iframeSrcRef.current = iframeSrc
  const shellReadyRef = useRef(false)
  const wrapperSessionRef = useRef<string | null>(null)
  const paintedRef = useRef<{ sessionId: string; revision: number } | null>(null)

  useLayoutEffect(() => {
    const activeRequest = latest.current.request
    if (!accessAllowed) {
      shellReadyRef.current = false
      wrapperSessionRef.current = null
      paintedRef.current = null
      iframeSrcRef.current = ''
      setIframeSrc('')
      if (cid && activeRequest?.cid === cid) {
        latest.current.onDone(cid)
        void reportCaptureFailure(activeRequest, 'not-painted')
      }
      return
    }
    if (!cid || !sessionId || revision == null) return
    if (!activeRequest || activeRequest.cid !== cid) return
    // Ensure the capture runtime is already downloading while the frame paints.
    void loadCaptureRuntime()
    let started = false
    let disposed = false
    let blurTimer: ReturnType<typeof setTimeout> | null = null
    let replaceTimer: ReturnType<typeof setTimeout> | null = null
    let raf1 = 0
    let raf2 = 0
    const clearReplaceTimer = () => {
      if (replaceTimer) {
        clearTimeout(replaceTimer)
        replaceTimer = null
      }
    }
    const controller = new AbortController()
    const runCapture = (target: Window) => {
      if (started || disposed) return
      started = true
      clearTimeout(timer)
      clearReplaceTimer()
      const askedAt = Date.now()
      void captureFrame(target, cid, activeRequest.full, controller.signal)
        .then((reply) => {
          if (disposed) return
          // Release the queue immediately once pixels are captured so consecutive widths
          // (e.g. 1440 -> 390) resize and capture in parallel with the HTTP upload.
          latest.current.onDone(cid)
          void sendCapture(activeRequest, reply, { path: 'hidden', askedAt })
        })
        .catch(() => {
          if (disposed) return
          latest.current.onDone(cid)
          void reportCaptureFailure(activeRequest, 'capture-failed')
        })
    }
    const fail = (reason: CaptureFailure) => {
      if (started || disposed) return
      started = true
      clearTimeout(timer)
      clearReplaceTimer()
      latest.current.onDone(cid)
      void reportCaptureFailure(activeRequest, reason)
    }
    let pendingSnapshot: { sourceHtml: string; renderHtml: string } | null = null
    let replacePosted = false
    const targetUrl = artifactFrameUrl(sessionId, revision)
    const navigateToTarget = (forceReload = false) => {
      pendingSnapshot = null
      if (disposed || started) return
      clearReplaceTimer()
      if (iframeSrcRef.current !== targetUrl) {
        shellReadyRef.current = false
        paintedRef.current = null
        wrapperSessionRef.current = null
        iframeSrcRef.current = targetUrl
        setIframeSrc(targetUrl)
      } else if (forceReload || (paintedRef.current && paintedRef.current.revision !== revision)) {
        shellReadyRef.current = false
        paintedRef.current = null
        wrapperSessionRef.current = null
        try { frame.current?.contentWindow?.location.reload() } catch { /* ignore */ }
      }
    }
    const postReplace = (snapshot: { sourceHtml: string; renderHtml: string }): boolean => {
      if (disposed || started || replacePosted) return false
      const currentTarget = frame.current?.contentWindow
      if (!currentTarget) return false
      replacePosted = true
      paintedRef.current = null
      try {
        currentTarget.postMessage({
          type: 'fx0-preview-replace',
          protocol: PREVIEW_PROTOCOL,
          sessionId,
          revision,
          sourceHtml: snapshot.sourceHtml,
          renderHtml: snapshot.renderHtml,
        }, window.location.origin)
        // If a cached wrapper from before this deploy ignores fx0-preview-replace,
        // fall back to navigation quickly instead of waiting the full CAPTURE_PAINT_MS.
        clearReplaceTimer()
        replaceTimer = setTimeout(() => {
          replaceTimer = null
          navigateToTarget(true)
        }, 500)
        return true
      } catch {
        replacePosted = false
        return false
      }
    }
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow
      if (started || !target || !iframeSrcRef.current || event.source !== target || event.origin !== window.location.origin) return
      try {
        if (frame.current?.contentDocument?.URL !== new URL(iframeSrcRef.current, window.location.origin).href) return
      } catch {
        return
      }
      if (event.data?.type === 'fx0-shell-ready' && event.data?.protocol === PREVIEW_PROTOCOL) {
        if (iframeSrcRef.current !== CAPTURE_SHELL_URL) return
        shellReadyRef.current = true
        if (pendingSnapshot && !replacePosted) {
          if (postReplace(pendingSnapshot)) pendingSnapshot = null
          else navigateToTarget()
        }
      } else if (event.data?.type === 'fx0-artifact-painted') {
        if (event.data.sessionId !== sessionId || typeof event.data.revision !== 'number') return
        const paintedRev = event.data.revision
        if (iframeSrcRef.current === CAPTURE_SHELL_URL) shellReadyRef.current = true
        wrapperSessionRef.current = sessionId
        paintedRef.current = { sessionId, revision: paintedRev }
        if (paintedRev === revision) runCapture(target)
      } else if (event.data?.type === 'fx0-preview-error' && event.data?.protocol === PREVIEW_PROTOCOL) {
        shellReadyRef.current = false
        paintedRef.current = null
        wrapperSessionRef.current = null
        fail('not-painted')
      }
    }
    const timer = setTimeout(() => fail('not-painted'), CAPTURE_PAINT_MS)
    const focused = document.activeElement
    const onBlur = () => {
      if (blurTimer) clearTimeout(blurTimer)
      blurTimer = setTimeout(() => {
        blurTimer = null
        if (document.activeElement !== frame.current) return
        if (focused instanceof HTMLElement && focused !== document.body && focused.isConnected) focused.focus()
        else frame.current?.blur()
      })
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('blur', onBlur)
    const target = frame.current?.contentWindow
    const previewWin = latest.current.getPreviewFrame?.(sessionId, revision) ?? null
    const canReplaceWarm = Boolean(target && (shellReadyRef.current || wrapperSessionRef.current === sessionId))
    if (target && paintedRef.current?.sessionId === sessionId && paintedRef.current.revision === revision) {
      // Reuse the already-painted iframe after waiting two frames for any width resize.
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          const currentTarget = frame.current?.contentWindow
          if (currentTarget) runCapture(currentTarget)
        })
      })
    } else if (canReplaceWarm && previewWin && previewWin !== target) {
      // Warm wrapper (or static capture shell) is already loaded: clone PreviewPane's
      // prepared HTML directly to avoid a duplicate /api/artifact-frame fetch.
      void requestPreviewSnapshot(previewWin, sessionId, revision).then((snapshot) => {
        if (disposed || started) return
        if (!snapshot || !postReplace(snapshot)) navigateToTarget()
      })
    } else if (previewWin && previewWin !== target) {
      // PreviewPane already painted this revision (e.g. rev 1): boot the cacheable empty
      // capture shell in parallel with requesting the snapshot from PreviewPane.
      if (iframeSrcRef.current !== CAPTURE_SHELL_URL) {
        shellReadyRef.current = false
        paintedRef.current = null
        wrapperSessionRef.current = null
        iframeSrcRef.current = CAPTURE_SHELL_URL
        setIframeSrc(CAPTURE_SHELL_URL)
      } else if (target) {
        try { target.postMessage({ type: 'fx0-preview-status', protocol: PREVIEW_PROTOCOL }, window.location.origin) } catch { /* ignore */ }
      }
      replaceTimer = setTimeout(() => {
        replaceTimer = null
        navigateToTarget()
      }, 500)
      void requestPreviewSnapshot(previewWin, sessionId, revision).then((snapshot) => {
        if (disposed || started) return
        if (!snapshot) {
          navigateToTarget()
          return
        }
        pendingSnapshot = snapshot
        if (shellReadyRef.current) {
          if (postReplace(snapshot)) pendingSnapshot = null
          else navigateToTarget()
        }
      })
    } else if (iframeSrcRef.current !== targetUrl) {
      navigateToTarget()
    } else if (target) {
      try { target.postMessage({ type: 'fx0-preview-status', protocol: PREVIEW_PROTOCOL }, window.location.origin) } catch { /* ignore */ }
    }
    return () => {
      disposed = true
      controller.abort()
      clearTimeout(timer)
      clearReplaceTimer()
      if (blurTimer) clearTimeout(blurTimer)
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
      window.removeEventListener('message', onMessage)
      window.removeEventListener('blur', onBlur)
    }
  }, [cid, sessionId, revision, accessAllowed])

  if (!accessAllowed || !iframeSrc) return null
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden opacity-0">
      <iframe
        ref={frame}
        src={iframeSrc}
        referrerPolicy="no-referrer"
        tabIndex={-1}
        title="Design screenshot"
        style={{ ...CAPTURE_VIEWPORT, ...(lastWidthRef.current ? { width: lastWidthRef.current } : {}), border: 0 }}
      />
    </div>
  )
})
