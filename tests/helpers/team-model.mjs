export const TEAM_MODEL = 'spacexai/grok-5'
export const teamEntry = { id: TEAM_MODEL, type: 'language', tags: ['reasoning', 'tool-use', 'vision'], reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'max'] }] }
export const publicCatalog = { data: [{ id: 'anthropic/claude-opus-5.5-fast', type: 'language', reasoning_options: [{ type: 'effort', values: ['low', 'high'] }] }] }

// Turns the team default on; only `granted` teams see it in their catalog.
export async function enableTeamModel(t, granted = ['team_a']) {
  const { clearTeamModelCache } = await import('../../lib/team-model.ts')
  const previous = process.env.FX0_TEAM_MODEL
  process.env.FX0_TEAM_MODEL = TEAM_MODEL
  globalThis.__teamModelStore = new Map()
  clearTeamModelCache()
  t.after(() => {
    if (previous === undefined) delete process.env.FX0_TEAM_MODEL; else process.env.FX0_TEAM_MODEL = previous
    delete globalThis.__teamModelStore
    clearTeamModelCache()
  })
  const lookups = []
  const gateway = { lookups, fail: false, clear: clearTeamModelCache }
  gateway.catalog = (input, init) => {
    const url = new URL(String(input))
    const team = url.searchParams.get('teamId')
    const authorization = new Headers(init?.headers).get('authorization')
    if (!team) return Response.json(publicCatalog)
    lookups.push({ team, authorization })
    if (gateway.fail) return new Response('nope', { status: 500 })
    return Response.json({ data: [...publicCatalog.data, { id: 'private/other', type: 'language' }, ...(granted.includes(team) ? [teamEntry] : [])] })
  }
  return gateway
}
