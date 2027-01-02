import { createHash, randomUUID } from 'node:crypto'
import { createFxAgent, createFxEngine, type FxAgent, type FxAgentHostTool, type FxEffort, type FxHostTool, type FxSession, type FxToolContext } from 'libfx/node'
import { createTools, type ToolHost } from './tools'
import { gatewayFetch, type GatewayError, type DesignDraftObserver } from './gateway-session'
import { readExecutionFunding } from './turn-credential'
// @ts-expect-error Node strip-types tests require the source extension.
import { AuthError } from './accounts.ts'
import type { SessionData } from './secure-session'
import type { TrialCredential } from './trial'
import { TRIAL_MODEL } from './trial-policy'
import { admittedTeamSettings, resolveTeamSettings, teamCatalog } from './team-model'
import { bindLibfxSession, chatOfLibfxSession, getActiveTurn } from './journal'
import { createDraftContext } from './draft-context'
import { closeDraftCall, storedDraftObserver } from './draft-store'
import { turnBudget } from './turn-budget'
import { streamsDesignAsText, textDesignFetch } from './text-design'
import {
  DEFAULT_MODEL,
  MAX_TURN_MODEL_STEPS,
  storedSettings,
  log,
  type SessionState,
} from './session'

// What each turn's tool calls receive as libfx `context`: the chat, and the fx0
// message that started the turn, so a tool's transcript items join its turn.
export interface TurnContext {
  chatId: string
  turnId: number
}

export const STEP_LIMIT = `Turn stopped after ${MAX_TURN_MODEL_STEPS} model steps. Send a message to continue.`
export const SIGN_IN_AGAIN = 'Sign in again to continue this chat, then resend.'

// The chat-specific pieces the agent asks for per call. agent.ts provides them;
// they live there because they read and write the chat's journal state.
export interface ChatRuntime {
  toolHost(chatId: string, turnId: number, signal: AbortSignal, options?: { hydrate?: boolean }): Promise<ToolHost>
  // Also sees each design as the model writes it (agent.ts prefetches its images).
  watchDraft?(observer: DesignDraftObserver | undefined): DesignDraftObserver | undefined
}

// Which model request of a turn this is: who sent it, and the conversation it
// carries. A retry or a crash's resend of a step carries the same conversation, so
// it has the same name; every new step, even after compaction, has a new one.
export function modelStepName(sender: string, body: unknown): string {
  const prompt = (body as { prompt?: unknown } | null)?.prompt
  // An unreadable conversation counts as a step of its own, never as a resend.
  if (!Array.isArray(prompt)) return `${sender}:unread:${randomUUID()}`
  return `${sender}:${createHash('sha256').update(JSON.stringify(prompt)).digest('base64url').slice(0, 22)}`
}

const utf8 = new TextDecoder()

// libfx sends the body as bytes (a Buffer), not a string.
function requestJson(body: unknown): unknown {
  try {
    if (typeof body === 'string') return JSON.parse(body)
    if (body instanceof ArrayBuffer) return JSON.parse(utf8.decode(body))
    if (ArrayBuffer.isView(body)) return JSON.parse(utf8.decode(body))
  } catch { /* libfx validates its own body */ }
  return null
}

const PROMPT_KEY = Buffer.from('"prompt"')
const ROLE_KEY = Buffer.from('"role"')
const USER_VAL = Buffer.from('"user"')
const ASSISTANT_VAL = Buffer.from('"assistant"')

function isWs(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function skipWs(bytes: Buffer, i: number): number {
  while (i < bytes.length && isWs(bytes[i])) i++
  return i
}

function hasBackslash(bytes: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (bytes[i] === 0x5c) return true
  return false
}

function matchesToken(bytes: Buffer, start: number, end: number, token: Buffer): boolean {
  return end - start === token.length && bytes.compare(token, 0, token.length, start, end) === 0
}

function isHex(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66)
}

function skipJsonString(bytes: Buffer, start: number): number {
  let i = start + 1
  while (i < bytes.length) {
    const ch = bytes[i]
    if (ch === 0x22) return i + 1
    if (ch < 0x20) return -1
    if (ch === 0x5c) {
      i++
      if (i >= bytes.length) return -1
      const esc = bytes[i]
      if (esc === 0x75) {
        if (i + 4 >= bytes.length || !isHex(bytes[i + 1]) || !isHex(bytes[i + 2]) || !isHex(bytes[i + 3]) || !isHex(bytes[i + 4])) return -1
        i += 5
        continue
      }
      if (esc !== 0x22 && esc !== 0x5c && esc !== 0x2f && esc !== 0x62 && esc !== 0x66 && esc !== 0x6e && esc !== 0x72 && esc !== 0x74) return -1
    }
    i++
  }
  return -1
}

// Skips one JSON value iteratively. When `compact` is true, any unquoted whitespace
// fails the scan so the caller falls back to canonical JSON.parse + JSON.stringify.
function skipJsonValue(bytes: Buffer, start: number, compact: boolean): number {
  let i = start
  const stack: number[] = []
  for (;;) {
    if (i >= bytes.length) return -1
    const ch = bytes[i]
    if (isWs(ch)) {
      if (compact) return -1
      i++
      continue
    }
    if (ch === 0x22) {
      i = skipJsonString(bytes, i)
      if (i < 0) return -1
    } else if (ch === 0x7b) {
      i++
      while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
      if (bytes[i] === 0x7d) {
        i++
      } else {
        if (bytes[i] !== 0x22) return -1
        i = skipJsonString(bytes, i)
        if (i < 0) return -1
        while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
        if (bytes[i] !== 0x3a) return -1
        i++
        stack.push(0x7d)
        continue
      }
    } else if (ch === 0x5b) {
      i++
      while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
      if (bytes[i] === 0x5d) {
        i++
      } else {
        stack.push(0x5d)
        continue
      }
    } else if (ch === 0x74 && bytes[i + 1] === 0x72 && bytes[i + 2] === 0x75 && bytes[i + 3] === 0x65) {
      i += 4
    } else if (ch === 0x66 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x6c && bytes[i + 3] === 0x73 && bytes[i + 4] === 0x65) {
      i += 5
    } else if (ch === 0x6e && bytes[i + 1] === 0x75 && bytes[i + 2] === 0x6c && bytes[i + 3] === 0x6c) {
      i += 4
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      if (ch === 0x2d) i++
      if (bytes[i] === 0x30) {
        i++
      } else if (bytes[i] >= 0x31 && bytes[i] <= 0x39) {
        while (bytes[i] >= 0x30 && bytes[i] <= 0x39) i++
      } else {
        return -1
      }
      if (bytes[i] === 0x2e) {
        i++
        if (!(bytes[i] >= 0x30 && bytes[i] <= 0x39)) return -1
        while (bytes[i] >= 0x30 && bytes[i] <= 0x39) i++
      }
      if (bytes[i] === 0x65 || bytes[i] === 0x45) {
        i++
        if (bytes[i] === 0x2b || bytes[i] === 0x2d) i++
        if (!(bytes[i] >= 0x30 && bytes[i] <= 0x39)) return -1
        while (bytes[i] >= 0x30 && bytes[i] <= 0x39) i++
      }
    } else {
      return -1
    }

    while (stack.length > 0) {
      while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
      const close = stack[stack.length - 1]
      if (bytes[i] === close) {
        i++
        stack.pop()
        continue
      }
      if (bytes[i] !== 0x2c) return -1
      i++
      if (close === 0x7d) {
        while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
        if (bytes[i] !== 0x22) return -1
        i = skipJsonString(bytes, i)
        if (i < 0) return -1
        while (i < bytes.length && isWs(bytes[i])) { if (compact) return -1; i++ }
        if (bytes[i] !== 0x3a) return -1
        i++
      }
      break
    }
    if (stack.length === 0) return i
  }
}

function scanMessageRole(bytes: Buffer, start: number): { next: number; role: 'user' | 'assistant' | null } | null {
  let i = start + 1
  if (bytes[i] === 0x7d) return { next: i + 1, role: null }
  let role: 'user' | 'assistant' | null = null
  for (;;) {
    if (bytes[i] !== 0x22) return null
    const keyEnd = skipJsonString(bytes, i)
    if (keyEnd < 0 || hasBackslash(bytes, i + 1, keyEnd - 1)) return null
    const isRole = matchesToken(bytes, i, keyEnd, ROLE_KEY)
    i = keyEnd
    if (bytes[i] !== 0x3a) return null
    i++
    const valStart = i
    const valEnd = skipJsonValue(bytes, i, true)
    if (valEnd < 0) return null
    if (isRole) {
      if (bytes[valStart] === 0x22) {
        if (hasBackslash(bytes, valStart + 1, valEnd - 1)) return null
        role = matchesToken(bytes, valStart, valEnd, USER_VAL)
          ? 'user'
          : matchesToken(bytes, valStart, valEnd, ASSISTANT_VAL)
            ? 'assistant'
            : null
      } else {
        role = null
      }
    }
    i = valEnd
    if (bytes[i] === 0x7d) return { next: i + 1, role }
    if (bytes[i] !== 0x2c) return null
    i++
  }
}

function scanCompactPromptArray(bytes: Buffer, start: number): { next: number; steps: number } | null {
  let i = start + 1
  if (bytes[i] === 0x5d) return { next: i + 1, steps: 1 }
  let steps = 1
  for (;;) {
    if (bytes[i] === 0x7b) {
      const message = scanMessageRole(bytes, i)
      if (!message) return null
      if (message.role === 'user') steps = 1
      else if (message.role === 'assistant') steps++
      i = message.next
    } else {
      const next = skipJsonValue(bytes, i, true)
      if (next < 0) return null
      i = next
    }
    if (bytes[i] === 0x5d) return { next: i + 1, steps }
    if (bytes[i] !== 0x2c) return null
    i++
  }
}

// Single-pass byte scan for compact `{"prompt":[...]}` bodies so chatFetch avoids
// decoding, JSON.parse, and JSON.stringify on multi-MB prompt payloads (e.g. images).
// Returns null for non-compact, escaped-key, duplicate-prompt, or invalid payloads so
// the caller falls back to the standard JSON.parse / modelStepName path.
function scanCompactPrompt(bytes: Buffer): { steps: number; promptStart: number; promptEnd: number } | null {
  let i = skipWs(bytes, 0)
  if (bytes[i] !== 0x7b) return null
  i = skipWs(bytes, i + 1)
  if (bytes[i] === 0x7d) return null
  let promptStart = -1
  let promptEnd = -1
  let steps = 1
  for (;;) {
    if (bytes[i] !== 0x22) return null
    const keyEnd = skipJsonString(bytes, i)
    if (keyEnd < 0 || hasBackslash(bytes, i + 1, keyEnd - 1)) return null
    const isPrompt = matchesToken(bytes, i, keyEnd, PROMPT_KEY)
    i = skipWs(bytes, keyEnd)
    if (bytes[i] !== 0x3a) return null
    i = skipWs(bytes, i + 1)
    if (isPrompt) {
      if (promptStart >= 0 || bytes[i] !== 0x5b) return null
      promptStart = i
      const scanned = scanCompactPromptArray(bytes, i)
      if (!scanned) return null
      promptEnd = scanned.next
      steps = scanned.steps
      i = scanned.next
    } else {
      const next = skipJsonValue(bytes, i, false)
      if (next < 0) return null
      i = next
    }
    i = skipWs(bytes, i)
    if (bytes[i] === 0x7d) {
      i = skipWs(bytes, i + 1)
      return i === bytes.length && promptStart >= 0 ? { steps, promptStart, promptEnd } : null
    }
    if (bytes[i] !== 0x2c) return null
    i = skipWs(bytes, i + 1)
  }
}

function bodyBytes(body: unknown): Buffer | null {
  try {
    if (ArrayBuffer.isView(body)) {
      if (typeof SharedArrayBuffer !== 'undefined' && body.buffer instanceof SharedArrayBuffer) {
        return Buffer.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
      }
      return Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    }
    if (body instanceof ArrayBuffer) return Buffer.from(body)
    if (typeof body === 'string') return Buffer.from(body, 'utf8')
  } catch { /* detached ArrayBuffer */ }
  return null
}

function inspectModelBody(body: unknown): { steps: number; stepName(sender: string): string } {
  const bytes = bodyBytes(body)
  const scanned = bytes ? scanCompactPrompt(bytes) : null
  if (bytes && scanned) {
    return {
      steps: scanned.steps,
      stepName: (sender) => `${sender}:${createHash('sha256').update(bytes.subarray(scanned.promptStart, scanned.promptEnd)).digest('base64url').slice(0, 22)}`,
    }
  }
  const parsed = requestJson(body)
  return {
    steps: turnModelStep(parsed),
    stepName: (sender) => modelStepName(sender, parsed),
  }
}

// Model requests of this conversation so far: the assistant messages after the
// last user message, plus this one. It needs no state, so it holds even where the
// turn's shared budget (turn-budget.ts) is unknown or lost.
export function turnModelStep(body: unknown): number {
  const prompt = (body as { prompt?: unknown })?.prompt
  if (!Array.isArray(prompt)) return 1
  let steps = 1
  for (let index = prompt.length - 1; index >= 0; index--) {
    const role = (prompt[index] as { role?: unknown })?.role
    if (role === 'user') break
    if (role === 'assistant') steps++
  }
  return steps
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } })
}

function requestHeader(input: RequestInfo | URL, init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name) ?? (input instanceof Request ? input.headers.get(name) : null)
}

// Per chat and process: the stored credential for the request in flight, and
// gatewayFetch's rate-limit streak and Gateway's last scrubbed error.
interface ChatGateway {
  gatewaySession: SessionData | TrialCredential | null
  rateLimitStreak: number
  lastGatewayError: GatewayError | null
}
const MAX_CACHED_CHATS = 256
const chatGateways = new Map<string, ChatGateway>()
function rememberChatGateway(id: string, gateway: ChatGateway) {
  chatGateways.delete(id)
  chatGateways.set(id, gateway)
  if (chatGateways.size > MAX_CACHED_CHATS) chatGateways.delete(chatGateways.keys().next().value!)
}

function isPublicMetadataRequest(method: string, pathname: string): boolean {
  return method === 'GET' && (pathname === '/v1/models' || pathname.startsWith('/v1/models/') || pathname === '/coding-agent/v1/models' || pathname.startsWith('/coding-agent/v1/models/'))
}

function shouldCloseDraftAfter(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true
  return 'ok' in result ? (result as { ok?: unknown }).ok !== true : false
}

// Every model request uses the executing turn's recorded funding. With no usable
// credential the request fails: fx0 never falls back to the deployment's key.
// Public model metadata, which libfx reads without a session, goes out bare.
// `sender` is the parent turn, or one subagent run: all of them share the turn's
// MAX_TURN_MODEL_STEPS, so subagents cannot multiply what one turn spends.
function chatFetch(
  chatId: () => Promise<string | null>,
  executionTurn: () => number | undefined,
  sender = 'parent',
  watchDraft?: ChatRuntime['watchDraft'],
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const publicMetadata = isPublicMetadataRequest(method, url.pathname)
    const turn = publicMetadata ? undefined : executionTurn()
    const id = publicMetadata ? null : await chatId()
    const modelRequest = method === 'POST' && url.pathname.endsWith('/language-model')
    const inspected = modelRequest ? inspectModelBody(init?.body) : null
    const limited = () => {
      log(id ?? 'unknown', 'turn:step-limit', { steps: MAX_TURN_MODEL_STEPS, sender: sender === 'parent' ? 'parent' : 'subagent' })
      return jsonError(400, STEP_LIMIT)
    }
    // A conversation that already shows the limit stops at once, with no stored state;
    // the turn's shared budget below also counts its subagents and survives a crash.
    if (inspected && inspected.steps > MAX_TURN_MODEL_STEPS) return limited()
    const gateway: ChatGateway = (id && chatGateways.get(id)) || { gatewaySession: null, rateLimitStreak: 0, lastGatewayError: null }
    let observer: DesignDraftObserver | undefined
    if (id) {
      rememberChatGateway(id, gateway)
      // All three use the same executing turn; reserving its preview and its step adds
      // no serial round trip to the funding lookup before the model request starts.
      const [funding, draft, steps] = await Promise.all([
        readExecutionFunding(id, turn),
        turn && modelRequest ? storedDraftObserver(id, turn).catch(() => undefined) : undefined,
        turn && inspected ? turnBudget().reserve(id, turn, inspected.stepName(sender)) : 0,
      ])
      if (steps > MAX_TURN_MODEL_STEPS) return limited()
      // The request fails below with "sign in again"; the log says why, with
      // the turn and reason only, never a credential.
      if (!funding.ok && modelRequest) log(id, 'funding:refused', { turn: turn ?? null, reason: funding.refused })
      const credential = funding.ok ? funding.credential : null
      gateway.gatewaySession = !credential ? null : 'kind' in credential ? credential : { ...credential, email: '', loginAt: 0, isLoggedIn: true }
      observer = modelRequest && watchDraft ? watchDraft(draft) : draft
    }
    try {
      const asText = modelRequest && !!gateway.gatewaySession && !('kind' in gateway.gatewaySession) &&
        streamsDesignAsText(requestHeader(input, init, 'ai-language-model-id'))
      return await gatewayFetch(gateway, asText ? textDesignFetch(fetch) : fetch, observer)(input, init)
    } catch (error) {
      // No stored credential, or one too close to expiry to start a request.
      if (error instanceof AuthError) return gateway.gatewaySession && 'kind' in gateway.gatewaySession
        ? jsonError(error.status, error.message) : jsonError(401, SIGN_IN_AGAIN)
      throw error
    }
  }
}

const libfxChats = new Map<string, string>()
function rememberLibfxChat(sessionId: string, chatId: string) {
  libfxChats.delete(sessionId)
  libfxChats.set(sessionId, chatId)
  if (libfxChats.size > MAX_CACHED_CHATS) libfxChats.delete(libfxChats.keys().next().value!)
}
async function chatOfRequest(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null
  const cached = libfxChats.get(sessionId)
  if (cached) return cached
  const chatId = await chatOfLibfxSession(sessionId)
  if (chatId) rememberLibfxChat(sessionId, chatId)
  return chatId
}

// Reads are safe to run twice after a crash; publishing the same document twice
// is too. Edits, questions and subagents are not, so libfx tells the model a
// call cut off by a crash may have run instead of running it again.
const IDEMPOTENT = new Set(['read_design', 'publish_design', 'screenshot_design', 'web_fetch', 'read_tool_result', 'capability_search'])
// A tool that writes never runs beside another call. screenshot_design uses per-cid
// keys in Redis and a FIFO queue in the tab, so it can run beside read tools.
const WRITES = new Set(['publish_design', 'edit_design', 'ask_user_question'])

function turnContext(ctx: FxToolContext): TurnContext {
  const context = ctx.context as Partial<TurnContext> | undefined
  if (typeof context?.chatId !== 'string' || typeof context.turnId !== 'number') {
    throw new Error('fx0 tool called without its chat context')
  }
  return { chatId: context.chatId, turnId: context.turnId }
}

// One set of tool definitions for every chat. Each call builds its own chat's
// host from the context libfx passes, then runs that chat's tool.
function chatTools(runtime: ChatRuntime, allowSubagent: boolean): FxAgentHostTool[] {
  const definitions = createTools(templateHost, { allowSubagent })
  return definitions.map((definition) => ({
    ...definition,
    idempotent: IDEMPOTENT.has(definition.name),
    writes: WRITES.has(definition.name),
    async execute(input: unknown, ctx: FxToolContext) {
      const { chatId, turnId } = turnContext(ctx)
      const host = await runtime.toolHost(chatId, turnId, ctx.signal, { hydrate: definition.name === 'subagent' })
      const tool = createTools(host, { allowSubagent }).find((candidate) => candidate.name === definition.name)
      if (!tool) throw new Error(`unknown tool ${definition.name}`)
      let closeDraft = definition.name === 'publish_design'
      try {
        const result = await tool.execute(input, ctx)
        if (closeDraft && !shouldCloseDraftAfter(result)) closeDraft = false
        return result
      } finally {
        if (closeDraft) await closeDraftCall(chatId, ctx.executionId).catch(() => {})
      }
    },
  }))
}

// Definitions only: createTools reads names, descriptions and schemas from it.
const templateHost = new Proxy({} as ToolHost, {
  get() {
    return () => { throw new Error('tool definitions do not run') }
  },
})

// The durable agent this process runs every chat's turns with. Its own model and
// instructions are defaults; each chat's prompt carries the chat's settings.
export function durableAgent(runtime: ChatRuntime, instructions: string): FxAgent {
  const g = globalThis as unknown as { __fx0LibfxAgent?: FxAgent }
  if (g.__fx0LibfxAgent) return g.__fx0LibfxAgent
  const drafts = createDraftContext()
  const catalog = teamCatalog()
  g.__fx0LibfxAgent = createFxAgent({
    // Require the N-API addon instead of silently falling back to WASM when the
    // optional @libfx/libfx-* package is missing (darwin/linux x64/arm64 are covered).
    backend: 'native',
    // No durability option: libfx picks its default, Vercel's World and Queues
    // on Vercel and local files elsewhere. On Vercel a prompt runs its turn in
    // the request that sent it, with no queue hop, and Vercel Queues keeps the
    // prompt as a backstop until after that request's time limit.

    // Placeholder: chatFetch sets each request's credential, and fx0 never uses
    // libfx's environment or OIDC fallback.
    apiKey: 'session-authenticated',
    fetch: catalog.wrap((input, init) => {
      const id = requestHeader(input, init, 'x-session-id')
      return chatFetch(() => chatOfRequest(id), () => drafts.turn(id), 'parent', runtime.watchDraft)(input, init)
    }),
    onEvent: event => { drafts.observe(event); catalog.observe(event) },
    // Hooks run synchronously before a restored engine starts its next request.
    hooks: { onEvent: event => drafts.observe(event) },
    model: DEFAULT_MODEL,
    instructions,
    tools: [...chatTools(runtime, true), { name: 'web_search', providerExecuted: true }],
  })
  return g.__fx0LibfxAgent
}

type Settings = { model: string; effort: string; fast: boolean }

function chatModel(host: SessionState, sponsored = false, settings: Settings = storedSettings(host)) {
  if (sponsored) return { id: TRIAL_MODEL, effort: 'low' as FxEffort, fast: true }
  return { id: settings.model, effort: settings.effort as FxEffort, fast: settings.fast }
}

// The chat's settings for the turns its next prompts start. Omit instructions when
// unchanged from the agent default so libfx does not duplicate them into every input event.
export function chatSessionOptions(host: SessionState, instructions: string | undefined, turnId: number, sponsored = false, settings?: Settings) {
  return {
    model: chatModel(host, sponsored, settings),
    ...(instructions !== undefined ? { instructions } : {}),
    context: { chatId: host.id, turnId } satisfies TurnContext,
  }
}

// The chat's libfx session, created on its first prompt.
export async function chatSession(
  agent: FxAgent,
  host: SessionState,
  libfxSessionId: string | null,
  instructions: string | undefined,
  turnId: number,
  sponsored = false,
  settings?: Settings,
): Promise<{ session: FxSession; libfxSessionId: string }> {
  const id = libfxSessionId ?? await bindLibfxSession(host.id, await agent.newSessionId())
  rememberLibfxChat(id, host.id)
  return { session: agent.session(id, chatSessionOptions(host, instructions, turnId, sponsored, settings)), libfxSessionId: id }
}

// Preload the native N-API addon during /api/warm so the first turn skips sync dlopen.
let nativePrewarm: Promise<unknown> | null = null
export function prewarmNativeBackend(): Promise<unknown> {
  nativePrewarm ??= import('libfx/node')
    .then((mod) => (mod as { getBackendInfo?: (options: { backend: 'native' }) => Promise<unknown> }).getBackendInfo?.({ backend: 'native' }))
    .catch(() => { nativePrewarm = null })
  return nativePrewarm
}

// A subagent is an ordinary in-memory engine inside its tool call, billed to the
// same chat and counted in the parent turn's steps. A crash mid-call is the
// parent's to recover: subagent is not idempotent, so libfx tells the model the
// call may have run; a run the model starts again counts as a new one.
export async function runSubagent(
  runtime: ChatRuntime,
  host: SessionState,
  turnId: number,
  instructions: string,
  task: string,
  signal: AbortSignal,
): Promise<string> {
  const chatId = host.id
  const [funding, active] = await Promise.all([readExecutionFunding(chatId, turnId), getActiveTurn(chatId)])
  // The parent turn's settings, even if the chat's were changed since it started.
  const pinned = active?.id === turnId ? active.settings : undefined
  const credential = funding.ok ? funding.credential : null
  const model = pinned
    ? chatModel(host, false, pinned)
    : credential && 'kind' in credential
      ? chatModel(host, true)
      : chatModel(host, false, await admittedTeamSettings(chatId, turnId) ?? await resolveTeamSettings(host.preferredModel, storedSettings(host), credential))
  const engine = await createFxEngine({
    backend: 'native',
    apiKey: 'session-authenticated',
    fetch: teamCatalog().wrap(chatFetch(async () => chatId, () => turnId, `subagent:${crypto.randomUUID()}`, runtime.watchDraft), model.id),
    model,
    instructions,
    tools: [
      ...createTools(await runtime.toolHost(chatId, turnId, signal, { hydrate: false }), { allowSubagent: false }).map(tool => ({
        ...tool,
        idempotent: IDEMPOTENT.has(tool.name),
        writes: WRITES.has(tool.name),
        async execute(input: unknown, ctx: FxToolContext) {
          let closeDraft = tool.name === 'publish_design'
          try {
            const result = await tool.execute(input, ctx)
            if (closeDraft && !shouldCloseDraftAfter(result)) closeDraft = false
            return result
          } finally {
            if (closeDraft) await closeDraftCall(chatId, ctx.executionId).catch(() => {})
          }
        },
      })),
      { name: 'web_search', providerExecuted: true },
    ],
  })
  try {
    const turn = engine.prompt(task, { signal })
    let text = ''
    for await (const event of turn) {
      if (event.type === 'text_delta') text += event.delta
    }
    const result = await turn.result
    if (result.stopReason === 'refused') throw new Error('the model refused the task')
    return text || '(subagent finished with no text output; check its tool calls above)'
  } finally {
    await engine.close().catch(() => {})
  }
}
