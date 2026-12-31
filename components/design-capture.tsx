'use client'

import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  CAPTURE_FAILURES,
  CAPTURE_PAINT_MS,
  CAPTURE_REPLY,
  CAPTURE_REQUEST,
  CAPTURE_TIMING_HEADER,
  CAPTURE_TAB_MS,
  CAPTURE_VIEWPORT,
  MAX_CAPTURE_BYTES,
  MAX_CAPTURE_TILES,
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

/** Fetches the immutable fast-html-to-image IIFE once per page on the first capture. */
export function loadCaptureRuntime(): Promise<string | null> {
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
      if (Array.isArray(blobs) && blobs.every((blob) => blob instanceof Blob)) done(event.data as CaptureReply)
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
  const { fontsMs, libraryMs, encodeMs, phases: rawPhases } = reply.timing ?? {}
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
  const frame = [fontsMs, libraryMs, encodeMs].every(Number.isFinite)
    ? { fontsMs, libraryMs, encodeMs, ...(phases ? { phases } : {}) } as FrameTiming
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

// Persistent warm hidden iframe: stays mounted across consecutive requests for the same
// session/revision so changing width (e.g. 1440 -> 390) resizes and captures without
// reloading /api/artifact-frame. Kept inside the viewport (opacity 0, -z-10) because
// Chrome stops rendering off-viewport cross-origin frames.
export default function DesignCapture({
  request,
  accessAllowed = true,
  onDone,
}: {
  request: CaptureRequest
  accessAllowed?: boolean
  onDone: (cid: string) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const latest = useRef({ request, onDone })
  latest.current = { request, onDone }
  const { cid, sessionId, revision } = request
  const src = `/api/artifact-frame?session=${encodeURIComponent(sessionId)}&v=${revision}`
  const paintedSrcRef = useRef<string | null>(null)

  useEffect(() => {
    if (paintedSrcRef.current !== src) paintedSrcRef.current = null
  }, [src])

  useLayoutEffect(() => {
    if (!accessAllowed) {
      void reportCaptureFailure(latest.current.request, 'not-painted').finally(() => latest.current.onDone(cid))
      return
    }
    let started = false
    let disposed = false
    let blurTimer: ReturnType<typeof setTimeout> | null = null
    let raf1 = 0
    let raf2 = 0
    const controller = new AbortController()
    const runCapture = (target: Window) => {
      if (started || disposed) return
      started = true
      clearTimeout(timer)
      const askedAt = Date.now()
      void captureFrame(target, cid, latest.current.request.full, controller.signal)
        .then((reply) => {
          if (disposed) return
          return sendCapture(latest.current.request, reply, { path: 'hidden', askedAt })
        })
        .finally(() => {
          if (!disposed) latest.current.onDone(cid)
        })
    }
    const fail = (reason: CaptureFailure) => {
      if (started || disposed) return
      started = true
      clearTimeout(timer)
      void reportCaptureFailure(latest.current.request, reason).finally(() => {
        if (!disposed) latest.current.onDone(cid)
      })
    }
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow
      if (started || !target || event.source !== target || event.origin !== window.location.origin) return
      if (event.data?.type === 'fx0-artifact-painted') {
        paintedSrcRef.current = src
        runCapture(target)
      } else if (event.data?.type === 'fx0-preview-error' && event.data?.protocol === PREVIEW_PROTOCOL) {
        paintedSrcRef.current = null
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
    if (target) {
      if (paintedSrcRef.current === src) {
        // Reuse the already-painted iframe after waiting two frames for any width resize.
        raf1 = requestAnimationFrame(() => {
          raf2 = requestAnimationFrame(() => {
            const currentTarget = frame.current?.contentWindow
            if (currentTarget) runCapture(currentTarget)
          })
        })
      } else {
        try { target.postMessage({ type: 'fx0-preview-status', protocol: PREVIEW_PROTOCOL }, window.location.origin) } catch { /* ignore */ }
      }
    }
    return () => {
      disposed = true
      controller.abort()
      clearTimeout(timer)
      if (blurTimer) clearTimeout(blurTimer)
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
      window.removeEventListener('message', onMessage)
      window.removeEventListener('blur', onBlur)
    }
  }, [cid, src, accessAllowed])

  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden opacity-0">
      <iframe
        ref={frame}
        src={src}
        referrerPolicy="no-referrer"
        tabIndex={-1}
        title="Design screenshot"
        style={{ ...CAPTURE_VIEWPORT, ...(request.width ? { width: request.width } : {}), border: 0 }}
      />
    </div>
  )
}
