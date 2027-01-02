// @ts-expect-error Node strip-types tests require the source extension.
import { prefixed, redis } from './journal.ts'

// Shared by every instance, so the prompt and a recovered turn reuse what the
// page already learned. Holds catalog metadata only, never a credential.
export async function readTeamModelCache(key: string): Promise<unknown> {
  return redis().get<unknown>(prefixed(`team-model:${key}`))
}

export async function writeTeamModelCache(key: string, value: unknown, seconds: number): Promise<void> {
  await redis().set(prefixed(`team-model:${key}`), JSON.stringify(value), { ex: seconds })
}
