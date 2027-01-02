// Pure model defaults and step limits, free of session/Redis/Neon imports so
// routes such as /api/models do not pull the runtime stack on cold start.
export const DEFAULT_MODEL = 'anthropic/claude-opus-5.5-fast'

// Preferred over DEFAULT_MODEL by the teams whose own Gateway catalog lists it.
// FX0_TEAM_MODEL replaces it, and an empty value turns it off. FX0_MODEL, which
// pins one default for everyone, turns it off too.
export const TEAM_DEFAULT_MODEL = 'spacexai/grok-5'

export function teamDefaultModel(): string | null {
  if (process.env.FX0_MODEL) return null
  return (process.env.FX0_TEAM_MODEL ?? TEAM_DEFAULT_MODEL).trim() || null
}

// What the page tells the composer about the viewer's billing team.
export interface TeamModel {
  id: string
  available: boolean
  efforts: string[]
  fast: boolean
}

export interface TeamModelBoot { id: string; resolved: Promise<TeamModel | null> }

// The model a choice runs on for this team, as resolveTeamSettings decides it.
export function teamModelChoice(chosen: string, fallback: string, team: TeamModel | null): string {
  if (!team) return chosen || fallback
  if (chosen && chosen !== team.id) return chosen
  return team.available ? team.id : fallback
}

// libfx leaves step budgets to the host. Without this cap, a turn or subagent that
// keeps calling tools would run, and bill, until the function times out. The
// agent's fetch enforces it (libfx-agent.ts).
export const MAX_TURN_MODEL_STEPS = 64
