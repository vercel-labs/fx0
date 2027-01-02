import { randomUUID } from 'node:crypto'

// Grok returns a tool call whole, in one chunk, so a design sent through
// publish_design cannot be previewed while it is written. For those models the
// transport asks for the HTML as plain reply text, which does stream, and turns
// that text back into a publish_design call. libfx, the draft preview and
// validation see an ordinary tool call. FX0_TEXT_DESIGN=0 turns this off.

const TOOL = 'publish_design'
const OPEN = '<!doctype html'
const CLOSE = '</html>'
const MAX_HTML_CHARS = 1024 * 1024
const TOOL_IMAGES = 'Attached image(s) from the tool result.'
const NO_SOURCE_RULE = /Never paste artifact HTML or CSS into chat unless[^\n]*?or equivalent\./

export const TEXT_DESIGN_INSTRUCTIONS = `

# Publishing a design in this conversation

The publish_design tool is replaced here. Wherever these instructions or another tool mention publish_design, publish by writing the complete raw HTML document directly in your reply instead, starting with <!doctype html> and ending with </html>. Do not wrap it in code fences or JSON. fx0 publishes that document automatically, hides its source from the chat, and answers with the result in the next message.
- Write at most one document per reply. You may write one short sentence before it. Write nothing after </html> and call no tools in that same reply; continue after you receive the result.
- Never write a <!doctype html> document in a reply unless you mean to publish it.
- Use edit_design as usual for localized changes, and screenshot_design in the following step when you need to inspect what you published.`

type Part = { type?: string; text?: string; toolCallId?: string; toolName?: string; input?: unknown; output?: { type?: string; value?: unknown }; [key: string]: unknown }
type Message = { role?: string; content?: unknown; [key: string]: unknown }
type Tool = { type?: string; name?: string }

export function streamsDesignAsText(model: string | null): boolean {
  return process.env.FX0_TEXT_DESIGN !== '0' && !!model && /^(spacexai|xai)\/grok/i.test(model)
}

const partsOf = (message: Message): Part[] => Array.isArray(message.content) ? message.content as Part[] : []
const isPublish = (part: Part, type: string) => part?.type === type && part.toolName === TOOL

function htmlOf(input: unknown): string | null {
  try {
    const value = typeof input === 'string' ? JSON.parse(input) : input
    const html = (value as { html?: unknown } | null)?.html
    return typeof html === 'string' ? html : null
  } catch { return null }
}

function resultText(output: Part['output']): string | null {
  if (!output) return null
  if (typeof output.value === 'string') return output.value
  if (output.type === 'json' || output.type === 'error-json') return JSON.stringify(output.value)
  if (output.type === 'content' && Array.isArray(output.value) && output.value.every((item) => item?.type === 'text' && typeof item.text === 'string')) {
    return output.value.map((item) => item.text).join('\n')
  }
  return null
}

function failed(output: Part['output'], text: string): boolean {
  return output?.type?.startsWith('error') === true || /^\s*\{\s*"ok"\s*:\s*false/.test(text)
}

/** The request rewritten for text delivery, or null to send it unchanged. */
export function textDesignRequest(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object') return null
  const request = body as { prompt?: Message[]; tools?: Tool[]; toolChoice?: { type?: string }; responseFormat?: { type?: string } }
  const { prompt, tools } = request
  if (!Array.isArray(prompt) || !Array.isArray(tools)) return null
  if (!tools.some((tool) => tool?.type === 'function' && tool.name === TOOL)) return null
  if (request.toolChoice && request.toolChoice.type !== 'auto') return null
  if (request.responseFormat && request.responseFormat.type !== 'text') return null
  const system = prompt.findLastIndex((message) => message?.role === 'system' && typeof message.content === 'string')
  if (system < 0) return null

  // A publish refused in this turn sends the rest of the turn through the tool.
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    const parts = partsOf(message)
    if (message.role === 'user' && parts[0]?.text !== TOOL_IMAGES) break
    for (const part of parts) {
      if (isPublish(part, 'tool-result') && failed(part.output, resultText(part.output) ?? '')) return null
    }
  }

  const rewritten: Message[] = []
  for (const [index, message] of prompt.entries()) {
    const parts = partsOf(message)
    if (index === system) {
      const instructions = (message.content as string).replace(NO_SOURCE_RULE,
        'Apart from publishing a document as described below, never paste artifact HTML or CSS into chat; if the user asks for the source, point them to the export menu.')
      rewritten.push({ ...message, content: instructions + TEXT_DESIGN_INSTRUCTIONS })
    } else if (message.role === 'assistant' && parts.some((part) => isPublish(part, 'tool-call'))) {
      const content: Part[] = []
      for (const part of parts) {
        if (!isPublish(part, 'tool-call')) { content.push(part); continue }
        const html = htmlOf(part.input)
        if (html == null) return null
        const previous = content.at(-1)
        if (previous?.type === 'text') content[content.length - 1] = { ...previous, text: `${previous.text}\n\n${html}` }
        else content.push({ type: 'text', text: html })
      }
      rewritten.push({ ...message, content })
    } else if (message.role === 'tool' && parts.some((part) => isPublish(part, 'tool-result'))) {
      const results: string[] = []
      for (const part of parts) {
        if (!isPublish(part, 'tool-result')) continue
        const text = resultText(part.output)
        if (text == null) return null
        results.push(`[fx0 system notice, not written by the user] Result of publishing the HTML document you wrote: ${text}`)
      }
      const rest = parts.filter((part) => !isPublish(part, 'tool-result'))
      if (rest.length) rewritten.push({ ...message, content: rest })
      rewritten.push({ role: 'user', content: [{ type: 'text', text: results.join('\n\n') }] })
    } else {
      rewritten.push(message)
    }
  }
  const { tools: _tools, toolChoice, ...others } = request
  const remaining = tools.filter((tool) => tool?.name !== TOOL)
  return { ...others, prompt: rewritten, ...(remaining.length ? { tools: remaining, ...(toolChoice ? { toolChoice } : {}) } : {}) }
}

type Event = { type?: string; id?: string; delta?: string; finishReason?: { unified?: string; raw?: string } | string; [key: string]: unknown }

const escapeJson = (text: string) => JSON.stringify(text).slice(1, -1)

// ASCII only, so offsets match the original text.
const lower = (text: string) => text.replace(/[A-Z]+/g, (run) => run.toLowerCase())

// How much of the end of `text` could still grow into `marker`.
function partialSuffix(text: string, marker: string): number {
  for (let size = Math.min(marker.length - 1, text.length); size > 0; size--) {
    if (lower(text.slice(-size)) === marker.slice(0, size)) return size
  }
  return 0
}

const FENCE = /`{3}[a-z]*[ \t]*\r?\n?\s*$/i
const PARTIAL_FENCE = /`{1,2}$/

/** Rewrites one response's stream events, turning an HTML document in the text into a publish_design call. */
export function textDesignEvents(newId: () => string = () => `call_fx0_${randomUUID().replaceAll('-', '')}`) {
  let mode: 'text' | 'html' | 'after' = 'text'
  let held = ''
  let textId: string | null = null
  let textOpen = false
  let callId = ''
  let html = ''
  let out: Event[] = []

  const say = (text: string) => {
    if (!text) return
    if (!textOpen) { out.push({ type: 'text-start', id: textId ?? '0' }); textOpen = true }
    out.push({ type: 'text-delta', id: textId ?? '0', delta: text })
  }
  const endText = () => {
    if (textOpen) out.push({ type: 'text-end', id: textId ?? '0' })
    textOpen = false
  }
  const write = (chunk: string) => {
    if (!chunk) return
    html += chunk
    out.push({ type: 'tool-input-delta', id: callId, delta: escapeJson(chunk) })
  }
  const publish = () => {
    write(held)
    held = ''
    out.push({ type: 'tool-input-delta', id: callId, delta: '"}' })
    out.push({ type: 'tool-input-end', id: callId })
    out.push({ type: 'tool-call', toolCallId: callId, toolName: TOOL, input: JSON.stringify({ html }) })
    html = ''
    mode = 'after'
  }
  const flushText = () => { say(held); held = '' }

  const inHtml = (chunk: string) => {
    const text = held + chunk
    held = ''
    const end = lower(text).indexOf(CLOSE)
    if (end >= 0) {
      write(text.slice(0, end + CLOSE.length))
      publish()
      return
    }
    const keep = partialSuffix(text, CLOSE)
    write(text.slice(0, text.length - keep))
    held = text.slice(text.length - keep)
    if (html.length > MAX_HTML_CHARS) publish()
  }

  const inText = (chunk: string) => {
    const text = held + chunk
    held = ''
    const start = lower(text).indexOf(OPEN)
    if (start >= 0) {
      say(text.slice(0, start).replace(FENCE, '').trimEnd())
      endText()
      callId = newId()
      mode = 'html'
      out.push({ type: 'tool-input-start', id: callId, toolName: TOOL })
      out.push({ type: 'tool-input-delta', id: callId, delta: '{"html":"' })
      inHtml(text.slice(start))
      return
    }
    // Hold back what may open a document: a partial doctype, a fence before it, and whitespace.
    let cut = text.length - partialSuffix(text, OPEN)
    const before = text.slice(0, cut)
    const tail = before.slice(-40)
    const fence = FENCE.exec(tail) ?? PARTIAL_FENCE.exec(tail)
    if (fence && tail.length - fence.index < 40) cut -= fence[0].length
    else cut = before.trimEnd().length
    cut = text.slice(0, cut).trimEnd().length
    if (text.length - cut > 200) cut = text.length - partialSuffix(text, OPEN)
    say(text.slice(0, cut))
    held = text.slice(cut)
  }

  return (event: Event): Event[] => {
    out = []
    switch (event.type) {
      case 'text-start':
        if (mode === 'text') { flushText(); endText(); textId = event.id ?? '0'; textOpen = true; out.push(event) }
        return out
      case 'text-delta':
        if (typeof event.delta !== 'string') return [event]
        if (mode === 'text') { textId ??= event.id ?? '0'; inText(event.delta) }
        else if (mode === 'html') inHtml(event.delta)
        // Text after the document is dropped: the model replies once it has the result.
        return out
      case 'text-end':
        if (mode === 'text') { flushText(); if (textOpen) out.push(event); textOpen = false }
        return out
      case 'tool-input-start':
      case 'tool-call':
        if (mode === 'text') flushText()
        else if (mode === 'html') publish()
        out.push(event)
        return out
      case 'finish': {
        if (mode === 'text') { flushText(); return [...out, event] }
        const reason = typeof event.finishReason === 'string' ? event.finishReason : event.finishReason?.unified
        if (reason !== 'stop' && reason !== 'tool-calls' && reason !== 'length') return [event]
        // An unfinished document still goes to validation, which refuses it and
        // moves the retry to the tool.
        if (mode === 'html') publish()
        out.push({ ...event, finishReason: typeof event.finishReason === 'string' ? 'tool-calls' : { ...event.finishReason, unified: 'tool-calls' } })
        return out
      }
      default:
        if (mode === 'text' && held && event.type?.startsWith('reasoning')) flushText()
        out.push(event)
        return out
    }
  }
}

function rewriteStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const rewrite = textDesignEvents()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  const frame = (raw: string): string => {
    const line = raw.trim()
    if (!line.startsWith('data:')) return `${raw}\n\n`
    let event: Event
    try { event = JSON.parse(line.slice(5)) } catch { return `${raw}\n\n` }
    if (!event || typeof event !== 'object') return `${raw}\n\n`
    const events = rewrite(event)
    if (events.length === 1 && events[0] === event) return `${raw}\n\n`
    return events.map((item) => `data: ${JSON.stringify(item)}\n\n`).join('')
  }
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      let text = ''
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        text += frame(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
      }
      if (text) controller.enqueue(encoder.encode(text))
    },
    flush(controller) {
      buffer += decoder.decode()
      if (buffer.trim()) controller.enqueue(encoder.encode(frame(buffer.replace(/\n+$/, ''))))
    },
  }))
}

/** Wraps the fetch under gatewayFetch, so the draft watcher reads the rewritten stream. */
export function textDesignFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    const kind = headers.get('x-ai-trace-kind')
    if (headers.get('ai-language-model-streaming') !== 'true' || (kind && kind !== 'main')) return fetcher(input, init)
    let rewritten: Record<string, unknown> | null = null
    try {
      const raw = init?.body
      const text = typeof raw === 'string' ? raw : ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : null
      if (text) rewritten = textDesignRequest(JSON.parse(text))
    } catch { /* Sent unchanged. */ }
    if (!rewritten) return fetcher(input, init)
    headers.delete('content-length')
    const response = await fetcher(input, { ...init, headers, body: Buffer.from(JSON.stringify(rewritten)) })
    if (!response.ok || !response.body) return response
    const responseHeaders = new Headers(response.headers)
    responseHeaders.delete('content-length')
    responseHeaders.delete('content-encoding')
    return new Response(rewriteStream(response.body), { status: response.status, statusText: response.statusText, headers: responseHeaders })
  }
}
