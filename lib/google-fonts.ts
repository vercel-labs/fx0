// @ts-expect-error Node strip-types tests require the source extension.
import { googleFontStylesheets, inlineGoogleFonts } from './design-artifact.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { MAX_EMBEDDED_FONT_CSS_LENGTH } from './preview-update.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { fetchGoogleFontFile, fetchGoogleFontsStylesheet } from './public-fetch.ts'

// A design never touches the network while it runs (lib/remote-image.ts): a script that
// chose font URLs could leak what the viewer types. So, like remote images, the Google
// Fonts stylesheets the stored markup names are fetched by fx0, and their woff2 files are
// embedded as data: URLs before the design runs. The CSP stays font-src data:.

// The raw font bytes one stylesheet may embed. Latin faces are 15-50 KB each.
export const MAX_EMBEDDED_FONT_BYTES = 512 * 1024
// Cap work before downloading; a CSS response can name many more files than fit.
export const MAX_FONT_FILES = 16
const FONT_CONCURRENCY = 4

const FONT_FILE = /url\((https:\/\/fonts\.gstatic\.com\/[A-Za-z0-9/._-]+\.woff2)\)\s*format\(['"]woff2['"]\)/
const DESCRIPTORS = ['font-family', 'font-style', 'font-stretch', 'font-display', 'unicode-range'] as const
// Values are copied only when they cannot leave their declaration.
const SAFE_VALUE = /^[A-Za-z0-9 '",.+%?-]+$/

function extractFontFaces(css: string): Array<{ subset: string | undefined; body: string }> {
  const results: Array<{ subset: string | undefined; body: string }> = []
  let floor = 0
  let cursor = 0
  while (cursor < css.length) {
    const at = css.indexOf('@font-face', cursor)
    if (at < 0) break
    let brace = at + '@font-face'.length
    while (brace < css.length && /\s/.test(css[brace])) brace++
    if (css[brace] !== '{') {
      cursor = at + '@font-face'.length
      continue
    }
    const close = css.indexOf('}', brace + 1)
    if (close < 0) break
    const nested = css.indexOf('{', brace + 1)
    if (nested >= 0 && nested < close) {
      cursor = nested + 1
      continue
    }
    let subset: string | undefined
    let before = at - 1
    while (before >= floor && /\s/.test(css[before])) before--
    if (before - 1 >= floor && css[before] === '/' && css[before - 1] === '*') {
      const commentStart = css.lastIndexOf('/*', before - 2)
      if (commentStart >= floor && css.indexOf('*', commentStart + 2) === before - 1) {
        subset = css.slice(commentStart + 2, before - 1)
      }
    }
    results.push({ subset, body: css.slice(brace + 1, close) })
    floor = close + 1
    cursor = close + 1
  }
  return results
}

interface Face {
  subset: string
  url: string
  descriptors: Map<string, string>
  weights: number[]
}

function parseFace(subset: string | undefined, body: string): Face | null {
  const url = FONT_FILE.exec(body)?.[1]
  if (!url) return null
  const descriptors = new Map<string, string>()
  let weights: number[] = []
  for (const declaration of body.split(';')) {
    const colon = declaration.indexOf(':')
    const name = declaration.slice(0, colon).trim().toLowerCase()
    const value = declaration.slice(colon + 1).trim()
    if (colon < 0 || !SAFE_VALUE.test(value)) continue
    if (name === 'font-weight') weights = value.split(/\s+/).map(Number).filter((weight) => Number.isInteger(weight) && weight >= 1 && weight <= 1000)
    else if ((DESCRIPTORS as readonly string[]).includes(name)) descriptors.set(name, value)
  }
  return descriptors.has('font-family') ? { subset: subset?.trim().toLowerCase() ?? '', url, descriptors, weights } : null
}

/**
 * Google's stylesheet as @font-face rules fx0 wrote itself, each file a data: URL. Only
 * the Latin faces are kept when Google labels one, and a variable font Google lists once
 * per weight becomes one face with a weight range, so each file is embedded once.
 */
export async function compileGoogleFontCss(
  css: string,
  loadFont: (url: string) => Promise<Buffer>,
  options?: { signal?: AbortSignal; failFast?: boolean },
): Promise<string> {
  const parsed = extractFontFaces(css).map(({ subset, body }) => parseFace(subset, body)).filter((face) => face != null)
  const latin = parsed.some((face) => face.subset === 'latin')
  const faces = new Map<string, Face>()
  for (const face of latin ? parsed.filter((face) => face.subset === 'latin') : parsed) {
    const key = JSON.stringify([face.url, ...face.descriptors])
    const known = faces.get(key)
    if (known) known.weights.push(...face.weights)
    else faces.set(key, face)
  }
  const urls = [...new Set([...faces.values()].map((face) => face.url))].slice(0, MAX_FONT_FILES)
  const embedded = new Map<string, string>()
  let bytes = 0
  for (let index = 0; index < urls.length && bytes < MAX_EMBEDDED_FONT_BYTES; index += FONT_CONCURRENCY) {
    if (options?.signal?.aborted) {
      if (options.failFast) throw new Error('Google Fonts download incomplete')
      break
    }
    const slice = urls.slice(index, index + FONT_CONCURRENCY)
    const batch = options?.failFast
      ? await Promise.all(slice.map(async (url) => [url, await loadFont(url)] as const))
      : await Promise.all(slice.map(async (url) => [url, await loadFont(url).catch(() => null)] as const))
    for (const [url, file] of batch) {
      if (file != null && bytes + file.length <= MAX_EMBEDDED_FONT_BYTES) {
        bytes += file.length
        embedded.set(url, `data:font/woff2;base64,${file.toString('base64')}`)
      }
    }
  }
  let out = ''
  for (const face of faces.values()) {
    const src = embedded.get(face.url)
    if (!src) continue
    const declarations = [...face.descriptors].map(([name, value]) => `${name}:${value}`)
    if (face.weights.length) {
      const low = Math.min(...face.weights), high = Math.max(...face.weights)
      declarations.push(`font-weight:${low === high ? low : `${low} ${high}`}`)
    }
    declarations.push(`src:url(${src}) format('woff2')`)
    const rule = `@font-face{${declarations.join(';')}}`
    if (out.length + rule.length <= MAX_EMBEDDED_FONT_CSS_LENGTH) out += rule
  }
  return out
}

/** One stylesheet's embedded faces. Throws when Google cannot be reached. */
export async function loadGoogleFontCss(url: string): Promise<string> {
  // One deadline and signal covers CSS and font downloads, keeping cold loads inside the preview budget.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 5_000)
  timer.unref?.()
  try {
    const css = await fetchGoogleFontsStylesheet(url, controller.signal)
    let failed = false
    let embedded: string
    try {
      embedded = await compileGoogleFontCss(css, async (file) => {
        try { return await fetchGoogleFontFile(file, controller.signal) }
        catch (error) {
          failed = true
          if (!controller.signal.aborted) controller.abort(error)
          throw error
        }
      }, { signal: controller.signal, failFast: true })
    } catch {
      throw new Error('Google Fonts download incomplete')
    }
    // A transient failure must not become a cached missing style for the next day.
    if (failed || controller.signal.aborted) throw new Error('Google Fonts download incomplete')
    if (!embedded) throw new Error('No usable Latin WOFF2 font faces')
    return embedded
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Resolves a design's Google Fonts into `html` plus the concatenated embedded CSS and
 * whether every referenced stylesheet resolved cleanly within MAX_EMBEDDED_FONT_CSS_LENGTH.
 */
export async function resolveGoogleFonts(
  html: string,
  load: (url: string) => Promise<string> = loadGoogleFontCss,
): Promise<{ html: string; css: string; complete: boolean }> {
  const urls = googleFontStylesheets(html)
  if (!urls.length) return { html, css: '', complete: true }
  let css = ''
  let complete = true
  for (const result of await Promise.allSettled(urls.map((url) => load(url)))) {
    if (result.status === 'fulfilled' && result.value && !result.value.includes('<') && css.length + result.value.length <= MAX_EMBEDDED_FONT_CSS_LENGTH) {
      css += result.value
    } else {
      complete = false
    }
  }
  return { html: inlineGoogleFonts(html, css), css, complete }
}

/**
 * A prepared design with its Google Fonts embedded. A stylesheet that fails, or would
 * take the faces past MAX_EMBEDDED_FONT_CSS_LENGTH, is left out: the design falls back
 * to the next font in its stack.
 */
export async function embedGoogleFonts(html: string, load: (url: string) => Promise<string> = loadGoogleFontCss): Promise<string> {
  return (await resolveGoogleFonts(html, load)).html
}
