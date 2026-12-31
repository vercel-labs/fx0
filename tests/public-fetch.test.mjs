import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns/promises'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import {
  clearPublicFetchCaches,
  fetchGoogleFontFile,
  fetchGoogleFontsStylesheet,
  fetchPublicImage,
  fetchPublicText,
  isPublicAddress,
  MAX_FETCH_BYTES,
  publicDestination,
} from '../lib/public-fetch.ts'
import { createTools } from '../lib/tools.ts'

test.beforeEach(clearPublicFetchCaches)

const publicIp = '93.184.216.34'
const lookup = async () => [{ address: publicIp, family: 4 }]

test('only public IPs are admitted, including alternate and IPv6 encodings', async () => {
  for (const ip of ['0.1.2.3', '10.0.0.1', '100.100.100.200', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.1.1.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '3fff::1']) {
    assert.equal(isPublicAddress(ip), false, ip)
  }
  for (const ip of [publicIp, '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip)
  for (const url of ['http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::1]/', 'http://localhost./', 'http://foo.local/', 'https://u:p@example.com', 'file:///tmp/test', 'ftp://example.com/']) {
    await assert.rejects(publicDestination(url, lookup), undefined, url)
  }
  // One private answer among public ones is enough to refuse the host.
  await assert.rejects(publicDestination('https://example.com', async () => [{ address: publicIp, family: 4 }, { address: '10.1.1.1', family: 4 }]))
  assert.equal((await publicDestination('https://example.com', lookup)).address.address, publicIp)
})

function transport(t, replies, resolve = lookup) {
  const requests = []
  t.mock.method(dns, 'lookup', resolve)
  t.mock.method(http, 'request', (url, options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => {
      const response = Readable.from(replies.shift().chunks, { objectMode: false })
      Object.assign(response, request.reply)
      callback(response)
    })
    request.reply = replies[0]
    requests.push({ url: url.href, options })
    return request
  })
  return requests
}

test('connections pin DNS, disable keep-alive for arbitrary origins, preserve Host, and validate every redirect before connecting', async (t) => {
  const requests = transport(t, [{ statusCode: 302, headers: { location: 'http://127.0.0.1/private' }, chunks: [] }])
  await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal))
  assert.equal(requests.length, 1)
  const { agent, lookup: pinnedLookup, headers, family, autoSelectFamily } = requests[0].options
  assert.equal(agent, false)
  assert.equal(family, 4)
  assert.equal(autoSelectFamily, false)
  assert.equal(headers['accept-encoding'], 'gzip')
  pinnedLookup('example.com', { all: true }, (error, addresses) => {
    assert.equal(error, null)
    assert.deepEqual(addresses, [{ address: publicIp, family: 4 }])
  })
  pinnedLookup('example.com', {}, (error, address, resolvedFamily) => {
    assert.equal(error, null)
    assert.equal(address, publicIp)
    assert.equal(resolvedFamily, 4)
  })
})

test('keep-alive pooling is restricted to Google Fonts origins, keys by pinned IP and SNI, and rejects unpinned/private connections', async (t) => {
  const secondIp = '93.184.216.35'
  const httpRequests = []
  t.mock.method(http, 'request', (url, options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => {
      callback(Object.assign(Readable.from([Buffer.from('ok')], { objectMode: false }), { statusCode: 200, headers: {} }))
    })
    httpRequests.push({ url: url.href, options })
    return request
  })
  const httpsRequests = []
  t.mock.method(https, 'request', (url, options, callback) => {
    const request = new EventEmitter()
    let pushed = false
    const response = new Readable({
      autoDestroy: false,
      read() {
        if (pushed) return
        pushed = true
        this.push(Buffer.from(url.hostname === 'fonts.gstatic.com' ? 'wOF2ok' : 'ok'))
        this.push(null)
      },
    })
    let destroyCalls = 0
    const origDestroy = response.destroy.bind(response)
    response.destroy = (...args) => { destroyCalls++; return origDestroy(...args) }
    const headers = url.hostname === 'fonts.googleapis.com' ? { 'content-type': 'text/css' }
      : url.hostname === 'fonts.gstatic.com' ? { 'content-type': 'font/woff2' }
        : {}
    Object.assign(response, { statusCode: 200, headers })
    request.end = () => queueMicrotask(() => callback(response))
    httpsRequests.push({ url: url.href, options, response, destroyCalls: () => destroyCalls })
    return request
  })
  let activeIp = publicIp
  t.mock.method(dns, 'lookup', async () => [{ address: activeIp, family: 4 }])

  // Arbitrary origins (HTTP/HTTPS text, HTTPS image, and even Google Fonts via generic fetchers) never pool keep-alive sockets.
  await fetchPublicText('http://example.com/1', new AbortController().signal)
  assert.equal(httpRequests[0].options.agent, false)
  await fetchPublicText('https://example.com/', new AbortController().signal)
  await fetchPublicText(`https://${publicIp}/`, new AbortController().signal)
  await fetchPublicImage('https://images.example.com/a.png', new AbortController().signal)
  await fetchPublicText('https://fonts.googleapis.com/css2?family=Inter', new AbortController().signal)
  assert.equal(httpsRequests[0].options.agent, false)
  assert.equal(httpsRequests[0].options.servername, 'example.com')
  assert.equal(httpsRequests[1].options.agent, false)
  assert.equal(httpsRequests[1].options.servername, undefined, 'IP literals must not set TLS SNI servername')
  assert.equal(httpsRequests[2].options.agent, false)
  assert.equal(httpsRequests[3].options.agent, false, 'generic fetchPublicText must not opt into keep-alive even for Google Fonts')

  // Trusted Google Fonts fetchers share the bounded PinnedHttpsAgent.
  await fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Inter', new AbortController().signal)
  await fetchGoogleFontFile('https://fonts.gstatic.com/s/inter.woff2', new AbortController().signal)
  const cssReq = httpsRequests[4]
  const fontReq = httpsRequests[5]
  assert.ok(cssReq.options.agent instanceof https.Agent)
  assert.equal(cssReq.options.agent, fontReq.options.agent)
  assert.equal(cssReq.options.agent.options.keepAlive, true)
  assert.equal(cssReq.options.agent.options.maxSockets, 16)
  assert.equal(cssReq.options.agent.options.maxTotalSockets, 32)
  assert.equal(cssReq.options.agent.options.maxFreeSockets, 8)
  assert.equal(cssReq.options.agent.options.timeout, 30_000)
  assert.equal(cssReq.destroyCalls(), 0, 'completed response does not call destroy() and preserves keep-alive socket')
  assert.equal(cssReq.response.destroyed, false)

  const keyA = cssReq.options.agent.getName({ ...cssReq.options, host: 'fonts.googleapis.com', port: 443 })
  const keyFont = fontReq.options.agent.getName({ ...fontReq.options, host: 'fonts.gstatic.com', port: 443 })
  assert.notEqual(keyA, keyFont)

  clearPublicFetchCaches()
  activeIp = secondIp
  await fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Roboto', new AbortController().signal)
  const cssReq2 = httpsRequests[6]
  const keyB = cssReq2.options.agent.getName({ ...cssReq2.options, host: 'fonts.googleapis.com', port: 443 })
  assert.notEqual(keyA, keyB, 'a changed resolved IP must never share a pooled socket key')

  assert.throws(() => cssReq.options.agent.getName({ host: 'fonts.googleapis.com', port: 443 }), /Non-public address/)
  assert.throws(() => cssReq.options.agent.createConnection({ host: '127.0.0.1', port: 443 }), /Non-public address/)
  assert.throws(() => cssReq.options.agent.createConnection({ ...cssReq.options, host: 'fonts.googleapis.com', port: 443, lookup: undefined }), /DNS lookup must be pinned/)
  assert.throws(() => cssReq.options.agent.createConnection({ ...cssReq.options, host: '127.0.0.1', port: 443 }), /Non-public address/)
})

test('public redirect chains succeed and loops stop after five hops', async (t) => {
  let requests = transport(t, [{ statusCode: 302, headers: { location: '/next' }, chunks: [] }, { statusCode: 200, headers: {}, chunks: [Buffer.from('hello')] }])
  assert.deepEqual(await fetchPublicText('http://example.com', new AbortController().signal), { status: 200, url: 'http://example.com/next', raw: 'hello', contentType: undefined })
  assert.equal(requests.length, 2)
  t.mock.restoreAll()
  requests = transport(t, Array.from({ length: 6 }, () => ({ statusCode: 302, headers: { location: '/loop' }, chunks: [] })))
  await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal), /Too many redirects/)
  assert.equal(requests.length, 6)
})

test('large advertised, chunked, truncated and unsupported compressed bodies are rejected before unbounded buffering', async (t) => {
  for (const reply of [
    { headers: { 'content-length': String(MAX_FETCH_BYTES + 1) }, chunks: [] },
    { headers: {}, chunks: [Buffer.alloc(MAX_FETCH_BYTES), Buffer.from('x')] },
    { headers: { 'content-encoding': 'gzip' }, chunks: [] },
    { headers: { 'content-encoding': 'deflate' }, chunks: [] },
    { headers: { 'content-encoding': 'gzip, gzip' }, chunks: [] },
  ]) {
    transport(t, [{ statusCode: 200, ...reply }])
    await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal))
    t.mock.restoreAll()
    clearPublicFetchCaches()
  }
})

test('gzip decompresses with dual cap, brotli is rejected, and corrupt gzip destroys the socket', async (t) => {
  const text = 'hello compressed world '.repeat(200)
  transport(t, [{ statusCode: 200, headers: { 'content-encoding': 'gzip' }, chunks: [gzipSync(Buffer.from(text))] }])
  const result = await fetchPublicText('http://example.com', new AbortController().signal)
  assert.equal(result.raw, text)
  t.mock.restoreAll()
  clearPublicFetchCaches()

  // Brotli is rejected to avoid WBITS=24 native RSS amplification.
  transport(t, [{ statusCode: 200, headers: { 'content-encoding': 'br' }, chunks: [brotliCompressSync(Buffer.from(text))] }])
  await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal), /Unsupported content encoding/)
  t.mock.restoreAll()
  clearPublicFetchCaches()

  // Decompression bomb: tiny gzip payload expanding past MAX_FETCH_BYTES.
  const zeros = Buffer.alloc(MAX_FETCH_BYTES + 2 * 1024 * 1024)
  const bomb = gzipSync(zeros)
  assert.ok(bomb.length < MAX_FETCH_BYTES, 'gzip fixture must fit compressed')
  transport(t, [{ statusCode: 200, headers: { 'content-encoding': 'gzip' }, chunks: [bomb] }])
  await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal), /Response too large/)
  t.mock.restoreAll()
  clearPublicFetchCaches()

  // Compressed stream larger than MAX_FETCH_BYTES without Content-Length is rejected too.
  transport(t, [{ statusCode: 200, headers: { 'content-encoding': 'gzip' }, chunks: [gzipSync(Buffer.from('ok')), Buffer.alloc(MAX_FETCH_BYTES + 1)] }])
  await assert.rejects(fetchPublicText('http://example.com', new AbortController().signal), /Response too large/)
  t.mock.restoreAll()
  clearPublicFetchCaches()

  // Corrupt gzip destroys both response and underlying socket so the socket cannot be returned to a pool.
  let socketDestroyed = 0
  let responseRef
  t.mock.method(dns, 'lookup', lookup)
  t.mock.method(https, 'request', (_url, _options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => {
      responseRef = Object.assign(Readable.from([Buffer.from('not-valid-gzip-data')], { objectMode: false }), {
        statusCode: 200,
        headers: { 'content-encoding': 'gzip', 'content-type': 'text/css' },
        socket: { destroy() { socketDestroyed++ } },
      })
      callback(responseRef)
    })
    return request
  })
  await assert.rejects(fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Corrupt', new AbortController().signal))
  assert.equal(responseRef.destroyed, true)
  assert.equal(socketDestroyed, 1)
})

test('status and content-type are checked before buffering response chunks', async (t) => {
  let reads = 0
  const unconsumed = (statusCode, headers) => {
    const response = new Readable({
      read() {
        reads++
        this.push(Buffer.from('should-not-be-read'))
        this.push(null)
      },
    })
    return Object.assign(response, { statusCode, headers })
  }
  t.mock.method(dns, 'lookup', lookup)
  let nextResponse
  t.mock.method(http, 'request', (_url, _options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => callback(nextResponse))
    return request
  })
  t.mock.method(https, 'request', (_url, _options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => callback(nextResponse))
    return request
  })

  nextResponse = unconsumed(200, { 'content-type': 'application/pdf', 'content-length': String(MAX_FETCH_BYTES * 10) })
  const binary = await fetchPublicText('http://example.com/doc.pdf', new AbortController().signal)
  assert.equal(binary.raw, '')
  assert.equal(binary.contentType, 'application/pdf')
  assert.equal(reads, 0)
  assert.equal(nextResponse.destroyed, true)

  nextResponse = unconsumed(404, {})
  await assert.rejects(fetchPublicImage('https://example.com/missing.png', new AbortController().signal), /Image request failed/)
  assert.equal(reads, 0)
  assert.equal(nextResponse.destroyed, true)

  nextResponse = unconsumed(500, { 'content-type': 'text/css' })
  await assert.rejects(fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Inter', new AbortController().signal), /Font request failed/)
  assert.equal(reads, 0)
  assert.equal(nextResponse.destroyed, true)

  nextResponse = unconsumed(200, { 'content-type': 'text/html' })
  await assert.rejects(fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Roboto', new AbortController().signal), /Font request failed/)
  assert.equal(reads, 0)
  assert.equal(nextResponse.destroyed, true)
})

test('DNS cache stores only validated public entries with bounded size and 30s TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  let calls = 0
  const reply = () => ({ statusCode: 200, headers: {}, chunks: [Buffer.from('ok')] })
  t.mock.method(dns, 'lookup', async (host) => {
    calls++
    if (host.startsWith('mixed')) return [{ address: publicIp, family: 4 }, { address: '10.0.0.1', family: 4 }]
    if (host.startsWith('priv')) return [{ address: '127.0.0.1', family: 4 }]
    return [{ address: publicIp, family: 4 }]
  })
  t.mock.method(http, 'request', (_url, _options, callback) => {
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => callback(Object.assign(Readable.from([Buffer.from('ok')], { objectMode: false }), reply())))
    return request
  })

  await fetchPublicText('http://cached.example/', new AbortController().signal)
  await fetchPublicText('http://cached.example/second', new AbortController().signal)
  assert.equal(calls, 1)

  t.mock.timers.tick(30_000)
  await fetchPublicText('http://cached.example/after-ttl', new AbortController().signal)
  assert.equal(calls, 2)

  // Private and mixed answers are never cached.
  await assert.rejects(fetchPublicText('http://priv.example/', new AbortController().signal))
  await assert.rejects(fetchPublicText('http://priv.example/', new AbortController().signal))
  await assert.rejects(fetchPublicText('http://mixed.example/', new AbortController().signal))
  await assert.rejects(fetchPublicText('http://mixed.example/', new AbortController().signal))
  assert.equal(calls, 6)

  // Bounded to 256 entries.
  clearPublicFetchCaches()
  calls = 0
  for (let i = 0; i < 260; i++) {
    await fetchPublicText(`http://h${i}.example/`, new AbortController().signal)
  }
  assert.equal(calls, 260)
  await fetchPublicText('http://h0.example/', new AbortController().signal)
  assert.equal(calls, 261, 'oldest entry evicted past 256')
})

test('negative cache throttles repeated failed font/image fetches with 15s TTL and 128 cap, skipping aborts and text', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  let httpsCalls = 0
  let httpCalls = 0
  let nextStatus = 404
  t.mock.method(dns, 'lookup', lookup)
  t.mock.method(https, 'request', (_url, _options, callback) => {
    httpsCalls++
    const status = nextStatus
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => {
      const body = status === 200 ? Buffer.from('wOF2ok') : Buffer.from('nope')
      callback(Object.assign(Readable.from([body], { objectMode: false }), { statusCode: status, headers: {} }))
    })
    return request
  })
  t.mock.method(http, 'request', (_url, _options, callback) => {
    httpCalls++
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => callback(Object.assign(Readable.from([], { objectMode: false }), { statusCode: 200, headers: { 'content-length': String(MAX_FETCH_BYTES + 1) } })))
    return request
  })

  await assert.rejects(fetchPublicImage('https://cdn.example/bad.png', new AbortController().signal), /Image request failed/)
  await assert.rejects(fetchPublicImage('https://cdn.example/bad.png', new AbortController().signal), /Image request failed/)
  assert.equal(httpsCalls, 1)

  // Expires after 15s.
  t.mock.timers.tick(15_000)
  nextStatus = 200
  const ok = await fetchGoogleFontFile('https://fonts.gstatic.com/s/ok.woff2', new AbortController().signal)
  assert.equal(ok.toString('latin1'), 'wOF2ok')
  await fetchPublicImage('https://cdn.example/bad.png', new AbortController().signal)
  assert.equal(httpsCalls, 3)

  // Aborted requests are never negatively cached.
  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await assert.rejects(fetchPublicImage('https://cdn.example/aborted.png', aborted.signal), /cancelled/)
  await fetchPublicImage('https://cdn.example/aborted.png', new AbortController().signal)
  assert.equal(httpsCalls, 4)

  // fetchPublicText is not negatively cached.
  await assert.rejects(fetchPublicText('http://example.com/big', new AbortController().signal), /Response too large/)
  await assert.rejects(fetchPublicText('http://example.com/big', new AbortController().signal), /Response too large/)
  assert.equal(httpCalls, 2)

  // Transient failures (500, 429, ECONNRESET) are never negatively cached.
  clearPublicFetchCaches()
  httpsCalls = 0
  for (const status of [500, 429]) {
    nextStatus = status
    await assert.rejects(fetchPublicImage(`https://cdn.example/transient-${status}.png`, new AbortController().signal), /Image request failed/)
    await assert.rejects(fetchPublicImage(`https://cdn.example/transient-${status}.png`, new AbortController().signal), /Image request failed/)
  }
  assert.equal(httpsCalls, 4)

  t.mock.restoreAll()
  clearPublicFetchCaches()
  t.mock.method(dns, 'lookup', lookup)
  let resetCalls = 0
  t.mock.method(https, 'request', (_url, _options, _callback) => {
    resetCalls++
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => request.emit('error', Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })))
    return request
  })
  await assert.rejects(fetchPublicImage('https://cdn.example/reset.png', new AbortController().signal), /socket reset/)
  await assert.rejects(fetchPublicImage('https://cdn.example/reset.png', new AbortController().signal), /socket reset/)
  assert.equal(resetCalls, 2)

  // Bounded to 128 deterministic entries (404).
  t.mock.restoreAll()
  clearPublicFetchCaches()
  httpsCalls = 0
  t.mock.method(dns, 'lookup', lookup)
  t.mock.method(https, 'request', (_url, _options, callback) => {
    httpsCalls++
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => callback(Object.assign(Readable.from([Buffer.from('nope')], { objectMode: false }), { statusCode: 404, headers: {} })))
    return request
  })
  for (let i = 0; i < 130; i++) {
    await assert.rejects(fetchPublicImage(`https://cdn.example/fail-${i}.png`, new AbortController().signal))
  }
  assert.equal(httpsCalls, 130)
  await assert.rejects(fetchPublicImage('https://cdn.example/fail-2.png', new AbortController().signal))
  assert.equal(httpsCalls, 130, 'non-evicted 404 remains negatively cached')
  await assert.rejects(fetchPublicImage('https://cdn.example/fail-0.png', new AbortController().signal))
  assert.equal(httpsCalls, 131, 'oldest negative entry evicted past 128')
})

test('reused keep-alive socket ECONNRESET or EPIPE before response retries once with agent: false without negative caching', async (t) => {
  for (const code of ['ECONNRESET', 'EPIPE']) {
    clearPublicFetchCaches()
    const agents = []
    t.mock.method(dns, 'lookup', lookup)
    t.mock.method(https, 'request', (_url, options, callback) => {
      agents.push(options.agent)
      const request = new EventEmitter()
      request.reusedSocket = agents.length === 1
      request.end = () => queueMicrotask(() => {
        if (agents.length === 1) {
          request.emit('error', Object.assign(new Error(code), { code }))
        } else {
          callback(Object.assign(Readable.from([Buffer.from('body{}')], { objectMode: false }), { statusCode: 200, headers: { 'content-type': 'text/css' } }))
        }
      })
      return request
    })
    const css = await fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Inter', new AbortController().signal)
    assert.equal(css, 'body{}', code)
    assert.equal(agents.length, 2, code)
    assert.ok(agents[0] instanceof https.Agent, code)
    assert.equal(agents[1], false, `${code} retry must use agent: false`)
    t.mock.restoreAll()
  }

  // Only 1 retry is attempted when the fresh connection also resets, and the error is not negatively cached.
  clearPublicFetchCaches()
  let attempts = 0
  t.mock.method(dns, 'lookup', lookup)
  t.mock.method(https, 'request', () => {
    attempts++
    const request = new EventEmitter()
    request.reusedSocket = true
    request.end = () => queueMicrotask(() => request.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })))
    return request
  })
  await assert.rejects(fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Fail', new AbortController().signal), /reset/)
  assert.equal(attempts, 2)
  await assert.rejects(fetchGoogleFontsStylesheet('https://fonts.googleapis.com/css2?family=Fail', new AbortController().signal), /reset/)
  assert.equal(attempts, 4)
})

test('already cancelled and slow DNS requests cannot open connections', async (t) => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fetchPublicText('http://example.com', controller.signal))
  t.mock.method(dns, 'lookup', () => new Promise(() => {}))
  await assert.rejects(fetchPublicText('http://example.com', AbortSignal.timeout(10)))
})

function webFetch() {
  const host = {
    reportInvocation: () => 1, storeResult: () => {}, readResult: () => undefined, askUser: async () => ({}),
    log: () => {}, spawnSubagent: async () => 'done', capabilitySearch: () => [],
    readDesign: async () => ({ html: null, artifactRevision: 0 }),
    publishDesign: async () => ({ ok: true, revision: 1, changed: true }),
    editDesign: async () => ({ ok: true, revision: 2, changed: true }),
  }
  const tool = createTools(host).find((candidate) => candidate.name === 'web_fetch')
  return (url) => tool.execute({ url }, { signal: new AbortController().signal })
}

test('web_fetch refuses private destinations without opening a connection', async (t) => {
  // A public-looking name that resolves inside the network, as a rebinding host would.
  const requests = transport(t, [], async () => [{ address: '10.0.0.5', family: 4 }])
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('web_fetch must not use an unchecked fetch') })
  const fetchUrl = webFetch()
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://localhost:3000/api/debug', 'http://[::1]/', 'http://rebind.example/']) {
    assert.deepEqual(await fetchUrl(url), { error: 'public page fetch failed' }, url)
  }
  assert.equal(requests.length, 0)
  assert.equal(network.mock.callCount(), 0)
})

test('web_fetch still reads public pages as text', async (t) => {
  transport(t, [{ statusCode: 200, headers: {}, chunks: [Buffer.from('<html><head><style>p{}</style></head><body><p>Hello <b>there</b></p><script>x()</script></body></html>')] }])
  assert.deepEqual(await webFetch()('http://example.com/page'), { status: 200, url: 'http://example.com/page', content: 'Hello there' })
  t.mock.restoreAll()
  transport(t, [{ statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, chunks: [Buffer.from('<p>Hi <svg><path d="M0 0"/></svg></p>')] }])
  assert.equal((await webFetch()('http://example.com/page')).content, 'Hi')
})

test('web_fetch returns SVG, XML, JSON and CSS as is, so their markup is not lost', async (t) => {
  const svg = '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><path d="m1 1h8"/></svg>'
  for (const [headers, body] of [
    [{ 'content-type': 'image/svg+xml' }, svg],
    [{}, svg],
    [{}, `<?xml version="1.0"?>\n${svg}`],
    [{ 'content-type': 'application/json' }, '{"a":"<b>"}'],
    [{ 'content-type': 'text/css' }, 'a::before{content:"<i>"}'],
    [{ 'content-type': 'application/ld+json' }, '{"@type":"<Org>"}'],
  ]) {
    transport(t, [{ statusCode: 200, headers, chunks: [Buffer.from(body)] }])
    assert.deepEqual(await webFetch()('http://example.com/logo.svg'), { status: 200, url: 'http://example.com/logo.svg', content: body }, body)
    t.mock.restoreAll()
  }
})

test('web_fetch refuses binary responses instead of returning their bytes as text', async (t) => {
  for (const type of ['image/png', 'application/pdf', 'font/woff2', 'application/octet-stream']) {
    transport(t, [{ statusCode: 200, headers: { 'content-type': type }, chunks: [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])] }])
    assert.deepEqual(await webFetch()('http://example.com/file'), {
      error: `not a text response (${type}); web_fetch reads pages and text files such as SVG, JSON or CSS`,
    }, type)
    t.mock.restoreAll()
  }
})
