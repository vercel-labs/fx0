// @ts-expect-error Node strip-types tests require the source extension.
import { DEFAULT_MODEL, teamDefaultModel, type TeamModel } from './models-config.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { readTeamModelCache, writeTeamModelCache } from './team-model-store.ts'

// The public catalog omits models Gateway grants to some teams only. This asks
// for the caller's own catalog and keeps just the one model fx0 prefers.

const CATALOG_URL = 'https://ai-gateway.vercel.sh/coding-agent/v1/models'
const LOOKUP_TIMEOUT_MS = 3_000
const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const FRESH_SECONDS = 10 * 60
const RETRY_MS = 30_000
// Outlives any turn, so a worker recovering one still has the entry.
const ENTRY_SECONDS = 7 * 24 * 60 * 60
const MAX_CACHED = 500

export interface CatalogEntry {
  id: string
  tags?: string[]
  reasoning_options?: { type?: string; values?: string[] }[]
  [key: string]: unknown
}

export interface TeamCredential { userId?: string; teamId?: string; accessToken?: string }

interface Verdict { entry: CatalogEntry | null }

interface State {
  verdicts: Map<string, { until: number; entry: CatalogEntry | null }>
  pending: Map<string, Promise<CatalogEntry | null>>
  entry: CatalogEntry | null
}

function state(): State {
  const g = globalThis as unknown as { __fx0TeamModel?: State }
  return g.__fx0TeamModel ??= { verdicts: new Map(), pending: new Map(), entry: null }
}

export function clearTeamModelCache(): void {
  delete (globalThis as unknown as { __fx0TeamModel?: State }).__fx0TeamModel
}

function entryFor(value: unknown, id: string): CatalogEntry | null {
  return value && typeof value === 'object' && (value as CatalogEntry).id === id ? value as CatalogEntry : null
}

function remember(key: string, entry: CatalogEntry | null, ms: number): void {
  const { verdicts } = state()
  verdicts.delete(key)
  verdicts.set(key, { until: Date.now() + ms, entry })
  if (verdicts.size > MAX_CACHED) verdicts.delete(verdicts.keys().next().value!)
  if (entry) state().entry = entry
}

class LookupError extends Error {}

async function readCatalog(response: Response): Promise<unknown[]> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new LookupError(`catalog ${response.status}`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new LookupError('empty catalog')
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_CATALOG_BYTES) {
      await reader.cancel().catch(() => {})
      throw new LookupError('catalog too large')
    }
    chunks.push(value)
  }
  const data = (JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as { data?: unknown } | null)?.data
  if (!Array.isArray(data) || data.length === 0) throw new LookupError('malformed catalog')
  return data
}

async function lookup(key: string, id: string, teamId: string, accessToken: string): Promise<CatalogEntry | null> {
  const cached = await readTeamModelCache(key).catch(() => null) as Verdict | null
  if (cached && typeof cached === 'object' && 'entry' in cached) {
    const entry = entryFor(cached.entry, id)
    remember(key, entry, 60_000)
    return entry
  }
  try {
    // App tokens act across teams, so the catalog needs the team in the query.
    const response = await fetch(`${CATALOG_URL}?teamId=${encodeURIComponent(teamId)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    })
    const data = await readCatalog(response)
    const entry = data.map((row) => entryFor(row, id)).find(Boolean) ?? null
    remember(key, entry, FRESH_SECONDS * 1000)
    await Promise.all([
      writeTeamModelCache(key, { entry } satisfies Verdict, FRESH_SECONDS),
      entry ? writeTeamModelCache(`entry:${id}`, entry, ENTRY_SECONDS) : null,
    ]).catch(() => {})
    return entry
  } catch (error) {
    const reason = error instanceof LookupError ? error.message : (error as Error)?.name ?? 'error'
    console.error(JSON.stringify({ at: new Date().toISOString(), event: 'team-model:unavailable', reason }))
    remember(key, null, RETRY_MS)
    return null
  }
}

/** The preferred model's catalog entry when this caller's team has it. Never throws. */
export async function teamModelEntry(credential: TeamCredential | null | undefined): Promise<CatalogEntry | null> {
  const id = teamDefaultModel()
  const { userId, teamId, accessToken } = credential ?? {}
  if (!id || !userId || !accessToken || !teamId?.startsWith('team_')) return null
  // Per user as well as team: Gateway access policies can bind to one user.
  const key = `${id}:${teamId}:${userId}`
  const { verdicts, pending } = state()
  const known = verdicts.get(key)
  if (known && known.until > Date.now()) return known.entry
  let active = pending.get(key)
  if (!active) {
    active = lookup(key, id, teamId, accessToken).finally(() => pending.delete(key))
    pending.set(key, active)
  }
  return active
}

function effortsOf(entry: CatalogEntry): string[] {
  const values = entry.reasoning_options?.find?.((option) => option?.type === 'effort')?.values
  return Array.isArray(values) ? values.filter((value) => typeof value === 'string') : []
}

const hasFast = (entry: CatalogEntry) => Array.isArray(entry.tags) && entry.tags.includes('fast')

export async function teamModelFor(credential: TeamCredential): Promise<TeamModel | null> {
  const id = teamDefaultModel()
  if (!id) return null
  const entry = await teamModelEntry(credential)
  return { id, available: !!entry, efforts: entry ? effortsOf(entry) : [], fast: entry ? hasFast(entry) : false }
}

/** Whether resolving this choice depends on the caller's team. */
export function dependsOnTeam(chosen: string | null | undefined): boolean {
  const id = teamDefaultModel()
  return !!id && (!chosen || chosen === id)
}

/**
 * The settings a paid turn runs with. No choice means the team's preferred model
 * when it has one; a choice of that model on a team without it falls back too.
 */
export async function resolveTeamSettings(
  chosen: string | null,
  settings: { model: string; effort: string; fast: boolean },
  credential: TeamCredential | null | undefined,
): Promise<{ model: string; effort: string; fast: boolean }> {
  if (!dependsOnTeam(chosen)) return settings
  const entry = await teamModelEntry(credential)
  if (!entry) return chosen ? { model: DEFAULT_MODEL, effort: 'low', fast: false } : settings
  return {
    model: entry.id,
    // libfx refuses an effort the model does not list, such as one remembered from another model.
    effort: effortsOf(entry).includes(settings.effort) ? settings.effort : 'default',
    fast: settings.fast && hasFast(entry),
  }
}

type Settings = { model: string; effort: string; fast: boolean }
const PIN_SECONDS = 24 * 60 * 60
const pinKey = (chatId: string, turnId: number) => `turn:${chatId}:${turnId}`

/**
 * Resolves a turn's settings at admission and pins them to the turn, so whoever
 * records it later never reaches a different answer from a newer lookup.
 */
export async function admitTeamSettings(chatId: string, turnId: number, chosen: string | null, settings: Settings, credential: TeamCredential | null | undefined): Promise<Settings> {
  if (!dependsOnTeam(chosen)) return settings
  const resolved = await resolveTeamSettings(chosen, settings, credential)
  await writeTeamModelCache(pinKey(chatId, turnId), resolved, PIN_SECONDS)
  return resolved
}

/** The settings admission pinned for this turn, or null when it pinned none. */
export async function admittedTeamSettings(chatId: string, turnId: number): Promise<Settings | null> {
  if (!teamDefaultModel()) return null
  const pinned = await readTeamModelCache(pinKey(chatId, turnId)) as Partial<Settings> | null
  return pinned && typeof pinned.model === 'string' && typeof pinned.effort === 'string' && typeof pinned.fast === 'boolean'
    ? { model: pinned.model, effort: pinned.effort, fast: pinned.fast } : null
}

async function knownEntry(id: string): Promise<CatalogEntry | null> {
  const local = entryFor(state().entry, id)
  if (local) return local
  const stored = entryFor(await readTeamModelCache(`entry:${id}`).catch(() => null), id)
  if (stored) state().entry = stored
  return stored
}

/**
 * libfx reads the catalog before it names the session, and refuses an effort for
 * a model missing from it. Its transport.start event, emitted just before that
 * request, names the model, so only engines for the preferred model get its entry.
 */
export function teamCatalog() {
  let next: string | null = null
  return {
    observe(event: { type: string; method?: unknown; model?: unknown }) {
      if (event.type === 'transport.start' && event.method === 'GET') next = typeof event.model === 'string' ? event.model : null
    },
    wrap(send: typeof fetch, fixedModel?: string): typeof fetch {
      return async (input, init) => {
        const model = fixedModel ?? next
        next = null
        const id = teamDefaultModel()
        if (!id || model !== id) return send(input, init)
        const url = new URL(input instanceof Request ? input.url : String(input))
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        if (method !== 'GET' || `${url.origin}${url.pathname}` !== CATALOG_URL) return send(input, init)
        const [response, entry] = await Promise.all([send(input, init), knownEntry(id)])
        if (!entry || !response.ok) return response
        const text = await response.text()
        try {
          const catalog = JSON.parse(text) as { data?: unknown[] }
          if (Array.isArray(catalog.data) && !catalog.data.some((row) => entryFor(row, id))) {
            return Response.json({ ...catalog, data: [...catalog.data, entry] })
          }
        } catch { /* libfx reports a malformed catalog itself. */ }
        return new Response(text, { status: response.status, headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' } })
      }
    },
  }
}
