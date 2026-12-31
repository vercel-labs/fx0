import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

// Vercel bundles routes with the same function configuration into one function. The
// typing warm-up only helps if it runs on the instances that serve the prompt, so both
// routes must declare the same maxDuration.
const maxDuration = async route => {
  const source = await readFile(new URL(`../app/api/${route}/route.ts`, import.meta.url), 'utf8')
  const match = source.match(/^export const maxDuration = (\d+)$/m)
  assert.ok(match, `${route} declares maxDuration`)
  return Number(match[1])
}

test('the typing warm-up shares the prompt route\'s function configuration', async () => {
  assert.equal(await maxDuration('warm'), await maxDuration('prompt'))
})

test('the screenshot upload shares the prompt route\'s function configuration', async () => {
  assert.equal(await maxDuration('capture'), await maxDuration('prompt'))
})

test('the capture runtime shares the prompt route\'s function configuration', async () => {
  assert.equal(await maxDuration('capture-runtime'), await maxDuration('prompt'))
})

const PROMPT_POOL_ROUTES = [
  'answer',
  'artifact-frame',
  'artifact-image',
  'cancel',
  'capture',
  'capture-runtime',
  'capture-shell',
  'credits',
  'debug',
  'events',
  'model',
  'session',
  'sessions',
  'warm',
]

const ISOLATED_ROUTES = [
  'artifact',
  'models',
  'teams',
]

test('lightweight authenticated API routes share the prompt route\'s Fluid function pool (maxDuration = 800)', async () => {
  const expected = await maxDuration('prompt')
  assert.equal(expected, 800)
  for (const route of PROMPT_POOL_ROUTES) {
    assert.equal(await maxDuration(route), expected, `${route} shares prompt maxDuration`)
  }
  for (const route of ISOLATED_ROUTES) {
    assert.notEqual(await maxDuration(route), expected, `${route} stays isolated from prompt maxDuration`)
  }
})
