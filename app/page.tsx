import { after, connection } from 'next/server.js'
import ChatApp, { type AccountBoot, type ChatBoot } from '../components/chat-app'
import type { PagePreference } from '../components/composer'
import { DEFAULT_MODEL } from '../lib/session'
import { teamDefaultModel, type TeamModel } from '../lib/models-config'
import { teamModelFor } from '../lib/team-model'
import type { SessionData } from '../lib/secure-session'
import { readSession, readTranscript } from '../lib/journal'
import { AuthError, assertSessionOwner, claimGuestSessions, validSessionId } from '../lib/accounts'
import { publicUser, requireUserSession } from '../lib/auth'
import { forgetGuestOwner, listOwnedSessions } from '../lib/route-auth'
import { compactTranscript } from '../lib/transcript'
import { DEFAULT_VIEW } from '../components/chat-state'
import { cookies, headers } from 'next/headers'
import { getGuestSession, guestUser, remainingFreePrompts, trialEnabled } from '../lib/trial'

async function loadAccount(onSession?: (session: SessionData) => void): Promise<AccountBoot> {
  await connection()
  const [guest, sessionResult] = await Promise.all([
    getGuestSession(),
    requireUserSession().then(
      (session) => ({ ok: true as const, session }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ])
  if (sessionResult.ok) {
    const { session } = sessionResult
    onSession?.(session)
    if (guest) {
      forgetGuestOwner(guest.userId)
      await claimGuestSessions(guest.userId, session.userId)
      forgetGuestOwner(guest.userId)
    }
    return { user: publicUser(session), team: session.teamSlug || session.teamId || null, freePrompts: null }
  }
  const { error } = sessionResult
  if (!(error instanceof AuthError) || error.status !== 401) throw error
  // Only a visitor without an account is offered free prompts.
  const freePrompts = trialEnabled() ? await remainingFreePrompts(await headers()).catch(() => null) : null
  return { user: guest ? guestUser(guest) : freePrompts !== null
    ? { id: 'guest:new', name: 'You', email: null, picture: null, guest: true } : null, team: null, freePrompts }
}

interface ResolvedChat { sessionId: string; missing: boolean }

function requestedSession(params: Awaited<PageProps<'/'>['searchParams']>): string | undefined {
  return Array.isArray(params.s) ? params.s[0] : params.s
}

async function resolveRequestedChat(account: Promise<AccountBoot>, searchParams: PageProps<'/'>['searchParams']): Promise<ResolvedChat> {
  const [{ user }, params] = await Promise.all([account, searchParams])
  if (!user || user.id === 'guest:new') return { sessionId: 'draft', missing: false }
  const requested = requestedSession(params)
  if (!requested) return { sessionId: 'draft', missing: false }
  if (!validSessionId(requested)) return { sessionId: 'draft', missing: true }
  try {
    await assertSessionOwner(user.id, requested)
  } catch (error) {
    if (!(error instanceof AuthError) || error.status !== 404) throw error
    return { sessionId: 'draft', missing: true }
  }
  return { sessionId: requested, missing: false }
}

async function loadChat(resolved: Promise<ResolvedChat>): Promise<ChatBoot> {
  const { sessionId, missing } = await resolved
  if (sessionId === 'draft') {
    return { sessionId: 'draft', snapshot: { transcript: compactTranscript([], DEFAULT_VIEW), summary: null }, now: Date.now(), missing }
  }
  return { sessionId, snapshot: await readTranscript(sessionId, after), now: Date.now(), missing: false }
}

// The model the page opens with, so the streamed HTML names it instead of the app
// default: an owned chat's stored settings (run in parallel with readTranscript
// once ownership passes), or for a new design the viewer's last picks in cookies.
async function loadPreference(resolved: Promise<ResolvedChat>, searchParams: PageProps<'/'>['searchParams']): Promise<PagePreference> {
  if (requestedSession(await searchParams)) {
    const { sessionId } = await resolved
    if (sessionId !== 'draft') {
      const stored = await readSession(sessionId)
      return { sessionId, model: stored?.preferredModel ?? '', effort: stored?.preferredEffort ?? '', fast: stored?.preferredFast ?? false }
    }
  }
  await connection()
  const jar = await cookies()
  return { sessionId: 'draft', model: jar.get('fx0-model')?.value ?? '', effort: jar.get('fx0-effort')?.value ?? '', fast: jar.get('fx0-fast')?.value === '1' }
}

// Consumers stream independently; only the chat awaits its ownership and journal.
export default function Page({ searchParams }: PageProps<'/'>) {
  // Streams on its own, so a cold catalog lookup never holds up the account or chat.
  let teamModel: Promise<TeamModel | null> = Promise.resolve(null)
  const account = loadAccount((session) => { teamModel = teamModelFor(session) })
  const sidebar = account.then(({ user }) => user && user.id !== 'guest:new' ? listOwnedSessions(user.id) : { sessions: [], nextCursor: null })
  const resolved = resolveRequestedChat(account, searchParams)
  const boot = loadChat(resolved)
  const teamModelId = teamDefaultModel()
  return <ChatApp account={account} sidebar={sidebar} boot={boot} preference={loadPreference(resolved, searchParams)} defaultModel={process.env.FX0_MODEL ?? DEFAULT_MODEL}
    teamModelBoot={teamModelId ? { id: teamModelId, resolved: account.then(() => teamModel, () => null) } : undefined} />
}
