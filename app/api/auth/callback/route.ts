import { randomBytes } from 'node:crypto'
import { unsealData } from 'iron-session'
import { NextResponse, type NextRequest } from 'next/server'
import { AuthError, claimGuestSessions, upsertAccount } from '@/lib/accounts'
import { getGrantedTeam, publicUser, type TeamProbe } from '@/lib/auth'
import { logTag } from '@/lib/auth-crypto'
import { getSessionOptions, sealSessionCookie, selectorCookie, type SessionData } from '@/lib/secure-session'
import { signedInHintCookie, signOutPendingCookie } from '@/lib/session-cookies'
import { verifyVercelIdToken } from '@/lib/auth-oidc'
import { GUEST_COOKIE, readGuestSession } from '@/lib/trial'
import {
  logAuth, logAuthFailure, requestOrigin, SIGN_IN_UNAVAILABLE_PATH, FLOW_COOKIE_NAME, FLOW_COOKIE_OPTIONS, FLOW_TTL_SECONDS, TOKEN_ENDPOINT,
  isLoginId, SESSION_COOKIE_NAME, validOAuthFlow, validOAuthTokens, type OAuthFlow,
} from '@/lib/auth-protocol'

export async function GET(request: NextRequest) {
  // Read first: request data keeps this handler out of the build's prerender.
  const params = request.nextUrl.searchParams
  let response: NextResponse
  let origin: string | undefined
  let consentRetry = false
  const sessionCookies: string[] = []
  try {
    origin = requestOrigin(request)
    const clientId = process.env.VERCEL_OAUTH_CLIENT_ID
    const clientSecret = process.env.VERCEL_OAUTH_CLIENT_SECRET
    if (!clientId || !clientSecret) throw new Error('OAuth is not configured')
    const sealedFlow = request.cookies.get(FLOW_COOKIE_NAME)?.value
    if (params.has('error') || !params.get('code') || !sealedFlow) throw new AuthError(400, 'Sign in failed')
    const flow = await unsealData<Partial<OAuthFlow>>(sealedFlow, { password: getSessionOptions().password, ttl: FLOW_TTL_SECONDS })
    if (!validOAuthFlow(flow, params.get('state'))) throw new AuthError(400, 'Sign in failed')

    const exchanged = await fetch(TOKEN_ENDPOINT, {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
        client_secret: clientSecret, code: params.get('code')!, code_verifier: flow.codeVerifier,
        redirect_uri: `${origin}/api/auth/callback` }),
    })
    if (!exchanged.ok) throw new AuthError(401, 'Sign in failed')
    const tokens: unknown = await exchanged.json()
    if (!validOAuthTokens(tokens) || typeof tokens.id_token !== 'string' || !tokens.refresh_token) {
      throw new AuthError(401, 'Sign in failed')
    }
    const expiresAt = Date.now() + tokens.expires_in * 1000
    const identity = await verifyVercelIdToken(tokens.id_token, { clientId, nonce: flow.nonce })
    const probes: TeamProbe[] = []
    const team = await getGrantedTeam(tokens.access_token, probes).catch((error: unknown) => {
      if (!(error instanceof AuthError) || error.status !== 403) throw error
      // Vercel skips its consent page for an app the user already authorized, so
      // a team that needs a fresh SSO or Gateway grant is never offered again and
      // every probe is refused. Forcing the consent page once lets the user grant
      // it; a sign-in that already forced it shows the error.
      consentRetry = flow.consent !== true
      const statuses: Record<string, number> = {}
      for (const { status } of probes) statuses[status] = (statuses[status] ?? 0) + 1
      logAuth('auth:callback:no-gateway-team', { user: logTag('user', identity.userId), consent: flow.consent === true,
        retry: consentRetry, teams: probes.length, statuses, probes: probes.slice(0, 20) }, 'error')
      throw error
    })
    const session: SessionData = { ...identity, ...team, loginId: randomBytes(16).toString('hex'), loginAt: Date.now(),
      accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt, isLoggedIn: true }
    // Parent-owned account persistence receives identity only, never credentials.
    await upsertAccount(publicUser(session))
    // Seal session cookies before claiming guest chats so a sealing failure leaves
    // fx0_guest and guest ownership untouched for retry.
    const cookie = await sealSessionCookie(session)
    const selector = selectorCookie(session.loginId)
    // Clearing the prior cookie is best effort; never revoke an ongoing grant.
    // A late refresh can recreate it, but cannot change this new selector.
    const previous = request.cookies.get(SESSION_COOKIE_NAME)?.value
    const previousCookie = request.nextUrl.origin === origin && isLoginId(previous) && previous !== session.loginId
      ? await sealSessionCookie(null, previous)
      : null
    const secure = process.env.NODE_ENV === 'production'
    const pendingCookies = [
      ...(previousCookie ? [previousCookie.setCookie] : []),
      selector.setCookie,
      cookie.setCookie,
      signedInHintCookie(true, secure),
      signOutPendingCookie(false, secure),
    ]
    // Claim same-origin guest chats now so the redirect clears fx0_guest instead of
    // repeating UPDATEs on SSR and parallel first API calls. On failure, leave
    // fx0_guest intact so app/page.tsx and withChatRoute retry.
    const rawGuest = request.nextUrl.origin === origin ? request.cookies.get(GUEST_COOKIE)?.value : undefined
    if (rawGuest) {
      try {
        const guest = await readGuestSession(rawGuest)
        if (guest) {
          const { forgetGuestOwner } = await import('@/lib/route-auth')
          forgetGuestOwner(guest.userId)
          await claimGuestSessions(guest.userId, session.userId)
          forgetGuestOwner(guest.userId)
        }
        pendingCookies.push(`${GUEST_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`)
      } catch { /* Keep fx0_guest so SSR/chat routes retry claiming. */ }
    }
    response = NextResponse.redirect(new URL('/', origin))
    logAuth('auth:login', { user: logTag('user', session.userId), login: logTag('login', session.loginId), rt: logTag('refresh', tokens.refresh_token),
      replaced: isLoginId(previous) && previous !== session.loginId ? logTag('login', previous) : null })
    sessionCookies.push(...pendingCookies)
  } catch (error) {
    logAuthFailure('auth:callback:failed', error)
    response = !origin
      ? new NextResponse(null, { status: 307, headers: { Location: SIGN_IN_UNAVAILABLE_PATH } })
      : consentRetry
        ? NextResponse.redirect(new URL('/api/auth/signin?reauth=true', origin))
        : NextResponse.redirect(new URL(`/login?error=${error instanceof AuthError && error.status === 403 ? 'team_access' : 'signin_failed'}`, origin))
  }
  // All exits, including provider denial, malformed state, and config errors.
  response.cookies.set(FLOW_COOKIE_NAME, '', { ...FLOW_COOKIE_OPTIONS, maxAge: 0 })
  for (const cookie of sessionCookies) response.headers.append('set-cookie', cookie)
  response.headers.set('Cache-Control', 'no-store')
  return response
}
