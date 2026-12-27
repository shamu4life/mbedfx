import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handle, liveFetchPost, runMuxJob } from '../src/worker.ts'

/**
 * WHERE A CONTAINER'S DURABLE OBJECT IS CREATED (RESOLVER_LOCATION, 2026-12-26; resolverStub in src/worker.ts).
 *
 * Cloudflare reads the hint on the first call that ever uses a name and never again. So one caller without it can fix an
 * object's place for good, and the half-hourly check is as likely to be first as a reader. NO NETWORK, made-up ids.
 */
const html = readFileSync(new URL('./fixtures/tiktok-video.html', import.meta.url), 'utf8')
globalThis.fetch = async url => (String(url).includes('tiktok.com') && !String(url).includes('/aweme/v1/play/')
  ? new Response(html, { headers: { 'content-type': 'text/html' } }) : new Response('offline', { status: 503 }))
console.error = () => {}

/** What getByName was given after the name, by the probe, a TikTok card, and a YouTube mux refused once and tried again. */
async function asked(vars) {
  const calls = []
  const answers = { probe: { ok: true }, redirect: { location: null, status: 404 }, page: { error: 'mux failed', detail: 'ERROR: [youtube] x: Sign in to confirm you’re not a bot.' } }
  const env = {
    TRANSLATE_GOOGLE: 'off', ...vars,
    MEDIA_CACHE: { head: async () => null, get: async () => null, put: async () => {}, delete: async () => {} },
    MEDIA_RESOLVER: { getByName: (name, ...rest) => ({ fetch: async (_url, init) => {
      const kind = Object.keys(answers).find(k => k in JSON.parse(init.body))
      calls.push([kind, name.slice(0, -2), ...rest])
      return Response.json(answers[kind], { status: kind === 'page' ? 502 : 200 })
    } }) },
  }
  await handle(new Request('https://mbedfx.app/_clients'), env, { waitUntil() {} }, {})
  await liveFetchPost({ p: 'tt', id: '7650584217042144526' }, env)
  await runMuxJob(env, { key: 'mux/yt:location-01/0', slotKey: 'yt:location-01', source: { page: 'https://www.youtube.com/watch?v=location-01' } })
  assert.deepEqual(calls.map(c => c[0]), ['probe', 'redirect', 'page', 'page'])
  return calls.map(([, , ...rest]) => rest)
}

test('RESOLVER_LOCATION GOES WITH EVERY CALL that can create the object', async () => {
  assert.deepEqual(await asked({ RESOLVER_LOCATION: 'enam' }), Array(4).fill([{ locationHint: 'enam' }]))
})

test('WITHOUT IT NOTHING IS ASKED FOR: whoever deploys this gets Cloudflare\'s own placement', async () => {
  assert.deepEqual(await asked({}), Array(4).fill([]))
})

test('A VALUE CLOUDFLARE DOESN\'T KNOW IS IGNORED, and the call still goes out', async () => {
  for (const RESOLVER_LOCATION of ['virginia', 'ENAM', '']) assert.deepEqual(await asked({ RESOLVER_LOCATION }), Array(4).fill([]))
})

test('ONE FUNCTION NAMES THE RESOLVER\'S OBJECTS, so a new caller can\'t leave the hint out', () => {
  const src = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8')
  const from = src.indexOf('\nfunction resolverStub('); const stub = src.slice(from, src.indexOf('\n}\n', from))
  const uses = text => text.match(/(?:\bresolver|MEDIA_RESOLVER)[!?]?\.(?:getByName|get|idFromName)\(/g)?.length ?? 0
  assert.equal(uses(stub), 2)
  assert.equal(uses(src), 2)
})

test('PRODUCTION\'S OBJECTS GO WHERE ITS CONTAINERS ARE', () => {
  // The Preview runs the same vars (test/wrangler-configs.test.mjs). wrangler.jsonc isn't read: a self-hoster may set it there.
  const cfg = JSON.parse(readFileSync('wrangler.production.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''))
  assert.ok(cfg.containers[0].constraints.regions.includes(cfg.vars.RESOLVER_LOCATION.toUpperCase()))
})
