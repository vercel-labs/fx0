import { initBotId } from 'botid/client/core'
import { SIGNED_IN_HINT_COOKIE, SIGN_OUT_PENDING_COOKIE } from './lib/session-cookies'

function hasCookie(name: string, value: string): boolean {
  try {
    return document.cookie.split(';').some((cookie) => cookie.trim() === `${name}=${value}`)
  } catch {
    return false
  }
}

// The server runs checkBotId() only for unauthenticated free-prompt requests
// (app/api/prompt/route.ts), so skipping client init for signed-in browsers only
// avoids loading the challenge script and intercepting /api/prompt; a forged hint
// cookie leaves the request without a BotID token and fails server verification.
if (typeof document !== 'undefined' && process.env.NEXT_PUBLIC_FX0_FREE_PROMPTS === '1' &&
    (!hasCookie(SIGNED_IN_HINT_COOKIE, '1') || hasCookie(SIGN_OUT_PENDING_COOKIE, '1'))) {
  initBotId({ protect: [{ path: '/api/prompt', method: 'POST' }] })
}
