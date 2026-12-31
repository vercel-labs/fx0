import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import babel from 'next/dist/compiled/babel/core.js'
import presetReact from 'next/dist/compiled/babel/preset-react.js'
import presetTypescript from 'next/dist/compiled/babel/preset-typescript.js'
import { captureTrace, captureWidth, isCaptureMimeType } from '../lib/capture-protocol.ts'
import { signCaptureToken, verifyCaptureToken } from '../lib/capture-token.ts'
import { DESIGN_CAPTURE_RELAY, designCaptureScript, designCaptureStub } from '../lib/design-capture.ts'
import { DESIGN_FRAME_CSP, designCaptureShellHtml, designFrameHtml, MAX_DESIGN_ARTIFACT_BYTES } from '../lib/design-artifact.ts'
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

function runWrapper(html, { origin = 'https://fx0.example' } = {}) {
  const listeners = new Map()
  const parentMessages = []
  const childMessages = []
  const blobs = []
  let now = 0
  let interval = null
  let loads = 0
  let uuidSeq = 0
  let encodeCalls = 0
  const parent = { postMessage: (data, targetOrigin) => parentMessages.push({ data, targetOrigin }) }
  const childWin = { postMessage: (data, targetOrigin) => childMessages.push({ data, targetOrigin }) }
  const frame = {
    contentWindow: null,
    isConnected: false,
    setAttribute() {},
    addEventListener() {},
    set src(value) { loads++; frame._src = value },
    get src() { return frame._src },
  }
  const document = {
    visibilityState: 'visible',
    createElement: () => frame,
    querySelector: () => ({ append() { frame.isConnected = true } }),
    addEventListener() {},
  }
  class CountingTextEncoder {
    encode(input) {
      encodeCalls++
      return new TextEncoder().encode(input)
    }
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  runInNewContext(script, {
    document,
    parent,
    location: { origin, href: `${origin}/api/capture-shell` },
    navigator: { userActivation: { isActive: true } },
    crypto: { randomUUID: () => `uuid-${++uuidSeq}` },
    TextEncoder: CountingTextEncoder,
    Date: Object.assign(() => {}, { now: () => now }),
    Blob,
    URL: Object.assign((u, b) => new URL(u, b), {
      createObjectURL: (blob) => { blobs.push(blob); return `blob:${blobs.length}` },
      revokeObjectURL() {},
    }),
    AbortController,
    addEventListener: (type, fn) => {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    setInterval: (fn) => { interval = fn; return 1 },
    setTimeout: () => 1,
    clearTimeout() {},
  })
  const emit = (type, event = {}) => { for (const fn of listeners.get(type) ?? []) fn(event) }
  return {
    parent, childWin, frame, parentMessages, childMessages, blobs,
    get loads() { return loads },
    get encodeCalls() { return encodeCalls },
    resetEncodeCalls() { encodeCalls = 0 },
    emit,
    tick(ms = 500) { now += ms; interval?.() },
    fromParent(data, msgOrigin = origin) { emit('message', { source: parent, origin: msgOrigin, data }) },
    fromChild(data, source = frame.contentWindow) { emit('message', { source, origin: 'null', data }) },
  }
}

const VALID_HTML = '<!doctype html><html><head></head><body><p>ok</p></body></html>'

test('capture shell starts with null token, blocks forged child messages, and enforces shell invariants', async () => {
  const html = designCaptureShellHtml({ relay: DESIGN_CAPTURE_RELAY, script: designCaptureStub })
  const env = runWrapper(html)
  assert.equal(env.loads, 0)
  assert.equal(env.parentMessages.length, 0)

  // Before load, fx0-preview-status must not emit fx0-shell-ready.
  env.fromParent({ type: 'fx0-preview-status', protocol: 1 })
  assert.equal(env.parentMessages.length, 0)

  env.emit('load')
  assert.deepEqual(env.parentMessages.map((m) => m.data.type), ['fx0-shell-ready'])
  env.parentMessages.length = 0

  // Forged messages before replace (null contentWindow/token or static 'shell' token) are ignored.
  for (const [source, token] of [[null, null], [null, 'shell'], [env.childWin, 'shell'], [env.childWin, null]]) {
    env.fromChild({ type: 'painted', token }, source)
    env.fromChild({ type: 'open', token, url: 'https://evil.example' }, source)
    env.fromChild({ type: 'captured', token, cid: 'c1', blobs: [] }, source)
  }
  assert.equal(env.parentMessages.length, 0)

  // Even if contentWindow is attached, token is still null so 'shell' and null fail.
  env.frame.contentWindow = env.childWin
  env.fromChild({ type: 'painted', token: 'shell' })
  env.fromChild({ type: 'painted', token: null })
  env.fromChild({ type: 'captured', token: 'shell', cid: 'c1', blobs: [] })
  assert.equal(env.parentMessages.length, 0)

  // Invalid sessionIds are rejected by replaceSessionOk.
  for (const sessionId of ['', 'UPPER', '../bad', 'a_b', 'a'.repeat(41), null, 123]) {
    env.fromParent({ type: 'fx0-preview-replace', protocol: 1, sessionId, revision: 1, sourceHtml: VALID_HTML, renderHtml: VALID_HTML })
  }
  assert.equal(env.loads, 0)

  // Oversized sourceHtml.length is rejected BEFORE invoking TextEncoder.encode.
  env.resetEncodeCalls()
  env.fromParent({
    type: 'fx0-preview-replace', protocol: 1, sessionId: 'sess-01', revision: 1,
    sourceHtml: 'x'.repeat(MAX_DESIGN_ARTIFACT_BYTES + 1), renderHtml: VALID_HTML,
  })
  assert.equal(env.loads, 0)
  assert.equal(env.encodeCalls, 0)

  // Trigger a capture hold before replace; restore() inside replace must reset holdUntil = 0.
  env.fromParent({ type: 'fx0-capture', cid: 'pre' })
  env.fromParent({
    type: 'fx0-preview-replace', protocol: 1, sessionId: 'sess-01', revision: 1,
    sourceHtml: VALID_HTML, renderHtml: VALID_HTML,
  })
  assert.equal(env.loads, 1)
  assert.equal(env.frame.isConnected, true)
  const loadsAfterReplace = env.loads
  for (let i = 0; i < 7; i++) env.tick(500)
  assert.equal(env.loads, loadsAfterReplace + 1, 'restore() resets holdUntil so watchdog stays active after replace')
  const activeToken = 'uuid-2'

  // Snapshot and open are disabled in shell mode even after replace.
  env.fromParent({ type: 'fx0-preview-snapshot', protocol: 1, requestId: 'req-1', revision: 1 })
  env.fromChild({ type: 'open', token: activeToken, url: 'https://example.com' })
  assert.equal(env.parentMessages.length, 0)

  // Stale/wrong tokens are ignored; current token relays painted and captured.
  env.fromChild({ type: 'painted', token: 'shell' })
  env.fromChild({ type: 'painted', token: 'uuid-1' })
  env.fromChild({ type: 'captured', token: 'shell', cid: 'c2', blobs: [] })
  assert.equal(env.parentMessages.length, 0)

  env.fromChild({ type: 'painted', token: activeToken })
  assert.equal(env.parentMessages.length, 1)
  assert.equal(env.parentMessages[0].data.type, 'fx0-artifact-painted')
  assert.equal(env.parentMessages[0].data.sessionId, 'sess-01')
  assert.equal(env.parentMessages[0].data.revision, 1)
  assert.equal(env.parentMessages[0].data.documentId, activeToken)

  const png = new Blob(['png'], { type: 'image/png' })
  env.fromChild({ type: 'captured', token: activeToken, cid: 'c3', blobs: [png], width: 100, height: 100 })
  assert.equal(env.parentMessages.length, 2)
  assert.equal(env.parentMessages[1].data.type, 'fx0-artifact-captured')
  assert.equal(env.parentMessages[1].data.cid, 'c3')
  assert.equal(env.parentMessages[1].data.blobs.length, 1)
})

test('non-shell preview wrapper still replies to fx0-preview-snapshot and relays open', async () => {
  const html = designFrameHtml('', 'init-tok', [], {
    protocol: 1, sessionId: 'sess-02', revision: 2, sourceHtml: VALID_HTML, renderHtml: VALID_HTML, images: [],
  }, { relay: DESIGN_CAPTURE_RELAY, script: designCaptureStub })
  const env = runWrapper(html)
  env.frame.contentWindow = env.childWin
  await new Promise(setImmediate)
  assert.equal(env.loads, 1)
  env.fromParent({ type: 'fx0-preview-snapshot', protocol: 1, requestId: 'snap-1', revision: 2 })
  assert.equal(env.parentMessages.length, 1)
  assert.equal(env.parentMessages[0].data.type, 'fx0-preview-snapshot-reply')
  assert.equal(env.parentMessages[0].data.sessionId, 'sess-02')
  env.fromChild({ type: 'open', token: 'uuid-1', url: 'https://example.com' })
  assert.equal(env.parentMessages.length, 2)
  assert.equal(env.parentMessages[1].data.type, 'fx0-artifact-open')
  assert.equal(env.parentMessages[1].data.url, 'https://example.com')
})

test('capture-shell route sets COOP, s-maxage, hashes CSP+Permissions-Policy into ETag, and checks RFC 9110 If-None-Match', async (t) => {
  const root = new URL('../', import.meta.url)
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith(root.href) && !context.parentURL.includes('/node_modules/')) {
        const resolved = new URL(specifier, context.parentURL)
        if (!/\.[cm]?[jt]sx?$/.test(resolved.pathname)) {
          return { url: `${resolved.href}.ts`, shortCircuit: true }
        }
      }
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { GET } = await import('../app/api/capture-shell/route.ts')
  const prevDeploy = process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  t.after(() => {
    if (prevDeploy === undefined) delete process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
    else process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID = prevDeploy
  })

  delete process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  const res = GET(new Request('https://fx0.example/api/capture-shell'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin')
  assert.equal(res.headers.get('content-security-policy'), DESIGN_FRAME_CSP)
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300, s-maxage=300, stale-while-revalidate=86400')
  const body = await res.text()
  const permissionsPolicy = res.headers.get('permissions-policy')
  const expectedEtag = `"${createHash('sha256').update(body).update('\0').update(DESIGN_FRAME_CSP).update('\0').update(permissionsPolicy).digest('base64url').slice(0, 16)}"`
  const htmlOnlyEtag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`
  assert.equal(res.headers.get('etag'), expectedEtag)
  assert.notEqual(expectedEtag, htmlOnlyEtag)

  // Immutable cache-control includes s-maxage=31536000 when deployment ID matches.
  process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID = 'dpl_123'
  const immutable = GET(new Request('https://fx0.example/api/capture-shell?v=dpl_123'))
  assert.equal(immutable.status, 200)
  assert.equal(immutable.headers.get('cache-control'), 'public, max-age=31536000, s-maxage=31536000, immutable')

  // Matching If-None-Match headers return 304.
  for (const header of [expectedEtag, `W/${expectedEtag}`, `"other", W/${expectedEtag}`, '*']) {
    const hit = GET(new Request('https://fx0.example/api/capture-shell?v=dpl_123', { headers: { 'if-none-match': header } }))
    assert.equal(hit.status, 304, header)
    assert.equal(hit.headers.get('etag'), expectedEtag)
    assert.equal(hit.headers.get('cache-control'), 'public, max-age=31536000, s-maxage=31536000, immutable')
  }
  // Substring, lowercase weak prefix, W/*, and unrelated tags return 200.
  for (const header of [`"prefix${expectedEtag}suffix"`, `w/${expectedEtag}`, 'W/*', '"other"', `"other", *`]) {
    const miss = GET(new Request('https://fx0.example/api/capture-shell', { headers: { 'if-none-match': header } }))
    assert.equal(miss.status, 200, header)
  }
})

let captureModuleSeq = 0
async function loadDesignCapture(t, fetchImpl) {
  const root = new URL('../', import.meta.url)
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'react') return { url: 'capture-test:react', shortCircuit: true }
      if (specifier === 'react/jsx-runtime') return { url: 'capture-test:jsx-runtime', shortCircuit: true }
      if (specifier === './auth-ui' && context.parentURL?.includes('design-capture.tsx')) {
        return { url: 'capture-test:auth-ui', shortCircuit: true }
      }
      if (specifier.startsWith('.') && context.parentURL?.startsWith(root.href) && !context.parentURL.includes('/node_modules/')) {
        const resolved = new URL(specifier, context.parentURL)
        if (!/\.[cm]?[jt]sx?$/.test(resolved.pathname)) {
          return { url: `${resolved.href}.ts`, shortCircuit: true }
        }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url === 'capture-test:react') {
        return {
          format: 'module', shortCircuit: true,
          source: `
            export const memo = (fn) => fn;
            export const useRef = (init) => globalThis.__dcReact.useRef(init);
            export const useState = (init) => globalThis.__dcReact.useState(init);
            export const useLayoutEffect = (fn, deps) => globalThis.__dcReact.useLayoutEffect(fn, deps);
          `,
        }
      }
      if (url === 'capture-test:jsx-runtime') {
        return {
          format: 'module', shortCircuit: true,
          source: `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
        }
      }
      if (url === 'capture-test:auth-ui') {
        return {
          format: 'module', shortCircuit: true,
          source: `export const fetchUi = (url, init) => globalThis.__dcFetchUi(url, init);`,
        }
      }
      if (url.startsWith(root.href) && new URL(url).pathname.endsWith('/components/design-capture.tsx')) {
        const code = babel.transformSync(readFileSync(new URL('../components/design-capture.tsx', import.meta.url), 'utf8'), {
          filename: 'design-capture.tsx', babelrc: false, configFile: false,
          presets: [presetTypescript, [presetReact, { runtime: 'automatic' }]],
        }).code
        return { format: 'module', shortCircuit: true, source: code }
      }
      return next(url, context)
    },
  })
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const origFetch = globalThis.fetch
  const origDeploy = process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  delete process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
  const winListeners = new Map()
  const fetchUiCalls = []
  globalThis.__dcFetchUi = async (url, init) => {
    fetchUiCalls.push({ url, init })
    return { ok: true, json: async () => ({ ok: true }) }
  }
  globalThis.fetch = fetchImpl
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'https://fx0.example' },
      addEventListener: (type, fn) => {
        const list = winListeners.get(type) ?? []
        list.push(fn)
        winListeners.set(type, list)
      },
      removeEventListener: (type, fn) => {
        const list = winListeners.get(type)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      },
    },
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { activeElement: null, body: {} },
  })
  t.after(() => {
    hooks.deregister()
    globalThis.fetch = origFetch
    if (origDeploy === undefined) delete process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID
    else process.env.NEXT_PUBLIC_VERCEL_DEPLOYMENT_ID = origDeploy
    delete globalThis.__dcFetchUi
    delete globalThis.__dcReact
    if (origWindow) Object.defineProperty(globalThis, 'window', origWindow)
    else delete globalThis.window
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument)
    else delete globalThis.document
  })
  const mod = await import(`../components/design-capture.tsx?test=${++captureModuleSeq}`)
  return {
    mod,
    fetchUiCalls,
    dispatch(type, event) { for (const fn of [...(winListeners.get(type) ?? [])]) fn(event) },
  }
}

test('loadCaptureRuntime retries shell prefetch on !response.ok and drains response.text() on ok', async (t) => {
  let shellCalls = 0
  let drained = 0
  let cancelled = 0
  const { mod } = await loadDesignCapture(t, async (url) => {
    if (String(url).startsWith('/api/capture-shell')) {
      shellCalls++
      if (shellCalls === 1) {
        return { ok: false, body: { cancel: async () => { cancelled++ } }, text: async () => { throw new Error('should not read') } }
      }
      return { ok: true, body: { cancel: async () => { cancelled++ } }, text: async () => { drained++; return '<!doctype html>' } }
    }
    return { ok: true, text: async () => '/*runtime*/' }
  })
  await mod.loadCaptureRuntime()
  await new Promise(setImmediate)
  assert.equal(shellCalls, 1)
  assert.equal(cancelled, 1)
  assert.equal(drained, 0)

  await mod.loadCaptureRuntime()
  await new Promise(setImmediate)
  assert.equal(shellCalls, 2)
  assert.equal(drained, 1)

  await mod.loadCaptureRuntime()
  await new Promise(setImmediate)
  assert.equal(shellCalls, 2, 'subsequent call does not refetch shell after successful drained prefetch')
})

test('DesignCapture enforces accessAllowed, URL matching, shell-ready idempotence, and strict painted payloads', async (t) => {
  const fetched = []
  const { mod, fetchUiCalls, dispatch } = await loadDesignCapture(t, async (url) => {
    fetched.push(String(url))
    return { ok: true, text: async () => '/*runtime*/' }
  })

  function mount(initialProps) {
    const refs = []
    const states = []
    let refIdx = 0
    let stateIdx = 0
    let pendingEffect = null
    let lastDeps = null
    let cleanup = null
    globalThis.__dcReact = {
      useRef(init) {
        const i = refIdx++
        if (!(i in refs)) refs[i] = { current: init }
        return refs[i]
      },
      useState(init) {
        const i = stateIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
      },
      useLayoutEffect(fn, deps) { pendingEffect = { fn, deps } },
    }
    const render = (props, frameEl) => {
      refIdx = 0
      stateIdx = 0
      pendingEffect = null
      if (refs[0] && frameEl !== undefined) refs[0].current = frameEl
      const tree = mod.default(props)
      if (frameEl !== undefined && refs[0]) refs[0].current = frameEl
      if (pendingEffect && (!lastDeps || pendingEffect.deps.some((d, i) => !Object.is(d, lastDeps[i])))) {
        cleanup?.()
        cleanup = pendingEffect.fn() ?? null
        lastDeps = pendingEffect.deps
      }
      return tree
    }
    const first = render(initialProps)
    return { render, first, refs, states, unmount: () => cleanup?.() }
  }

  // accessAllowed = false mounts with empty iframeSrc, renders null, does not prefetch, and reports failure.
  const doneBlocked = []
  const req1 = { cid: 'c1', sessionId: 'sess-1', revision: 1, receivedAt: 0 }
  const blocked = mount({ request: req1, accessAllowed: false, onDone: (cid) => doneBlocked.push(cid) })
  assert.equal(blocked.states[0], '')
  assert.equal(blocked.first, null)
  assert.equal(fetched.length, 0)
  assert.deepEqual(doneBlocked, ['c1'])
  assert.ok(fetchUiCalls.some((c) => c.url.includes('failed=not-painted')))
  blocked.unmount()

  // accessAllowed flipping true -> false with request=null still clears warm iframeSrc and refs.
  const warm = mount({ request: null, warmTarget: { sessionId: 'sess-1', revision: 1 }, accessAllowed: true, onDone: () => {} })
  assert.equal(warm.states[0], '/api/capture-shell')
  const hiddenTree = warm.render({ request: null, warmTarget: { sessionId: 'sess-1', revision: 1 }, accessAllowed: false, onDone: () => {} })
  assert.equal(hiddenTree, null)
  assert.equal(warm.states[0], '')
  warm.unmount()

  // Message checks: contentDocument.URL, fx0-shell-ready source/duplicate, and strict fx0-artifact-painted.
  const postedToFrame = []
  let frameUrl = 'https://fx0.example/api/capture-shell'
  let throwDoc = false
  const frameWin = { postMessage: (data) => postedToFrame.push(data) }
  const previewWin = {
    postMessage(data) {
      if (data.type === 'fx0-preview-snapshot') {
        queueMicrotask(() => dispatch('message', {
          origin: 'https://fx0.example',
          source: previewWin,
          data: {
            type: 'fx0-preview-snapshot-reply', protocol: 1, requestId: data.requestId,
            sessionId: 'sess-1', revision: 1, sourceHtml: VALID_HTML, renderHtml: VALID_HTML,
          },
        }))
      }
    },
  }
  const frameEl = {
    contentWindow: frameWin,
    get contentDocument() {
      if (throwDoc) throw new Error('SecurityError')
      return { URL: frameUrl }
    },
  }
  const props = {
    request: { cid: 'c2', sessionId: 'sess-1', revision: 1, receivedAt: 0 },
    getPreviewFrame: () => previewWin,
    accessAllowed: true,
    onDone: () => {},
  }
  const active = mount({ ...props, request: null })
  active.render(props, frameEl)
  assert.equal(active.states[0], '/api/capture-shell')
  // Wait for preview snapshot reply to populate pendingSnapshot.
  await new Promise(setImmediate)

  // Mismatched contentDocument.URL or SecurityError is ignored.
  frameUrl = 'https://fx0.example/other'
  dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: { type: 'fx0-shell-ready', protocol: 1 } })
  throwDoc = true
  dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: { type: 'fx0-shell-ready', protocol: 1 } })
  throwDoc = false
  assert.equal(postedToFrame.filter((m) => m.type === 'fx0-preview-replace').length, 0)

  // Matching URL delivers fx0-preview-replace once; duplicate fx0-shell-ready does not fall back to artifact-frame.
  frameUrl = 'https://fx0.example/api/capture-shell'
  dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: { type: 'fx0-shell-ready', protocol: 1 } })
  dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: { type: 'fx0-shell-ready', protocol: 1 } })
  assert.equal(postedToFrame.filter((m) => m.type === 'fx0-preview-replace').length, 1)
  assert.equal(active.states[0], '/api/capture-shell')

  // Painted with missing/empty/wrong sessionId or non-number revision is ignored.
  for (const bad of [
    { type: 'fx0-artifact-painted', revision: 1 },
    { type: 'fx0-artifact-painted', sessionId: '', revision: 1 },
    { type: 'fx0-artifact-painted', sessionId: 'other', revision: 1 },
    { type: 'fx0-artifact-painted', sessionId: 'sess-1', revision: '1' },
    { type: 'fx0-artifact-painted', sessionId: 'sess-1' },
  ]) {
    dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: bad })
  }
  await new Promise(setImmediate)
  assert.equal(postedToFrame.filter((m) => m.type === 'fx0-capture').length, 0)

  // Exact matching sessionId and numeric revision triggers capture.
  dispatch('message', { origin: 'https://fx0.example', source: frameWin, data: { type: 'fx0-artifact-painted', sessionId: 'sess-1', revision: 1 } })
  await new Promise(setImmediate)
  assert.equal(postedToFrame.filter((m) => m.type === 'fx0-capture').length, 1)
  active.unmount()

  // fx0-shell-ready is ignored when iframeSrc is not CAPTURE_SHELL_URL.
  const nonShellPosted = []
  const nonShellWin = { postMessage: (data) => nonShellPosted.push(data) }
  const nonShellEl = { contentWindow: nonShellWin, contentDocument: { URL: 'https://fx0.example/api/artifact-frame?session=sess-2&v=1' } }
  const nonShellProps = { request: { cid: 'c3', sessionId: 'sess-2', revision: 1, receivedAt: 0 }, accessAllowed: true, onDone: () => {} }
  const nonShell = mount({ ...nonShellProps, request: null })
  nonShell.render(nonShellProps, nonShellEl)
  assert.equal(nonShell.states[0], '/api/artifact-frame?session=sess-2&v=1')
  dispatch('message', { origin: 'https://fx0.example', source: nonShellWin, data: { type: 'fx0-shell-ready', protocol: 1 } })
  // shellReadyRef (index 4) remains false because iframeSrc !== CAPTURE_SHELL_URL.
  assert.equal(nonShell.refs[4].current, false)
  nonShell.unmount()
})
