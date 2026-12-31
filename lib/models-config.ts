// Pure model defaults and step limits, free of session/Redis/Neon imports so
// routes such as /api/models do not pull the runtime stack on cold start.
export const DEFAULT_MODEL = 'anthropic/claude-opus-5.5-fast'

// libfx leaves step budgets to the host. Without this cap, a turn or subagent that
// keeps calling tools would run, and bill, until the function times out. The
// agent's fetch enforces it (libfx-agent.ts).
export const MAX_TURN_MODEL_STEPS = 64
