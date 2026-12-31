import { initBotId } from 'botid/client/core'

let initialized = false

export function ensureBotId(): void {
  if (initialized || typeof document === 'undefined') return
  initialized = true
  initBotId({ protect: [{ path: '/api/prompt', method: 'POST' }] })
}
