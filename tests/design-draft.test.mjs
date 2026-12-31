import assert from 'node:assert/strict'
import test from 'node:test'
import { applyDesignDraft, EMPTY_DRAFT, createDraftBatch } from '../lib/design-draft.ts'
import { createDraftContext } from '../lib/draft-context.ts'

const chunk = (delta, offset=0, extra={}) => ({type:'design_draft',draftId:'attempt:call',draftRevision:1,turnId:1,artifactRevision:0,draftOffset:offset,delta,...extra})

test('reconnect prefixes and overlap do not duplicate HTML, including unicode', () => {
  let state=applyDesignDraft(EMPTY_DRAFT,chunk('<body>😀'),0)
  state=applyDesignDraft(state,chunk('<body>😀<h1>Hello</h1>'),0)
  state=applyDesignDraft(state,chunk('<body>😀<h1>Hello</h1>'),0)
  assert.equal(state.draft.html,'<body>😀<h1>Hello</h1>')
  assert.equal(applyDesignDraft(state,chunk('bad',100),0),state,'a gap is not appended')
  assert.equal(applyDesignDraft(state,chunk('wrong',0),0),state,'a mismatched prefix is not appended')
})

test('ended, aborted and published drafts cannot reappear; a new turn can stream', () => {
  const started=applyDesignDraft(EMPTY_DRAFT,chunk('old'),0)
  for(const end of [{type:'done',turnId:1},{type:'error',turnId:1},chunk('',0,{draftClosed:true})]) {
    const closed=applyDesignDraft(started,end,0)
    assert.equal(applyDesignDraft(closed,chunk('old'),0).draft,null)
  }
  const published=applyDesignDraft(started,{type:'artifact',artifactRevision:1},1)
  assert.equal(applyDesignDraft(published,chunk('old'),1).draft,null)
  const done=applyDesignDraft(started,{type:'done',turnId:1},0)
  const next=applyDesignDraft(done,chunk('new',0,{draftId:'next:call',draftRevision:2,turnId:2}),0)
  assert.equal(next.draft.html,'new')
  assert.equal(applyDesignDraft(next,chunk('old'),0),next)
})

test('a complete new attempt replaces the old prefix, rather than extending it', () => {
  let state=applyDesignDraft(EMPTY_DRAFT,chunk('old'),0)
  state=applyDesignDraft(state,chunk('new',0,{draftId:'retry:call',draftRevision:2}),0)
  assert.equal(state.draft.html,'new')
})

test('a publish close holds the last picture until the artifact event, without accepting later bytes', () => {
  let state=applyDesignDraft(EMPTY_DRAFT,chunk('picture'),0)
  state=applyDesignDraft(state,chunk('',0,{draftClosed:true,draftPublished:true}),0)
  assert.equal(state.draft.html,'picture')
  assert.equal(applyDesignDraft(state,chunk('picture late'),0),state)
  state=applyDesignDraft(state,{type:'artifact',artifactRevision:1},1)
  assert.equal(state.draft,null)
})

test('tool argument end flushes the batch and leaves no late timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const output=[]
  const batch=createDraftBatch(async(id,delta)=>output.push([id,delta]))
  batch.delta('call','<body>')
  batch.delta('call','hello')
  await batch.end('call')
  output.push('artifact','done')
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.deepEqual(output,[['call','<body>hello'],'artifact','done'])
})

test('createDraftBatch flushes leading-edge on first chunk and coalesces trailing and slow-RTT chunks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const writes = []
  let releaseFirst
  const batch = createDraftBatch((id, delta) => {
    writes.push([id, delta])
    if (writes.length === 1) return new Promise((resolve) => { releaseFirst = resolve })
    return Promise.resolve()
  })

  // Same-tick chunks coalesce into one leading-edge write without waiting 150ms.
  batch.delta('call', '<')
  batch.delta('call', 'body>')
  assert.deepEqual(writes, [])
  await Promise.resolve()
  assert.deepEqual(writes, [['call', '<body>']])

  // While the first write is stalled across several 150ms windows, chunks coalesce into one pending write.
  for (let i = 0; i < 5; i++) {
    batch.delta('call', `c${i}`)
    t.mock.timers.tick(150)
  }
  assert.equal(writes.length, 1, 'no overlapping write while the first write is in flight')
  releaseFirst()
  await new Promise(setImmediate)
  assert.deepEqual(writes, [['call', '<body>'], ['call', 'c0c1c2c3c4']])

  // Subsequent fast-path chunks coalesce over the 150ms trailing window.
  batch.delta('call', 'a')
  batch.delta('call', 'b')
  await new Promise(setImmediate)
  assert.equal(writes.length, 2, 'subsequent chunks wait for the trailing coalescing window')
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  assert.deepEqual(writes, [['call', '<body>'], ['call', 'c0c1c2c3c4'], ['call', 'ab']])

  // end() drains any in-flight write and leaves no timer behind.
  batch.delta('call', 'end')
  await batch.end('call')
  t.mock.timers.tick(1000)
  await new Promise(setImmediate)
  assert.equal(writes.length, 4)
  assert.equal(writes[3][1], 'end')
})

test('evalScript caches via EVALSHA with NOSCRIPT fallback and readDraft/emitLive use the fast paths', async t => {
  process.env.KV_REST_API_URL = 'https://redis.invalid'
  process.env.KV_REST_API_TOKEN = 'test-token'
  const { evalScript, localEvents, redis } = await import('../lib/journal.ts')
  const { readDraft, storedDraftObserver } = await import('../lib/draft-store.ts')

  const commands = []
  const signals = []
  const scriptsBySha = new Map()
  const { createHash } = await import('node:crypto')
  const replyFor = (result, encode) => ({
    result: encode && typeof result === 'string' ? Buffer.from(result).toString('base64') : result,
  })
  const runCommand = (cmd, encode) => {
    commands.push(cmd)
    const op = String(cmd[0]).toLowerCase()
    if (op === 'evalsha' && !scriptsBySha.has(cmd[1])) {
      return { error: 'NOSCRIPT No matching script. Please use EVAL.' }
    }
    const source = op === 'eval' ? String(cmd[1]) : scriptsBySha.get(cmd[1])
    if (op === 'eval') scriptsBySha.set(createHash('sha1').update(source).digest('hex'), source)
    if (source.includes('return 42')) return replyFor(42, encode)
    if (source.includes("HMGET', KEYS[3], 'id', 'closed'")) return replyFor(1, encode)
    if (source.includes('draftRequest') && !source.includes('HINCRBY') && !source.includes('RPUSH')) return replyFor('0', encode)
    if (source.includes('HINCRBY')) return replyFor(7, encode)
    return replyFor(1, encode)
  }

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    signals.push(init?.signal)
    const encode = Object.entries(init?.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'upstash-encoding' && v === 'base64')
    const parsed = JSON.parse(init.body)
    const pipelined = String(url).endsWith('/pipeline') || String(url).endsWith('/multi-exec')
    const payload = pipelined ? parsed.map((cmd) => runCommand(cmd, encode)) : runCommand(parsed, encode)
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  // Default redis() attaches an AbortSignal timeout and evalScript falls back once on anchored NOSCRIPT.
  const expectedSha = createHash('sha1').update('return 42').digest('hex')
  assert.equal(await evalScript('return 42', ['k1'], [], redis()), 42)
  assert.equal(await evalScript('return 42', ['k1'], [], redis()), 42)
  assert.deepEqual(commands.slice(0, 3).map((c) => [c[0], c[1]]), [
    ['evalsha', expectedSha],
    ['eval', 'return 42'],
    ['evalsha', expectedSha],
  ])
  assert.ok(signals.every((s) => s instanceof AbortSignal && !s.aborted))

  // readDraft sends closed='1' and treats integer 1 as unchanged (null) without JSON.parse.
  const closedCursor = { id: 'a:1', count: 0, closed: true, revision: 1, turnId: 1, base: 0 }
  assert.equal(await readDraft('chat-draft', closedCursor), null)
  const readCmd = commands.find((c) => c[0] === 'eval' && String(c[1]).includes('HMGET'))
  assert.deepEqual(readCmd.slice(-3), ['a:1', '0', '1'])

  // storedDraftObserver emits full design_draft delta payload via emitLive.
  const live = []
  const onLive = (item) => live.push(item)
  localEvents.on('chat-live:live', onLive)
  t.after(() => localEvents.off('chat-live:live', onLive))
  const observer = await storedDraftObserver('chat-live', 3)
  observer.delta('call-9', '<div>ok</div>')
  await observer.end('call-9')
  assert.equal(live.length, 1)
  assert.equal(live[0].type, 'design_draft')
  assert.equal(live[0].draftRevision, 7)
  assert.equal(live[0].turnId, 3)
  assert.equal(live[0].artifactRevision, 0)
  assert.equal(live[0].draftOffset, 0)
  assert.equal(live[0].delta, '<div>ok</div>')
})

test('evalScript retries only anchored NOSCRIPT and not <noscript> in HTTP 500 or JSON parse errors', async t => {
  const { createHash } = await import('node:crypto')
  const { Redis } = await import('@upstash/redis')
  const { evalScript } = await import('../lib/journal.ts')
  const target = new Redis({ url: 'https://redis.invalid', token: 'test-token', retry: false })
  const source = 'return ARGV[1]'
  const expectedSha = createHash('sha1').update(source).digest('hex')

  // HTTP 500 UpstashError echoing `<noscript>` in `command was: [...]` must not retry with EVAL.
  const commands = []
  let nextResponse = () => new Response(JSON.stringify({ error: 'ERR internal' }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const parsed = JSON.parse(init.body)
    const pipelined = String(url).endsWith('/pipeline') || String(url).endsWith('/multi-exec')
    commands.push(...(pipelined ? parsed : [parsed]))
    return nextResponse()
  })
  await assert.rejects(
    evalScript(source, ['k1'], ['<noscript>'], target),
    (err) => err.name === 'UpstashError' && err.message.includes('command was:') && err.message.includes('<noscript>'),
  )
  assert.deepEqual(commands.map((c) => [c[0], c[1]]), [['evalsha', expectedSha]])

  // UpstashJSONParseError containing `<noscript>` (including HTML 500 bodies) must not retry with EVAL.
  commands.length = 0
  nextResponse = () => new Response('<html><noscript>gateway error</noscript></html>', {
    status: 500,
    headers: { 'content-type': 'text/html' },
  })
  await assert.rejects(
    evalScript(source, ['k1'], ['<noscript>'], target),
    (err) => err.name === 'UpstashJSONParseError' && err.message.includes('<noscript>'),
  )
  assert.deepEqual(commands.map((c) => c[0]), ['evalsha'])

  // Auto-pipelined `Command failed: NOSCRIPT ...` falls back to EVAL; unanchored or parse errors do not.
  let evalCalls = 0
  const prefixedTarget = {
    evalsha: async (sha) => {
      assert.equal(sha, expectedSha)
      throw new Error('Command failed: NOSCRIPT No matching script. Please use EVAL.')
    },
    eval: async (script) => {
      evalCalls += 1
      assert.equal(script, source)
      return 'ok'
    },
  }
  assert.equal(await evalScript(source, ['k1'], ['a'], prefixedTarget), 'ok')
  assert.equal(evalCalls, 1)

  const fakeParseError = Object.assign(new Error('NOSCRIPT fake parse error'), { name: 'UpstashJSONParseError' })
  for (const err of [
    new Error('ERR boom, command was: ["<noscript>"]'),
    fakeParseError,
  ]) {
    let retried = false
    await assert.rejects(
      evalScript(source, ['k1'], ['a'], {
        evalsha: async () => { throw err },
        eval: async () => { retried = true; return 'nope' },
      }),
      (caught) => caught === err,
    )
    assert.equal(retried, false)
  }

  // Minimal test doubles without evalsha fall back directly to eval.
  assert.equal(await evalScript(source, ['k1'], ['a'], { eval: async (s) => `direct:${s}` }), `direct:${source}`)
})

test('prompt diagnostics bind a durable turn, not a later queued message', () => {
  const context=createDraftContext()
  context.observe({type:'acp.send',message:{method:'session/prompt',params:{sessionId:'session',_meta:{fx:{turnId:'m3'}}}}})
  assert.equal(context.turn('session'),3)
  context.observe({type:'acp.send',message:{method:'libfx/follow_up',params:{sessionId:'session',id:'m4'}}})
  assert.equal(context.turn('session'),3)
})
