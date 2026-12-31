import assert from 'node:assert/strict'
import test from 'node:test'
import { captureTrace, captureWidth, isCaptureMimeType } from '../lib/capture-protocol.ts'
import { signCaptureToken, verifyCaptureToken } from '../lib/capture-token.ts'
import { DESIGN_CAPTURE_RELAY, designCaptureScript, designCaptureStub } from '../lib/design-capture.ts'
import { designCaptureShellHtml } from '../lib/design-artifact.ts'
import { clearLocalSpeculativeCaptures, getLocalSpeculativeCapture, invalidateLocalSpeculativeCapture, putLocalSpeculativeCapture } from '../lib/speculative-capture.ts'

test('a capture width is rounded into range, and anything but a number asks for none', () => {
  assert.deepEqual([1440, 1440.4, 100, 5000].map(captureWidth), [1440, 1440, 320, 1920])
  assert.deepEqual([undefined, null, '1440', Number.NaN, Infinity].map(captureWidth), [undefined, undefined, undefined, undefined, undefined])
})

test('a capture trace splits the call into parts, and its network total survives a clock offset', () => {
  // The tab's clock runs 40 ms ahead of the servers'.
  const skew = 40
  const server = { totalMs: 700, setupMs: 9, emitMs: 6, emittedAt: 1_000_000, receivedAt: 1_000_685 }
  const shot = {
    path: 'preview', receivedAt: 1_000_150 + skew, sentAt: 1_000_520 + skew, previewWaitMs: 300, roundTripMs: 70,
    frame: { fontsMs: 1, libraryMs: 25, encodeMs: 30 }, arrivedAt: 1_000_670, authMs: 3, readMs: 1, storingAt: 1_000_675,
  }
  const trace = captureTrace(server, shot)
  assert.deepEqual(trace, {
    path: 'preview', totalMs: 700, setupMs: 9, emitMs: 6,
    deliveryMs: 150 + skew, previewWaitMs: 300, messagingMs: 14, fontsMs: 1, libraryMs: 25, encodeMs: 30,
    uploadMs: 150 - skew, networkMs: 300, authMs: 3, readMs: 1, storeAndWakeMs: 10,
  })
})

test("a capture trace without the frame's timing counts the whole round trip as messaging", () => {
  const trace = captureTrace(
    { totalMs: 100, setupMs: 1, emitMs: 1, emittedAt: 0, receivedAt: 100 },
    { path: 'hidden', receivedAt: 10, sentAt: 60, previewWaitMs: 20, roundTripMs: 30, frame: null, arrivedAt: 80, authMs: 2, readMs: 0, storingAt: 90 },
  )
  assert.equal(trace.messagingMs, 30)
  assert.equal(trace.fontsMs, null)
  assert.equal(trace.path, 'hidden')
})

test('isCaptureMimeType allows only raster image types and captureTrace forwards bailout', () => {
  assert.equal(isCaptureMimeType('image/webp'), true)
  assert.equal(isCaptureMimeType('image/png'), true)
  assert.equal(isCaptureMimeType('image/jpeg'), true)
  assert.equal(isCaptureMimeType('text/html'), false)
  assert.equal(isCaptureMimeType('image/svg+xml'), false)
  assert.equal(isCaptureMimeType(''), false)
  assert.equal(isCaptureMimeType(null), false)
  const trace = captureTrace(
    { totalMs: 100, setupMs: 1, emitMs: 1, emittedAt: 0, receivedAt: 100 },
    { path: 'hidden', receivedAt: 10, sentAt: 60, previewWaitMs: 20, roundTripMs: 30, frame: { fontsMs: 0, libraryMs: 10, encodeMs: 5, bailout: 'running-animation' }, arrivedAt: 80, authMs: 2, readMs: 0, storingAt: 90 },
  )
  assert.equal(trace.bailout, 'running-animation')
})

test('capture capability tokens bind kind, session, scope and expiry with HMAC', (t) => {
  const prev = process.env.SESSION_SECRET
  process.env.SESSION_SECRET = 's'.repeat(40)
  t.after(() => { if (prev === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prev })
  const tok = signCaptureToken('sess-1', 'cid-1', 'capture', 5_000)
  assert.ok(tok)
  assert.equal(verifyCaptureToken(tok, 'sess-1', 'cid-1', 'capture'), true)
  assert.equal(verifyCaptureToken(tok, 'sess-2', 'cid-1', 'capture'), false)
  assert.equal(verifyCaptureToken(tok, 'sess-1', 'cid-2', 'capture'), false)
  assert.equal(verifyCaptureToken(tok, 'sess-1', 'cid-1', 'spec'), false)
  assert.equal(verifyCaptureToken(`${tok}x`, 'sess-1', 'cid-1', 'capture'), false)
  const expired = signCaptureToken('sess-1', 'cid-1', 'capture', -10)
  assert.equal(verifyCaptureToken(expired, 'sess-1', 'cid-1', 'capture'), false)
})

test('designCaptureStub omits the ~95 KB capture library bundled into designCaptureScript', () => {
  const stub = designCaptureStub('tok')
  const full = designCaptureScript('tok')
  assert.ok(stub.length < 10_000, `stub was ${stub.length} bytes`)
  assert.ok(full.length - stub.length > 80_000, `expected >80 KB saved, got ${full.length - stub.length}`)
  assert.ok(!stub.includes('preserveStylesheets'), 'stub uses the standard pipeline so <canvas> tag selectors stay intact')
})

test('designCaptureShellHtml emits a content-free wrapper that signals fx0-shell-ready without booting a child', () => {
  const html = designCaptureShellHtml({ relay: DESIGN_CAPTURE_RELAY, script: designCaptureStub })
  assert.ok(html.startsWith('<!doctype html>'))
  assert.ok(html.includes('fx0-shell-ready'))
  assert.ok(html.includes('"sessionId":""'))
  assert.ok(html.length < 60_000, `shell was ${html.length} bytes`)
})

test('speculative capture LRU matches exact/±1px/auto widths, expires stale shots, and invalidates by revision', (t) => {
  clearLocalSpeculativeCaptures()
  t.after(clearLocalSpeculativeCaptures)
  const now = Date.now()
  putLocalSpeculativeCapture('s1', 2, false, 960, { images: [{ mimeType: 'image/webp', data: 'AA' }], width: 960, height: 600, capturedAt: now })
  assert.equal(getLocalSpeculativeCapture('s1', 2, false, 960)?.width, 960)
  assert.equal(getLocalSpeculativeCapture('s1', 2, false, 961)?.width, 960)
  assert.equal(getLocalSpeculativeCapture('s1', 2, false, 1440), null)
  assert.equal(getLocalSpeculativeCapture('s1', 2, false, undefined)?.width, 960)
  assert.equal(getLocalSpeculativeCapture('s1', 2, true, undefined), null)
  putLocalSpeculativeCapture('s1', 3, false, 800, { images: [{ mimeType: 'image/webp', data: 'BB' }], width: 800, height: 600, capturedAt: now - 20_000 })
  assert.equal(getLocalSpeculativeCapture('s1', 3, false, 800), null, 'stale shots beyond 10s are rejected')
  assert.deepEqual(invalidateLocalSpeculativeCapture('s1', 2), [960])
  assert.equal(getLocalSpeculativeCapture('s1', 2, false, undefined), null)
  // At most 4 entries are retained per session in the local LRU.
  for (let i = 1; i <= 6; i++) {
    putLocalSpeculativeCapture('s2', 1, false, 500 + i * 10, { images: [{ mimeType: 'image/webp', data: 'AA' }], width: 500 + i * 10, height: 400, capturedAt: now + i })
  }
  assert.equal(getLocalSpeculativeCapture('s2', 1, false, 510), null)
  assert.equal(getLocalSpeculativeCapture('s2', 1, false, 520), null)
  assert.equal(getLocalSpeculativeCapture('s2', 1, false, 530)?.width, 530)
  assert.equal(getLocalSpeculativeCapture('s2', 1, false, 560)?.width, 560)
})
