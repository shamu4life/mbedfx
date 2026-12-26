import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { liveFetchPost } from '../src/worker.ts'

/**
 * A TIKTOK HEAD WAITS THREE SECONDS FOR THE CONTAINER AND NOT LONGER (2026-12-26, AWEME_VIA_CONTAINER_MS in src/worker.ts).
 *
 * The container follows one redirect for it, and containers sleep since that day. Waking one takes about two seconds,
 * and one that will not start used to hold the head for as long as the library tried: half a minute, and the embed.
 */
const html = readFileSync(new URL('./fixtures/tiktok-video.html', import.meta.url), 'utf8')
globalThis.fetch = async url => (String(url).includes('/aweme/v1/play/')
  ? new Response('<html>', { status: 404 })   // what Cloudflare's own egress gets, which is why the container is asked
  : new Response(html, { headers: { 'content-type': 'text/html' } }))
const CDN = 'https://v16m-default.tiktokcdn-us.com/x/video.mp4'
const ref = { p: 'tt', id: '7650584217042144526' }
const flush = async () => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)) }

/** The video url the card gets when the container answers after `ms`, or never. */
async function head(t, ms) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const env = { TRANSLATE_GOOGLE: 'off', MEDIA_RESOLVER: { getByName: () => ({ fetch: () => new Promise(r => { if (ms !== null) setTimeout(() => r(Response.json({ location: CDN })), ms) }) }) } }
  let post = null
  const work = liveFetchPost(ref, env).then(p => { post = p })
  await flush(); t.mock.timers.tick(2999); await flush()
  const early = post !== null
  t.mock.timers.tick(1); await flush()
  const done = post !== null
  t.mock.timers.reset()
  if (done) await work
  return { early, done, url: post?.media?.[0]?.url ?? '' }
}

test('A CONTAINER THAT HAS TO WAKE UP IS WAITED FOR: at 2.9 s the card still gets the one-hop url', async t => {
  const { early, url } = await head(t, 2900)
  assert.deepEqual([early, url], [true, CDN])
})

test('ONE THAT DOES NOT ANSWER COSTS THREE SECONDS, and the card keeps the url it had', async t => {
  const { early, done, url } = await head(t, null)
  assert.deepEqual([early, done], [false, true])
  assert.match(url, /aweme\/v1\/play/)
})

test('THE HOP COUNT SAYS HOW THE CONTAINER ANSWERED, so a two-hop card can be explained from the numbers', async () => {
  const noted = async answer => {
    const rows = []
    const env = {
      TRANSLATE_GOOGLE: 'off', AE: { writeDataPoint: p => { rows.push(p.blobs) } },
      MEDIA_RESOLVER: { getByName: () => ({ fetch: async () => answer }) },
    }
    await liveFetchPost(ref, env)
    return rows.filter(b => b[1].startsWith('tt_')).map(b => `${b[1]} ${b[3]}`).join()
  }
  assert.equal(await noted(Response.json({ location: CDN, status: 302, tries: 1 })), 'tt_onehop first')
  assert.equal(await noted(Response.json({ location: CDN, status: 302, tries: 3, error: 'gaierror' })), 'tt_onehop again')
  assert.equal(await noted(Response.json({ location: null, status: 0, tries: 9, error: 'gaierror' })), 'tt_twohop neterr')
  assert.equal(await noted(Response.json({ location: null, status: 404, tries: 1 })), 'tt_twohop refused')
  assert.equal(await noted(new Response('no instance', { status: 503 })), 'tt_twohop down')
})
