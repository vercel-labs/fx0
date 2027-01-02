import assert from 'node:assert/strict'
import test from 'node:test'
import { streamsDesignAsText, textDesignEvents, textDesignRequest, TEXT_DESIGN_INSTRUCTIONS } from '../lib/text-design.ts'

const doc = '<!DOCTYPE html>\n<html><head></head><body><p class="a">İ "hi" \\ 😀</p></body></HTML>'
const finish = (unified) => ({ type: 'finish', finishReason: { unified, raw: unified } })

function run(text, size, reason = 'stop') {
  const rewrite = textDesignEvents(() => 'c1')
  const events = [{ type: 'text-start', id: 't' }]
  for (let i = 0; i < text.length; i += size) events.push({ type: 'text-delta', id: 't', delta: text.slice(i, i + size) })
  events.push({ type: 'text-end', id: 't' }, finish(reason))
  const out = events.flatMap(rewrite)
  return {
    out,
    text: out.filter((e) => e.type === 'text-delta').map((e) => e.delta).join(''),
    input: out.filter((e) => e.type === 'tool-input-delta').map((e) => e.delta).join(''),
    calls: out.filter((e) => e.type === 'tool-call'),
    reason: out.at(-1).finishReason.unified,
  }
}

for (const size of [1, 3, 7, 1000]) {
  test(`a document in the reply becomes a publish_design call (chunks of ${size})`, () => {
    for (const wrapped of [doc, '```html\n' + doc + '\n```']) {
      const r = run(`Building it.\n\n${wrapped}\nAll done.`, size)
      assert.equal(r.text, 'Building it.')
      assert.deepEqual(JSON.parse(r.input), { html: doc })
      assert.deepEqual(r.calls, [{ type: 'tool-call', toolCallId: 'c1', toolName: 'publish_design', input: JSON.stringify({ html: doc }) }])
      assert.equal(r.reason, 'tool-calls')
      assert.equal(r.out.filter((e) => e.type === 'text-end').length, 1)
    }
  })
  test(`ordinary replies pass through unchanged (chunks of ${size})`, () => {
    for (const text of ['Hello there. ', 'Use `<b>` and a < b\n```js\nlet x\n```\n', 'ends with <!doc', 'tick `']) {
      const r = run(text, size)
      assert.equal(r.text, text)
      assert.equal(r.calls.length, 0)
      assert.equal(r.reason, 'stop')
    }
  })
}

test('an unfinished document goes to validation, but not after a failed response', () => {
  assert.equal(JSON.parse(run('<!doctype html><html>', 5).calls[0].input).html, '<!doctype html><html>')
  assert.equal(run('<!doctype html><html>', 5, 'error').calls.length, 0)
})

const tools = [{ type: 'function', name: 'publish_design' }, { type: 'function', name: 'edit_design' }]
const user = { role: 'user', content: [{ type: 'text', text: 'go' }] }
const call = { role: 'assistant', content: [{ type: 'text', text: 'On it.' }, { type: 'tool-call', toolCallId: 'c1', toolName: 'publish_design', input: { html: doc } }] }
const result = (value) => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'publish_design', output: { type: 'text', value } }] })
const request = (...prompt) => ({ prompt: [{ role: 'system', content: 'Rules.' }, user, ...prompt], tools, toolChoice: { type: 'auto' }, reasoning: 'low' })

test('the request hides the tool and replays earlier publishes as text', () => {
  const body = textDesignRequest(request(call, result('{"ok":true,"revision":1}')))
  assert.deepEqual(body.tools, [tools[1]])
  assert.equal(body.reasoning, 'low')
  assert.equal(body.prompt[0].content, 'Rules.' + TEXT_DESIGN_INSTRUCTIONS)
  assert.deepEqual(body.prompt[2].content, [{ type: 'text', text: `On it.\n\n${doc}` }])
  assert.equal(body.prompt[3].role, 'user')
  assert.match(body.prompt[3].content[0].text, /"revision":1/)
  assert.equal(JSON.stringify(body.prompt).includes('toolCallId'), false)
})

test('a refused publish falls back to the tool for the rest of that turn only', () => {
  const refused = [call, result('{"ok":false,"error":"bad"}')]
  assert.equal(textDesignRequest(request(...refused)), null)
  assert.ok(textDesignRequest(request(...refused, user)))
})

test('requests that are not ordinary design steps stay unchanged', () => {
  assert.equal(textDesignRequest({ ...request(), tools: [tools[1]] }), null)
  assert.equal(textDesignRequest({ ...request(), toolChoice: { type: 'none' } }), null)
  assert.equal(textDesignRequest(null), null)
})

test('only Grok models use text delivery', () => {
  assert.equal(streamsDesignAsText('spacexai/grok-5'), true)
  assert.equal(streamsDesignAsText('xai/grok-4.7'), true)
  assert.equal(streamsDesignAsText('anthropic/claude-opus-5.5-fast'), false)
  assert.equal(streamsDesignAsText(null), false)
})
