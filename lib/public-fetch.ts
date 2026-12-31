import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { createGunzip } from 'node:zlib'

// web_fetch takes its URL from the model, and the model takes it from whatever it
// read. So a fetch may only reach public addresses: every address a host resolves
// to is checked, the connection goes to the address that was checked (a second DNS
// answer can't swap in a private one), every redirect is checked the same way
// before it connects, and the body is capped.

export const MAX_FETCH_BYTES = 1024 * 1024
const MAX_REDIRECTS = 5
const DNS_CACHE_MAX = 256
const DNS_CACHE_TTL_MS = 30_000
const NEGATIVE_CACHE_MAX = 128
const NEGATIVE_CACHE_TTL_MS = 15_000
const MAX_NEGATIVE_CACHE_KEY_LENGTH = 4096
const ZLIB_CHUNK_BYTES = 16 * 1024
const AGENT_OPTIONS = {
  keepAlive: true,
  maxSockets: 16,
  maxTotalSockets: 32,
  maxFreeSockets: 8,
  timeout: 30_000,
} as const
const TRUSTED_KEEP_ALIVE_ORIGINS = new Set(['https://fonts.googleapis.com', 'https://fonts.gstatic.com'])
const NEGATIVE_CACHEABLE_STATUSES = new Set([400, 403, 404, 410])

class NegativeCacheableError extends Error {}
class StaleSocketError extends Error {
  override cause: unknown
  constructor(cause: unknown) {
    super('Stale reused socket')
    this.cause = cause
  }
}
// Matches lib/tools.ts TEXT_TYPE so binary responses skip buffering in fetchPublicText
// while still letting web_fetch return its content-type error message.
const TEXT_TYPE = /^(?:text\/|image\/svg\+xml|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|ecmascript)\b)/i
const CSS_TYPE = /^text\/css\b/i
const WOFF2_TYPE = /^(?:font\/woff2|application\/(?:x-)?font-woff2|application\/octet-stream|binary\/octet-stream)\b/i
const denied = new BlockList()
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) denied.addSubnet(ip, prefix, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [ip, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  denied.addSubnet(ip, prefix, 'ipv6')
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !denied.check(address, 'ipv4')
  // Only native global unicast: mapped IPv4, NAT64 and transition addresses
  // must not create an alternate path into private IPv4 networks.
  return family === 6 && globalV6.check(address, 'ipv6') && !denied.check(address, 'ipv6')
}

type ResolvedAddress = { address: string; family: number }
type LookupAll = (hostname: string, options: { all: true }) => Promise<readonly ResolvedAddress[]>

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

const dnsCache = new Map<string, CacheEntry<readonly ResolvedAddress[]>>()
const negativeCache = new Map<string, CacheEntry<string>>()

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key)
    return undefined
  }
  cache.delete(key)
  cache.set(key, entry)
  return entry.value
}

function cacheSet<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, max: number, ttlMs: number): void {
  cache.delete(key)
  if (cache.size >= max) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

export function clearPublicFetchCaches(): void {
  dnsCache.clear()
  negativeCache.clear()
}

async function cachedDnsLookup(hostname: string, options: { all: true }): Promise<readonly ResolvedAddress[]> {
  const key = hostname.toLowerCase()
  const cached = cacheGet(dnsCache, key)
  if (cached) return cached
  const addresses = await dns.lookup(hostname, options)
  if (addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address))) {
    cacheSet(dnsCache, key, addresses, DNS_CACHE_MAX, DNS_CACHE_TTL_MS)
  }
  return addresses
}

async function fetchWithNegativeCache<T>(key: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const cachedError = key.length <= MAX_NEGATIVE_CACHE_KEY_LENGTH ? cacheGet(negativeCache, key) : undefined
  if (cachedError !== undefined) throw new NegativeCacheableError(cachedError)
  try {
    return await fn()
  } catch (error) {
    if (!signal.aborted && error instanceof NegativeCacheableError && key.length <= MAX_NEGATIVE_CACHE_KEY_LENGTH) {
      cacheSet(negativeCache, key, error.message, NEGATIVE_CACHE_MAX, NEGATIVE_CACHE_TTL_MS)
    }
    throw error
  }
}

const PINNED_ADDRESS = Symbol('pinnedAddress')

interface PinnedOptions {
  [PINNED_ADDRESS]?: string
  autoSelectFamily?: boolean
}

function assertPinnedPublic(options: (http.ClientRequestArgs & PinnedOptions) | undefined): string {
  const pinned = options?.[PINNED_ADDRESS]
  if (!pinned || !isPublicAddress(pinned)) throw new NegativeCacheableError('Non-public address')
  const rawHost = typeof options?.host === 'string' ? options.host : typeof options?.hostname === 'string' ? options.hostname : ''
  const host = rawHost.replace(/^\[|\]$/g, '')
  if (host && isIP(host) && host !== pinned) throw new NegativeCacheableError('Non-public address')
  return pinned
}

function assertPinnedConnection(options: http.ClientRequestArgs & PinnedOptions): void {
  assertPinnedPublic(options)
  const rawHost = typeof options.host === 'string' ? options.host : typeof options.hostname === 'string' ? options.hostname : ''
  const host = rawHost.replace(/^\[|\]$/g, '')
  if (!isIP(host) && typeof options.lookup !== 'function') throw new Error('DNS lookup must be pinned')
}

// Keep-alive pool for trusted Google Fonts origins, keyed strictly by the already-validated
// public IP and TLS SNI so a socket opened for one resolved IP can never be reused for another.
class PinnedHttpsAgent extends https.Agent {
  getName(options?: https.RequestOptions): string {
    const pinned = assertPinnedPublic(options as (http.ClientRequestArgs & PinnedOptions) | undefined)
    const servername = typeof options?.servername === 'string' ? options.servername : ''
    return `${super.getName(options)}:[${pinned}]:${servername}`
  }

  createConnection(options: https.RequestOptions, callback?: (err: Error | null, stream: Duplex) => void): Duplex | null | undefined {
    assertPinnedConnection(options as http.ClientRequestArgs & PinnedOptions)
    return super.createConnection(options, callback)
  }
}

const httpsAgent = new PinnedHttpsAgent(AGENT_OPTIONS)

export async function publicDestination(input: string, resolve: LookupAll = dns.lookup) {
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid public URL')
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!hostname || /(?:^|\.)(?:localhost|local|internal|home|lan)$/.test(hostname)) throw new NegativeCacheableError('Private hostname')
  const literal = isIP(hostname)
  const addresses = literal ? [{ address: hostname, family: literal }] : await resolve(hostname, { all: true })
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new NegativeCacheableError('Non-public address')
  return { url, address: addresses[0] }
}

// Remote images fx0 embeds in a design. Only https, every hop. Each one is cached as a
// base64 data: URL in one Runtime Cache entry, which holds at most 2 MB.
export const MAX_IMAGE_FETCH_BYTES = 1.25 * 1024 * 1024

interface FetchOptions {
  maxBytes: number
  httpsOnly?: boolean
  keepAlive?: boolean
  accept?: string
  userAgent?: string
  allowedOrigin?: string
  statusError?: string
  allowedContentType?: RegExp
  contentTypeError?: string
  emptyBodyOnDisallowedType?: boolean
}

export async function fetchPublicText(input: string, signal: AbortSignal) {
  const { status, url, body, contentType } = await fetchPublic(input, signal, {
    maxBytes: MAX_FETCH_BYTES,
    allowedContentType: TEXT_TYPE,
    emptyBodyOnDisallowedType: true,
  })
  return { status, url, raw: body.toString('utf8'), contentType }
}

export async function fetchPublicImage(input: string, signal: AbortSignal) {
  return fetchWithNegativeCache(`image:${input}`, signal, () => fetchPublic(input, signal, {
    maxBytes: MAX_IMAGE_FETCH_BYTES,
    httpsOnly: true,
    accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif',
    statusError: 'Image request failed',
  }))
}

// Google Fonts a design names (lib/google-fonts.ts). Google serves woff2 only to browsers
// it recognizes, so these requests name one. Every hop must stay on Google's font hosts.
export const MAX_FONT_FETCH_BYTES = 256 * 1024
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

export async function fetchGoogleFontsStylesheet(input: string, signal: AbortSignal): Promise<string> {
  assertGoogleFontsOrigin(input, 'fonts.googleapis.com')
  return fetchWithNegativeCache(`font-css:${input}`, signal, async () => {
    const { body } = await fetchGoogleFonts(input, 'fonts.googleapis.com', signal, {
      maxBytes: MAX_FETCH_BYTES,
      keepAlive: true,
      accept: 'text/css,*/*;q=0.1',
      allowedContentType: CSS_TYPE,
      contentTypeError: 'Font request failed',
    })
    return body.toString('utf8')
  })
}

/** One woff2 font file; throws for anything else. */
export async function fetchGoogleFontFile(input: string, signal: AbortSignal): Promise<Buffer> {
  assertGoogleFontsOrigin(input, 'fonts.gstatic.com')
  return fetchWithNegativeCache(`font-file:${input}`, signal, async () => {
    const { body } = await fetchGoogleFonts(input, 'fonts.gstatic.com', signal, {
      maxBytes: MAX_FONT_FETCH_BYTES,
      keepAlive: true,
      accept: 'font/woff2',
      allowedContentType: WOFF2_TYPE,
      contentTypeError: 'Not a woff2 font',
    })
    if (body.subarray(0, 4).toString('latin1') !== 'wOF2') throw new NegativeCacheableError('Not a woff2 font')
    return body
  })
}

function assertGoogleFontsOrigin(input: string, host: string): string {
  const allowedOrigin = `https://${host}`
  if (new URL(input).origin !== allowedOrigin) throw new Error('Not a Google Fonts URL')
  return allowedOrigin
}

async function fetchGoogleFonts(input: string, host: string, signal: AbortSignal, options: FetchOptions) {
  const allowedOrigin = assertGoogleFontsOrigin(input, host)
  return fetchPublic(input, signal, {
    ...options,
    httpsOnly: true,
    userAgent: BROWSER_USER_AGENT,
    allowedOrigin,
    statusError: 'Font request failed',
  })
}

async function readResponseBody(response: http.IncomingMessage, maxBytes: number, encoding: 'identity' | 'gzip'): Promise<Buffer> {
  if (encoding === 'identity') {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of response) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > maxBytes) throw new NegativeCacheableError('Response too large')
      chunks.push(buffer)
    }
    return Buffer.concat(chunks, bytes)
  }
  // Streaming zlib decoders ignore maxOutputLength, so bound chunkSize and enforce maxBytes
  // on both compressed and decompressed bytes, destroying both streams immediately on overflow.
  const decoder = createGunzip({ chunkSize: ZLIB_CHUNK_BYTES })
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let compressed = 0
    let decompressed = 0
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      chunks.length = 0
      response.unpipe(decoder)
      decoder.destroy()
      response.destroy()
      reject(error)
    }
    response.on('data', (chunk: Buffer | string) => {
      if (settled) return
      compressed += Buffer.byteLength(chunk)
      if (compressed > maxBytes) fail(new NegativeCacheableError('Response too large'))
    })
    response.on('error', fail)
    response.on('aborted', () => fail(new Error('Fetch aborted')))
    response.on('close', () => {
      if (!settled && !response.readableEnded) fail(new Error('Fetch aborted'))
    })
    decoder.on('data', (chunk: Buffer) => {
      if (settled) return
      decompressed += chunk.length
      if (decompressed > maxBytes) {
        fail(new NegativeCacheableError('Response too large'))
        return
      }
      chunks.push(chunk)
    })
    decoder.on('error', fail)
    decoder.on('close', () => {
      if (!settled) fail(new Error('Response truncated'))
    })
    decoder.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, decompressed))
    })
    response.pipe(decoder)
  })
}

async function sendPinnedGet(
  url: URL,
  address: ResolvedAddress,
  hostname: string,
  headers: Record<string, string>,
  useKeepAlive: boolean,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const isHttps = url.protocol === 'https:'
  // Keep the URL hostname for Host and TLS certificate verification; disable
  // autoSelectFamily so the socket strictly matches the single pinned IP pool key.
  const lookup: http.RequestOptions['lookup'] = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [address])
    else callback(null, address.address, address.family)
  }
  for (let attempt = 0; ; attempt++) {
    const usePooledAgent = attempt === 0 && useKeepAlive
    try {
      return await new Promise<http.IncomingMessage>((resolve, reject) => {
        let responded = false
        const onResponse = (incoming: http.IncomingMessage) => {
          responded = true
          resolve(incoming)
        }
        const request = isHttps
          ? https.request(url, {
            signal,
            agent: usePooledAgent ? httpsAgent : false,
            family: address.family,
            autoSelectFamily: false,
            ...(isIP(hostname) ? {} : { servername: hostname }),
            ...(usePooledAgent ? { [PINNED_ADDRESS]: address.address } : {}),
            headers,
            lookup,
          } as https.RequestOptions, onResponse)
          : http.request(url, {
            signal,
            agent: false,
            family: address.family,
            autoSelectFamily: false,
            headers,
            lookup,
          } as http.RequestOptions, onResponse)
        request.on('error', (error: unknown) => {
          if (responded) return
          const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined
          if (attempt === 0 && !signal.aborted && request.reusedSocket && (code === 'ECONNRESET' || code === 'EPIPE')) {
            reject(new StaleSocketError(error))
            return
          }
          reject(error)
        })
        request.end()
      })
    } catch (error) {
      if (error instanceof StaleSocketError && attempt === 0 && !signal.aborted) continue
      throw error instanceof StaleSocketError ? error.cause : error
    }
  }
}

/** DNS validation and the connection share the same address; never resolve again. */
async function fetchPublic(input: string, signal: AbortSignal, options: FetchOptions) {
  let next = input
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted()
    // Check before DNS and connection, not just after the last redirect.
    if (options.allowedOrigin && new URL(next).origin !== options.allowedOrigin) throw new NegativeCacheableError('Disallowed fetch origin')
    const destination = await new Promise<Awaited<ReturnType<typeof publicDestination>>>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      publicDestination(next, cachedDnsLookup).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
    signal.throwIfAborted()
    const { url, address } = destination
    if (options.httpsOnly && url.protocol !== 'https:') throw new NegativeCacheableError('HTTPS required')
    const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    const useKeepAlive = url.protocol === 'https:' && options.keepAlive === true &&
      options.allowedOrigin !== undefined && TRUSTED_KEEP_ALIVE_ORIGINS.has(options.allowedOrigin) &&
      url.origin === options.allowedOrigin
    const headers = {
      'user-agent': options.userAgent ?? 'fx0/1.0',
      'accept-encoding': 'gzip',
      ...(options.accept ? { accept: options.accept } : {}),
    }
    const response = await sendPinnedGet(url, address, hostname, headers, useKeepAlive, signal)
    const responseSocket = response.socket
    const abortBody = () => response.destroy(new Error('Fetch aborted'))
    signal.addEventListener('abort', abortBody, { once: true })
    let finished = false
    try {
      signal.throwIfAborted()
      const status = response.statusCode ?? 502
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        if (hop === MAX_REDIRECTS) throw new NegativeCacheableError('Too many redirects')
        next = new URL(response.headers.location, url).href
        continue
      }
      if (options.statusError && (status < 200 || status > 299)) {
        throw NEGATIVE_CACHEABLE_STATUSES.has(status)
          ? new NegativeCacheableError(options.statusError)
          : new Error(options.statusError)
      }
      const contentType = response.headers['content-type']
      if (options.allowedContentType && contentType && !options.allowedContentType.test(contentType.trim())) {
        if (options.emptyBodyOnDisallowedType) return { status, url: url.href, body: Buffer.alloc(0), contentType }
        throw new NegativeCacheableError(options.contentTypeError ?? 'Unsupported content type')
      }
      const rawLength = response.headers['content-length']
      if (rawLength !== undefined) {
        const contentLength = Number(rawLength)
        if (Number.isFinite(contentLength) && contentLength > options.maxBytes) throw new NegativeCacheableError('Response too large')
      }
      if (status === 204 || status === 304) {
        return { status, url: url.href, body: Buffer.alloc(0), contentType }
      }
      const rawEncoding = response.headers['content-encoding']?.trim().toLowerCase()
      const encoding = !rawEncoding || rawEncoding === 'identity' ? 'identity'
        : rawEncoding === 'gzip' || rawEncoding === 'x-gzip' ? 'gzip'
          : null
      if (!encoding) throw new NegativeCacheableError('Unsupported content encoding')
      const body = await readResponseBody(response, options.maxBytes, encoding)
      finished = response.readableEnded
      return { status, url: url.href, body, contentType }
    } finally {
      signal.removeEventListener('abort', abortBody)
      if (!finished) {
        response.destroy()
        ;(response.socket ?? responseSocket)?.destroy()
      }
    }
  }
  throw new NegativeCacheableError('Too many redirects')
}
