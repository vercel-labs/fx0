import { after } from 'next/server'
// @ts-expect-error Node strip-types tests require the source extension.
import { AuthError, validSessionId } from '../../../lib/accounts.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { assertSameOrigin } from '../../../lib/auth-protocol.ts'
import { CAPTURE_BAILOUT, CAPTURE_FAILURES, CAPTURE_MIME_TYPES, CAPTURE_TIMING_HEADER, MAX_CAPTURE_BYTES, MAX_CAPTURE_TILES, type CaptureFailure, type FrameTiming, type ShotTiming } from '../../../lib/capture-protocol'
// @ts-expect-error Node strip-types tests require the source extension.
import { verifyCaptureToken } from '../../../lib/capture-token.ts'
import { imageDimensions, sniffImageType } from '../../../lib/image-sniff'
import { acknowledgeCapture, answerCapture, deleteSpeculativeCaptureRedis, writeSpeculativeCaptureRedis } from '../../../lib/journal'
import { withSessionRoute } from '../../../lib/route-auth'
import { INSTANCE, log } from '../../../lib/session'
// @ts-expect-error Node strip-types tests require the source extension.
import { invalidateLocalSpeculativeCapture, putLocalSpeculativeCapture } from '../../../lib/speculative-capture.ts'

// Match /api/prompt so this route can share its function's warm instances.
// The platform still decides which instance handles each request.
export const maxDuration = 800

const CAPTURE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CAPTURE_TYPES = CAPTURE_MIME_TYPES
const MAX_SIDE = 16384

type TabTiming = Pick<ShotTiming, 'path' | 'receivedAt' | 'sentAt' | 'previewWaitMs' | 'roundTripMs' | 'frame'>

const PHASE_KEY = /^[a-zA-Z0-9_]{1,32}$/

function framePhases(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  let count = 0
  for (const [key, val] of Object.entries(raw)) {
    if (count >= 16) break
    if (PHASE_KEY.test(key) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[key] = Math.round(val)
      count++
    }
  }
  return count > 0 ? out : undefined
}

// The tab's part of the trace. It only labels the photo, so anything malformed is dropped.
function tabTiming(header: string | null): TabTiming | null {
  try {
    const value = JSON.parse(header ?? 'null')
    const number = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : null)
    const [receivedAt, sentAt, previewWaitMs, roundTripMs] = [value?.receivedAt, value?.sentAt, value?.previewWaitMs, value?.roundTripMs].map(number)
    if (receivedAt === null || sentAt === null || previewWaitMs === null || roundTripMs === null) return null
    const frameParts = [value.frame?.fontsMs, value.frame?.libraryMs, value.frame?.encodeMs].map(number)
    const phases = framePhases(value.frame?.phases)
    const bailout = typeof value.frame?.bailout === 'string' && CAPTURE_BAILOUT.test(value.frame.bailout) ? value.frame.bailout : undefined
    const frame: FrameTiming | null = frameParts.every((n) => n !== null)
      ? { fontsMs: frameParts[0]!, libraryMs: frameParts[1]!, encodeMs: frameParts[2]!, ...(phases ? { phases } : {}), ...(bailout ? { bailout } : {}) }
      : null
    return { path: value.path === 'hidden' ? 'hidden' : 'preview', receivedAt, sentAt, previewWaitMs, roundTripMs, frame }
  } catch {
    return null
  }
}

type CaptureRouteTiming = { authMs?: number; readMs?: number; storeMs?: number }

async function parseUploadedImages(request: Request): Promise<
  | { ok: true; images: { mimeType: string; data: string }[]; bytes: number }
  | { ok: false; status: number; error: string; reason: CaptureFailure }
> {
  const length = Number(request.headers.get('content-length'))
  if (!(length > 0)) return { ok: false, status: 411, error: 'length required', reason: 'refused' }
  if (length > MAX_CAPTURE_BYTES + 4096) return { ok: false, status: 413, error: 'capture too large', reason: 'too-large' }
  let files: File[]
  try {
    files = (await request.formData()).getAll('image').filter((entry): entry is File => entry instanceof File)
  } catch {
    return { ok: false, status: 400, error: 'invalid capture', reason: 'refused' }
  }
  if (!files.length || files.length > MAX_CAPTURE_TILES) return { ok: false, status: 400, error: 'invalid capture', reason: 'refused' }
  const bytes = files.reduce((sum, file) => sum + file.size, 0)
  if (bytes > MAX_CAPTURE_BYTES) return { ok: false, status: 413, error: 'capture too large', reason: 'too-large' }
  const images: { mimeType: string; data: string }[] = []
  for (const file of files) {
    if (!CAPTURE_TYPES.has(file.type)) {
      return { ok: false, status: 415, error: 'capture is not an image', reason: 'refused' }
    }
    const raw = new Uint8Array(await file.arrayBuffer())
    const mimeType = sniffImageType(raw)
    const dimensions = mimeType && mimeType === file.type && CAPTURE_TYPES.has(mimeType) ? imageDimensions(raw, mimeType) : null
    if (!mimeType || !dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > MAX_SIDE || dimensions.height > MAX_SIDE) {
      return { ok: false, status: 415, error: 'capture is not an image', reason: 'refused' }
    }
    images.push({ mimeType, data: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64') })
  }
  return { ok: true, images, bytes }
}

async function handleSpeculativeCapture(
  request: Request,
  sessionId: string,
  params: URLSearchParams,
  arrived: number,
  metrics: CaptureRouteTiming,
): Promise<Response> {
  metrics.authMs = performance.now() - arrived
  const revision = Number(params.get('rev'))
  if (!Number.isSafeInteger(revision) || revision <= 0) return Response.json({ error: 'invalid revision' }, { status: 400 })
  if (params.get('invalidate') === '1') {
    invalidateLocalSpeculativeCapture(sessionId, revision)
    after(() => deleteSpeculativeCaptureRedis(sessionId).catch(() => {}))
    metrics.storeMs = 0
    return Response.json({ ok: true })
  }
  const reading = performance.now()
  const parsed = await parseUploadedImages(request)
  metrics.readMs = performance.now() - reading
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status })
  const size = (name: string) => { const n = Number(params.get(name)); return Number.isInteger(n) && n > 0 && n <= MAX_SIDE ? n : undefined }
  const full = params.get('full') === '1'
  const width = size('w')
  const height = size('h')
  const shot = {
    images: parsed.images,
    width,
    height,
    truncated: params.get('truncated') === '1',
    capturedAt: Date.now(),
  }
  const storing = performance.now()
  putLocalSpeculativeCapture(sessionId, revision, full, width, shot)
  metrics.storeMs = performance.now() - storing
  // Persist to Redis asynchronously for cross-instance hits without blocking the response.
  after(() => writeSpeculativeCaptureRedis(sessionId, revision, full, width, shot).catch(() => {}))
  log(sessionId, 'capture:spec:stored', { revision, full, width, bytes: parsed.bytes })
  return Response.json({ ok: true, speculative: true })
}

// A tab's reply for screenshot_design (lib/capture-protocol.ts): optional delayed `?ack=1`,
// then either `?failed=<reason>` or the photo itself, one image or a full page's
// tiles, as multipart form data. Every reply counts only for the capture the tool call is
// waiting on; `ok: false` tells the tab it is no longer open.
async function handleCapture(
  request: Request,
  sessionId: string,
  params: URLSearchParams,
  arrivedAt: number,
  arrived: number,
  metrics: CaptureRouteTiming,
): Promise<Response> {
  const authMs = metrics.authMs = performance.now() - arrived
  const cid = params.get('cid') ?? ''
  if (!CAPTURE_ID.test(cid)) return Response.json({ error: 'invalid capture' }, { status: 400 })
  if (params.get('ack') === '1') {
    const storing = performance.now()
    const ok = await acknowledgeCapture(sessionId, cid)
    metrics.storeMs = performance.now() - storing
    return Response.json({ ok })
  }
  const failed = params.get('failed')
  if (failed !== null) {
    if (!Object.hasOwn(CAPTURE_FAILURES, failed)) return Response.json({ error: 'invalid capture' }, { status: 400 })
    const storing = performance.now()
    const accepted = await answerCapture(sessionId, cid, { kind: 'failed', reason: failed as CaptureFailure })
    metrics.storeMs = performance.now() - storing
    log(sessionId, 'capture:failed', { reason: failed, accepted })
    return Response.json({ ok: accepted })
  }
  // A refused photo still answers the capture, so the call stops waiting and says why.
  const refuse = async (status: number, error: string, reason: CaptureFailure) => {
    const storing = performance.now()
    const accepted = await answerCapture(sessionId, cid, { kind: 'failed', reason })
    metrics.storeMs = performance.now() - storing
    log(sessionId, 'capture:refused', { status, reason, accepted })
    return Response.json({ error }, { status })
  }
  const reading = performance.now()
  const parsed = await parseUploadedImages(request)
  if (!parsed.ok) return refuse(parsed.status, parsed.error, parsed.reason)
  const { images, bytes } = parsed
  const readMs = metrics.readMs = performance.now() - reading
  // The viewport the tab photographed only labels the photo for the model.
  const size = (name: string) => { const n = Number(params.get(name)); return Number.isInteger(n) && n > 0 && n <= MAX_SIDE ? n : undefined }
  const tab = tabTiming(request.headers.get(CAPTURE_TIMING_HEADER))
  // The timing travels with the photo, so the waiting tool call can log the whole trace.
  const submitting = performance.now()
  const timing: ShotTiming | undefined = tab ? { ...tab, arrivedAt, authMs, readMs, storingAt: Date.now() } : undefined
  const accepted = await answerCapture(sessionId, cid, {
    kind: 'shot', shot: { images, width: size('w'), height: size('h'), truncated: params.get('truncated') === '1', timing },
  })
  metrics.storeMs = performance.now() - submitting
  // Not accepted: the call stopped waiting (closed by a timeout, a cancel or an earlier answer).
  log(sessionId, accepted ? 'capture:accepted' : 'capture:closed', { images: images.length, bytes, submitMs: Math.round(metrics.storeMs) })
  return Response.json({ ok: accepted })
}

export async function POST(request: Request): Promise<Response> {
  const started = performance.now()
  const arrivedAt = Date.now()
  const metrics: CaptureRouteTiming = {}
  const params = new URL(request.url).searchParams
  const cap = params.get('cap')
  const sessionId = params.get('session') ?? ''
  const isSpec = params.get('spec') === '1'
  const rev = params.get('rev') ?? ''
  const cid = params.get('cid') ?? ''
  const tokenValid = !!(
    cap &&
    validSessionId(sessionId) &&
    (isSpec
      ? /^\d+$/.test(rev) && verifyCaptureToken(cap, sessionId, rev, 'spec')
      : CAPTURE_ID.test(cid) && verifyCaptureToken(cap, sessionId, cid, 'capture'))
  )
  let response: Response
  if (tokenValid) {
    try {
      assertSameOrigin(request)
      response = isSpec
        ? await handleSpeculativeCapture(request, sessionId, params, started, metrics)
        : await handleCapture(request, sessionId, params, arrivedAt, started, metrics)
      response.headers.set('cache-control', 'private, no-store')
    } catch (error) {
      response = Response.json({ error: error instanceof AuthError ? error.message : 'Request failed' }, {
        status: error instanceof AuthError ? error.status : 503,
        headers: { 'cache-control': 'private, no-store' },
      })
    }
  } else if (isSpec) {
    // Speculative writes/invalidations strictly require a server-issued 'spec' token so a
    // client cannot invent arbitrary revisions via the session-cookie fallback.
    response = Response.json({ error: 'invalid capture token' }, {
      status: 403,
      headers: { 'cache-control': 'private, no-store' },
    })
  } else {
    response = await withSessionRoute((req, { id }) =>
      handleCapture(req, id, params, arrivedAt, started, metrics),
    { skipRefresh: true })(request)
  }
  // Emit instance/timing diagnostics only on authenticated 2xx responses so unauthenticated
  // or rejected probes cannot use them as a warmth or timing oracle.
  if (metrics.authMs !== undefined && response.status >= 200 && response.status < 300) {
    const timings = { route: performance.now() - started, ...metrics }
    response.headers.set('server-timing', Object.entries(timings)
      .filter(([, value]) => Number.isFinite(value))
      .map(([name, value]) => `${name};dur=${value!.toFixed(2)}`).join(', '))
    response.headers.set('x-fx0-instance', INSTANCE)
  }
  return response
}
