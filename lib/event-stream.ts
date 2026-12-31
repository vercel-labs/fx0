import type { StreamItem } from './events'
import { localEvents, readEvents } from './journal'
import { readDraft, type DraftCursor } from './draft-store'
import { log, registry } from './session'
// @ts-expect-error Node strip-types tests require the source extension.
import { signCaptureToken } from './capture-token.ts'

interface EventStreamOptions {
  afterSeq?: number
  // Longest idle gap between journal reads. A prompt's own stream keeps it short so
  // the first token after a long think lands fast; idle chat streams back off further.
  maxIdleMs?: number
  // Ends the stream cleanly after this long, so its function returns before the
  // platform's duration limit kills it. The client reconnects from its last seq.
  maxLifetimeMs?: number
  // Seeds the active-turn polling cadence before turn_start is seen (e.g. on /api/prompt).
  initialRunning?: boolean
  // Async check run alongside the first poll so a reconnecting /api/events stream
  // stays at the active cadence mid-turn without adding an RTT before headers.
  seedRunning?: () => Promise<boolean>
  signal?: AbortSignal
  closeWhen?: (item: StreamItem) => boolean
  wake?: () => void
}

interface DeliveryTiming {
  journalReadMs: number
  draftReadMs?: number
  pollScheduledDelayMs: number
}

export function createSessionEventStream(sessionId: string, options: EventStreamOptions = {}): ReadableStream<string> {
  let cursor = Math.max(0, options.afterSeq ?? 0)
  let stopped = false
  let pollDelayMs = 100
  let pollScheduledDelayMs = 0
  let pollingEvents = false
  let pollEventsAgain = false
  let pollEventsTimer: ReturnType<typeof setTimeout> | null = null
  let pollingDraft = false
  let pollDraftAgain = false
  let draftChecked = false
  let pendingDraft: Awaited<ReturnType<typeof readDraft>> | null = null
  let lastDraftReadMs: number | undefined
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let wakeTimer: ReturnType<typeof setInterval> | null = null
  let lifetimeTimer: ReturnType<typeof setTimeout> | null = null
  let onLocal: ((item: StreamItem) => void) | null = null
  let onLive: ((item: StreamItem) => void) | null = null
  let onAbort: (() => void) | null = null
  let draftCursor: DraftCursor | undefined
  let draftBytes = 0
  let running = options.initialRunning === true
  let sawTerminal = false
  let activeTurnId: number | null = null

  const stopTimers = () => {
    stopped = true
    pendingDraft = null
    if (pollEventsTimer) clearTimeout(pollEventsTimer)
    pollEventsTimer = null
    if (heartbeat) clearInterval(heartbeat)
    if (wakeTimer) clearInterval(wakeTimer)
    if (lifetimeTimer) clearTimeout(lifetimeTimer)
    if (onLocal) localEvents.off(sessionId, onLocal)
    if (onLive) localEvents.off(`${sessionId}:live`, onLive)
    if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort)
  }

  return new ReadableStream<string>({
    start(controller) {
      if (options.signal?.aborted) {
        stopTimers()
        try { controller.close() } catch { /* already closed */ }
        return
      }
      // Every write goes through here, so nothing is written once the stream has
      // stopped: a closed or cancelled controller throws on enqueue.
      const send = (chunk: string) => {
        if (stopped) return
        try {
          controller.enqueue(chunk)
        } catch {
          stopTimers()
        }
      }
      const close = () => {
        if (stopped) return
        stopTimers()
        try { controller.close() } catch { /* already closed */ }
      }
      const shortenPoll = () => {
        pollDelayMs = 100
        if (!stopped && !pollingEvents && pollEventsTimer && pollScheduledDelayMs > 100) {
          clearTimeout(pollEventsTimer)
          pollScheduledDelayMs = 100
          pollEventsTimer = setTimeout(pollEventsSoon, 100, 100)
        }
      }
      // Delivery is in seq order and exactly once: the cursor only advances, and any
      // item at or below it, from either source, has already been sent.
      const deliver = (item: StreamItem, source: 'local' | 'poll', timing?: DeliveryTiming): boolean => {
        if (typeof item.seq === 'number') {
          if (item.seq <= cursor) return false
          cursor = item.seq
        }
        if (item.type === 'turn_start') {
          running = true
          sawTerminal = false
          if (typeof item.turnId === 'number') activeTurnId = item.turnId
          shortenPoll()
        }
        if (
          item.type === 'done' ||
          (item.type === 'error' && (item.turnId == null || activeTurnId == null || item.turnId === activeTurnId))
        ) {
          running = false
          sawTerminal = true
          activeTurnId = null
        }
        let wire: StreamItem = item
        if (
          item.type === 'artifact' &&
          typeof item.artifactRevision === 'number' &&
          item.artifactRevision > 0 &&
          (item.at == null || Date.now() - item.at < 30_000)
        ) {
          const specToken = signCaptureToken(sessionId, String(item.artifactRevision), 'spec')
          const hintWidth = registry().get(sessionId)?.lastCaptureWidth
          if (specToken || hintWidth) {
            wire = { ...item, ...(specToken ? { captureToken: specToken } : {}), ...(hintWidth ? { captureWidth: hintWidth } : {}) }
          }
        }
        send(`id: ${item.seq ?? ''}\ndata: ${JSON.stringify(wire)}\n\n`)
        if (!stopped && item.type === 'capture') {
          log(sessionId, 'capture:delivery', {
            source, seq: item.seq, cid: item.cid, writerInstance: item.instance,
            // Cross-instance wall clocks can differ; this is not a measured duration.
            eventAgeWallEstimateMs: typeof item.at === 'number' ? Date.now() - item.at : undefined,
            ...timing,
          })
        }
        if (options.closeWhen?.(item)) {
          close()
          return true
        }
        return false
      }
      const deliverDraft = (draft: Awaited<ReturnType<typeof readDraft>>, source: 'local' | 'poll' = 'poll') => {
        if (!draft || stopped) return
        if (draftCursor) {
          if (draft.cursor.revision < draftCursor.revision) return
          if (
            draft.cursor.id === draftCursor.id &&
            (draftCursor.closed || (!draft.cursor.closed && draft.cursor.count <= draftCursor.count))
          ) return
        }
        draftCursor = draft.cursor
        draftBytes = draft.item.draftClosed ? 0 : (draft.item.draftOffset ?? 0) + (draft.item.delta?.length ?? 0)
        if (!draft.item.draftClosed && !running) {
          running = true
          sawTerminal = false
          shortenPoll()
        }
        deliver(draft.item, source)
      }
      // A failed journal read ends the stream with an error line, unless the stream
      // already ended while the read was pending: the client left, or a terminal
      // item closed it.
      const fail = (error: unknown) => {
        if (stopped) return
        send(`data: ${JSON.stringify({ type: 'error', text: `event journal unavailable: ${String((error as Error)?.message ?? error)}` })}\n\n`)
        close()
      }
      // Draft reads run on their own in-flight guard so a stalled readDraft (up to 1.5s)
      // never blocks the current or next journal poll. If a draft settles while a journal
      // poll is in flight, it is buffered until that poll's items are delivered so journal
      // events always precede draft bytes from the same tick.
      const startDraftRead = () => {
        if (stopped) return
        if (pollingDraft) {
          pollDraftAgain = true
          return
        }
        pollingDraft = true
        draftChecked = true
        lastDraftReadMs = undefined
        const started = performance.now()
        void readDraft(sessionId, draftCursor).catch(() => null).then((draft) => {
          if (stopped) return
          lastDraftReadMs = Math.round(performance.now() - started)
          if (draft) {
            if (pollingEvents) pendingDraft = draft
            else deliverDraft(draft)
          }
        }).finally(() => {
          pollingDraft = false
          if (!stopped && pollDraftAgain) {
            pollDraftAgain = false
            startDraftRead()
          }
        })
      }
      // Every journal poll starts here, so no poll's failure goes unhandled.
      const pollEventsSoon = (scheduledDelayMs = 0) => {
        void pollEvents(scheduledDelayMs).catch(fail)
      }
      const pollEvents = async (scheduledDelayMs: number) => {
        if (stopped) return
        if (pollingEvents) {
          pollEventsAgain = true
          return
        }
        pollingEvents = true
        if (pollEventsTimer) clearTimeout(pollEventsTimer)
        pollEventsTimer = null
        let hadDraft = false
        try {
          lastDraftReadMs = undefined
          if (running || !draftChecked) startDraftRead()
          const started = performance.now()
          const items = await readEvents(sessionId, cursor)
          if (stopped) return
          const journalReadMs = Math.round(performance.now() - started)
          const timing: DeliveryTiming = {
            journalReadMs,
            ...(lastDraftReadMs === undefined ? {} : { draftReadMs: lastDraftReadMs }),
            pollScheduledDelayMs: scheduledDelayMs,
          }
          for (const item of items) {
            if (stopped || deliver(item, 'poll', timing)) return
          }
          if (stopped) return
          if (pendingDraft) {
            const ready = pendingDraft
            pendingDraft = null
            hadDraft = true
            deliverDraft(ready)
          }
          if (stopped) return
          pollDelayMs = items.length > 0 || hadDraft ? 100 : Math.min(running ? 150 : options.maxIdleMs ?? 1000, Math.ceil(pollDelayMs * 1.5))
        } finally {
          pollingEvents = false
        }
        if (stopped) return
        if (pollEventsAgain) {
          pollEventsAgain = false
          pollEventsSoon(0)
          return
        }
        pollScheduledDelayMs = pollDelayMs
        pollEventsTimer = setTimeout(pollEventsSoon, pollDelayMs, pollDelayMs)
      }

      // Same-process commits arrive here as they land. The next item in sequence is
      // delivered at once (and shortens any long armed idle timer); a gap means another
      // instance wrote in between, so read the journal now instead of waiting.
      onLocal = (item) => {
        if (stopped || typeof item.seq !== 'number' || item.seq <= cursor) return
        if (item.seq === cursor + 1) {
          deliver(item, 'local')
          shortenPoll()
        } else {
          pollEventsSoon(0)
        }
      }
      localEvents.on(sessionId, onLocal)
      // Deliver contiguous same-process draft chunks directly without an extra Redis read;
      // fall back to readDraft on empty pings, gaps, or while a journal poll is in flight.
      onLive = (item) => {
        if (stopped || item.type !== 'design_draft') return
        if (
          !pollingEvents &&
          !item.draftClosed &&
          typeof item.draftId === 'string' &&
          typeof item.draftRevision === 'number' &&
          typeof item.turnId === 'number' &&
          typeof item.artifactRevision === 'number' &&
          typeof item.draftOffset === 'number' &&
          typeof item.delta === 'string'
        ) {
          const same = draftCursor?.id === item.draftId && !draftCursor.closed
          if (same && item.draftOffset + item.delta.length <= draftBytes) return
          const contiguous = same
            ? item.draftOffset === draftBytes
            : item.draftOffset === 0 && (!draftCursor || item.draftRevision > draftCursor.revision)
          if (contiguous) {
            deliverDraft({
              cursor: {
                id: item.draftId,
                count: same ? draftCursor!.count + 1 : 1,
                closed: false,
                revision: item.draftRevision,
                turnId: item.turnId,
                base: item.artifactRevision,
              },
              item,
            }, 'local')
            return
          }
        }
        startDraftRead()
      }
      localEvents.on(`${sessionId}:live`, onLive)
      if (options.signal) {
        onAbort = close
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (!running && options.seedRunning) {
        void options.seedRunning().then((active) => {
          if (active && !running && !sawTerminal && !stopped) {
            running = true
            shortenPoll()
            startDraftRead()
          }
        }).catch(() => {})
      }

      pollEventsSoon(0)
      heartbeat = setInterval(() => send(': ping\n\n'), 15_000)
      if (options.wake) {
        let lastWakeAt = Date.now()
        options.wake()
        wakeTimer = setInterval(() => {
          const now = Date.now()
          if (!running && now - lastWakeAt < 30_000) return
          lastWakeAt = now
          options.wake!()
        }, 5_000)
      }
      if (options.maxLifetimeMs) {
        lifetimeTimer = setTimeout(() => {
          send(': rotate\n\n')
          close()
        }, options.maxLifetimeMs)
      }
    },
    cancel() {
      stopTimers()
    },
  })
}
