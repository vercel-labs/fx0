import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Keep the journal, draft store, and session logger isolated from real services.
const fake = globalThis.__fx0EventStream = { localEvents: new EventEmitter(), reads: 0, read: null, readDraft: null, logs: [] }
const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`
const fakes = {
  './journal': dataUrl(`export const localEvents = globalThis.__fx0EventStream.localEvents
export const readEvents = async () => { const fake = globalThis.__fx0EventStream; fake.reads += 1; return fake.read ? fake.read() : [] }`),
  './draft-store': dataUrl('export const readDraft = async (...args) => globalThis.__fx0EventStream.readDraft?.(...args) ?? null'),
  './session': dataUrl('export const log = (session, event, detail) => globalThis.__fx0EventStream.logs.push({ session, event, ...detail }); export const registry = () => new Map()'),
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/lib/event-stream.ts') && fakes[specifier]) return { url: fakes[specifier], shortCircuit: true }
  return next(specifier, context)
} })
const { createSessionEventStream } = await import('../lib/event-stream.ts')

test('a stream with a lifetime emits a rotate comment before ending and stops reading and listening', async () => {
  const started = Date.now()
  const reader = createSessionEventStream('chat-a', { maxLifetimeMs: 80 }).getReader()
  assert.equal(fake.localEvents.listenerCount('chat-a'), 1)
  assert.deepEqual(await reader.read(), { value: ': rotate\n\n', done: false })
  const { done } = await reader.read()
  assert.equal(done, true)
  assert.ok(Date.now() - started >= 70)
  assert.equal(fake.localEvents.listenerCount('chat-a'), 0)
  assert.equal(fake.localEvents.listenerCount('chat-a:live'), 0)
  const reads = fake.reads
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(fake.reads, reads)
})

function pendingRead(t) {
  let fail
  fake.read = () => new Promise((_resolve, reject) => { fail = reject })
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    fake.read = null
    process.off('unhandledRejection', onUnhandled)
  })
  return {
    unhandled,
    async fail() {
      fail(new Error('redis down'))
      await new Promise((resolve) => setTimeout(resolve, 50))
    },
  }
}

test('a read that fails after the client left is dropped, not left unhandled', async (t) => {
  const read = pendingRead(t)
  const reader = createSessionEventStream('chat-left').getReader()
  assert.equal(fake.localEvents.listenerCount('chat-left'), 1)
  await reader.cancel()
  await read.fail()
  assert.deepEqual(read.unhandled, [])
  const reads = fake.reads
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(fake.reads, reads, 'a stopped stream reads no more')
})

test('a read that fails after a terminal item closed the stream is dropped, not left unhandled', async (t) => {
  const read = pendingRead(t)
  const reader = createSessionEventStream('chat-ended', { closeWhen: (item) => item.type === 'done' }).getReader()
  fake.localEvents.emit('chat-ended', { type: 'done', seq: 1, turnId: 1 })
  const { value } = await reader.read()
  assert.match(value, /"type":"done"/)
  assert.equal((await reader.read()).done, true)
  await read.fail()
  assert.deepEqual(read.unhandled, [])
})

test('a read that fails while the stream is open still ends it with an error line', async (t) => {
  const read = pendingRead(t)
  const reader = createSessionEventStream('chat-open').getReader()
  await read.fail()
  const { value } = await reader.read()
  assert.equal(value, `data: ${JSON.stringify({ type: 'error', text: 'event journal unavailable: redis down' })}\n\n`)
  assert.equal((await reader.read()).done, true)
  assert.deepEqual(read.unhandled, [])
})

test('a local capture logs delivery once without logging its payload', async (t) => {
  let resolveJournal
  fake.logs = []
  fake.read = () => new Promise((resolve) => { resolveJournal = resolve })
  t.after(() => { fake.read = null })
  const wallNow = 1_800_000_000_400
  t.mock.method(Date, 'now', () => wallNow)
  const session = 'b0d05174-a3bd-4d84-8233-89c1758239e7'
  const item = {
    type: 'capture', seq: 1, cid: 'b365859e-5264-4e72-b814-d19163d2f716',
    instance: 'a123', at: wallNow - 400, text: 'must not be logged',
  }
  const reader = createSessionEventStream(session).getReader()
  t.after(() => reader.cancel())
  fake.localEvents.emit(session, item)
  assert.equal((await reader.read()).value, `id: 1\ndata: ${JSON.stringify(item)}\n\n`)
  fake.localEvents.emit(session, item)
  resolveJournal([item])
  await new Promise(setImmediate)
  assert.deepEqual(fake.logs, [{
    session, event: 'capture:delivery', source: 'local', seq: 1,
    cid: item.cid, writerInstance: item.instance, eventAgeWallEstimateMs: 400,
  }])
})

test('a stalled draft read never blocks the current or subsequent journal polls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let journalReads = 0
  let draftReads = 0
  let resolveDraft
  fake.logs = []
  fake.read = () => {
    journalReads += 1
    if (journalReads === 2) return [{ type: 'capture', seq: 1, cid: 'c1', instance: 'i1', at: 100 }]
    return []
  }
  fake.readDraft = () => {
    draftReads += 1
    return draftReads === 1 ? new Promise((resolve) => { resolveDraft = resolve }) : null
  }
  t.after(() => { fake.read = null; fake.readDraft = null })
  const reader = createSessionEventStream('chat-no-hol', { initialRunning: true }).getReader()
  t.after(() => reader.cancel())
  await new Promise(setImmediate)
  assert.equal(journalReads, 1)
  assert.equal(draftReads, 1)
  // Draft #1 is still unresolved; journal poll #2 MUST still fire at 150ms!
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  assert.equal(journalReads, 2, 'next journal poll is not blocked by pending readDraft')
  assert.equal(draftReads, 1, 'draft read stays single-flight')
  assert.match((await reader.read()).value, /"type":"capture"/)
  assert.equal(fake.logs[0].draftReadMs, undefined)
  resolveDraft(null)
  await new Promise(setImmediate)
  assert.equal(draftReads, 2, 'queued draft re-read runs once after the stalled draft finishes')
})

test('journal events precede draft bytes when draft completes first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let resolveJournal
  let resolveDraft
  fake.read = () => new Promise((resolve) => { resolveJournal = resolve })
  fake.readDraft = () => new Promise((resolve) => { resolveDraft = resolve })
  t.after(() => { fake.read = null; fake.readDraft = null })
  const reader = createSessionEventStream('chat-order').getReader()
  t.after(() => reader.cancel())
  const items = [{ type: 'turn_start', seq: 1, turnId: 1 }, { type: 'text', seq: 2, turnId: 1, delta: 'hi' }]
  const draft = {
    cursor: { id: 'd1', count: 1, closed: false, revision: 1, turnId: 1, base: 0 },
    item: { type: 'design_draft', draftId: 'd1', turnId: 1, delta: '<body>' },
  }
  const delivered = []
  const reads = [reader.read(), reader.read(), reader.read()].map((r) => r.then(({ value }) => delivered.push(value)))
  resolveDraft(draft)
  await new Promise(setImmediate)
  assert.deepEqual(delivered, [])
  resolveJournal(items)
  await Promise.all(reads)
  assert.deepEqual(delivered, [
    ...items.map((item) => `id: ${item.seq}\ndata: ${JSON.stringify(item)}\n\n`),
    `id: \ndata: ${JSON.stringify(draft.item)}\n\n`,
  ])
})

test('seedRunning keeps active 100/150ms cadence and onLocal shortens an armed idle timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let journalReads = 0
  fake.read = () => { journalReads += 1; return [] }
  t.after(() => { fake.read = null })
  const reader = createSessionEventStream('chat-seed', { seedRunning: async () => true }).getReader()
  t.after(() => reader.cancel())
  await new Promise(setImmediate)
  assert.equal(journalReads, 1)
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  assert.equal(journalReads, 2)
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  assert.equal(journalReads, 3)

  // Now emit an unrelated error turnId: keeps active cadence; done restores idle backoff.
  fake.localEvents.emit('chat-seed', { type: 'turn_start', seq: 1, turnId: 10 })
  fake.localEvents.emit('chat-seed', { type: 'error', seq: 2, turnId: 99, text: 'steer rejected' })
  t.mock.timers.tick(100)
  await new Promise(setImmediate)
  assert.equal(journalReads, 4)
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  assert.equal(journalReads, 5)
  fake.localEvents.emit('chat-seed', { type: 'done', seq: 3, turnId: 10 })
  for (const delay of [100, 150, 225, 338]) {
    t.mock.timers.tick(delay)
    await new Promise(setImmediate)
  }
  const beforeLocal = journalReads
  // Next idle poll would be 507ms; a local item shortens it to 100ms.
  fake.localEvents.emit('chat-seed', { type: 'status', seq: 4, text: 'wake' })
  t.mock.timers.tick(100)
  await new Promise(setImmediate)
  assert.equal(journalReads, beforeLocal + 1)
})

test('aborting the request signal closes the stream and detaches listeners', async () => {
  const controller = new AbortController()
  const reader = createSessionEventStream('chat-abort', { signal: controller.signal }).getReader()
  assert.equal(fake.localEvents.listenerCount('chat-abort'), 1)
  controller.abort()
  assert.equal((await reader.read()).done, true)
  assert.equal(fake.localEvents.listenerCount('chat-abort'), 0)
})

test('contiguous local live draft deltas deliver without calling readDraft and advance the cursor', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const seenCursors = []
  let resolveInitialDraft
  fake.read = () => []
  fake.readDraft = (_id, cursor) => {
    seenCursors.push(cursor)
    if (seenCursors.length === 1) return new Promise((resolve) => { resolveInitialDraft = resolve })
    return null
  }
  t.after(() => { fake.read = null; fake.readDraft = null })
  const reader = createSessionEventStream('chat-live-draft').getReader()
  t.after(() => reader.cancel())
  await new Promise(setImmediate)
  assert.equal(seenCursors.length, 1)

  const first = { type: 'design_draft', draftId: 'a:1', draftRevision: 1, turnId: 1, artifactRevision: 0, draftClosed: false, draftPublished: false, draftOffset: 0, delta: '<body>' }
  const second = { ...first, draftOffset: 6, delta: 'hi' }
  fake.localEvents.emit('chat-live-draft:live', first)
  fake.localEvents.emit('chat-live-draft:live', second)
  assert.equal(seenCursors.length, 1, 'no extra readDraft for contiguous local draft chunks')
  assert.equal((await reader.read()).value, `id: \ndata: ${JSON.stringify(first)}\n\n`)
  assert.equal((await reader.read()).value, `id: \ndata: ${JSON.stringify(second)}\n\n`)

  // A stale in-flight readDraft behind the live cursor is ignored; a duplicate live chunk is also skipped.
  resolveInitialDraft({ cursor: { id: 'a:1', count: 1, closed: false, revision: 1, turnId: 1, base: 0 }, item: first })
  await new Promise(setImmediate)
  fake.localEvents.emit('chat-live-draft:live', second)
  assert.equal(seenCursors.length, 1)

  // Next active poll passes the advanced cursor (count = 2).
  t.mock.timers.tick(100)
  await new Promise(setImmediate)
  assert.deepEqual(seenCursors[1], { id: 'a:1', count: 2, closed: false, revision: 1, turnId: 1, base: 0 })

  // A non-contiguous delta or empty notification still falls back to readDraft (single-flight).
  fake.localEvents.emit('chat-live-draft:live', { ...first, draftOffset: 50, delta: 'gap' })
  assert.equal(seenCursors.length, 3)
  await new Promise(setImmediate)
  fake.localEvents.emit('chat-live-draft:live', { type: 'design_draft' })
  assert.equal(seenCursors.length, 4)
})
