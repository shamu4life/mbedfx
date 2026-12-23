import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { inProcessMuxRunner } from '../adapters/node/bindings.ts'
import { handle, liveFetchPost, muxFailMarkKey, runMuxJob } from '../src/worker.ts'
import { fetchYouTube, youtubeSaysGone } from '../src/platforms/youtube/fetch.ts'
import { oembedSaysGone } from '../src/platforms/youtube/normalize.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'

/**
 * AN ID YOUTUBE SAYS NAMES NO VIDEO NEVER REACHES THE CONTAINER, on any surface.
 *
 * THE DEFECT, measured on production 2026-12-23: a bare 11-character path is the youtu.be shape, so secret
 * scanners asking for /credentials, /configprops, /requestlogs, /Jenkinsfile and /vault-token each became a
 * YouTube card, container muxes, alarm retries until the give-up mark, and the YT_ACCOUNTS jar sent on every
 * one. The rule, its measurements and why it cannot hide a real video are at normalize.ts oembedSaysGone.
 *
 * Everything here runs through the real liveFetchPost and the real fetchYouTube, with only `fetch` stubbed,
 * because the bug was in what those two let through. The container always refuses at once: a mux that never
 * answered would stay in the module-level muxInflight and cap out the tests after it. Every test has its own
 * ids, because a "gone" answer is remembered in the module too.
 */

const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const TELEGRAM = 'TelegramBot (like TwitterBot)'
const JAR = '# Netscape HTTP Cookie File\n.example\tTRUE\t/\tTRUE\t0\tsid\tCOOKIE-FIXTURE\n'
const slow = ms => new Promise(r => setTimeout(r, ms))

// ── What YouTube answers, as measured. A refusal is typed JSON and its body is not JSON.

const refusal = (status, body) => () => new Response(body, { status, headers: { 'content-type': 'application/json; charset=UTF-8' } })
const NOT_FOUND = refusal(404, 'Not Found')
const BAD_REQUEST = refusal(400, 'Bad Request')
const VIDEO = () => Response.json({ title: 'a real video', author_name: 'someone', author_url: 'https://www.youtube.com/@someone' })
/** The bot wall this egress meets on about 40% of ordinary videos: 200, and nothing about the video. */
const WALL = () => Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } })
const KNOWN = () => Response.json(JSON.parse(readFileSync(new URL('./fixtures/youtube-innertube-ordinary.json', import.meta.url), 'utf8')))

const youtube = { oembed: new Map(), innertube: new Map(), asked: [] }
/** What YouTube says about one id. An id nobody described fails the test that asked for it. */
const say = (id, oembed, innertube = WALL) => { youtube.oembed.set(id, oembed); youtube.innertube.set(id, innertube) }
const askedAbout = id => youtube.asked.filter(a => a.endsWith(id)).length
let reddit = null
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const u = String(input)
  if (u.startsWith('https://www.youtube.com/oembed')) {
    const id = new URL(new URL(u).searchParams.get('url')).searchParams.get('v')
    youtube.asked.push(`oembed ${id}`)
    return youtube.oembed.get(id)()
  }
  if (u.startsWith('https://www.youtube.com/youtubei/')) {
    const id = JSON.parse(init.body).videoId
    youtube.asked.push(`innertube ${id}`)
    return youtube.innertube.get(id)()
  }
  if (reddit && /^https:\/\/(embed|www)\.reddit\.com\//.test(u)) return reddit(u)
  throw new Error(`unexpected network call in an offline test: ${u}`)
}
after(() => { globalThis.fetch = realFetch })

// ── The Worker's half.

const fakeCache = () => {
  const m = new Map()
  return { store: m, async match(k) { return m.get(k)?.clone() }, async put(k, v) { m.set(k, v.clone()) } }
}
const fakeR2 = (seed = {}) => {
  const store = new Map(Object.entries(seed))
  return {
    store,
    async head(k) { return store.has(k) ? { size: store.get(k).length, uploaded: new Date() } : null },
    async get(k) {
      const v = store.get(k)
      return v === undefined ? null : { body: new Response(v).body, size: v.length, uploaded: new Date(), async json() { return JSON.parse(v) } }
    },
    async put(k, v) { store.set(k, typeof v === 'string' ? v : await new Response(v).text()) },
    async delete(k) { store.delete(k) },
  }
}
/** An instance with a loaded pool, a container that records and refuses, and an alarm that records. */
function instance({ r2 = fakeR2(), cache = fakeCache() } = {}) {
  const container = []
  const alarms = []
  const rows = []
  const work = []
  const env = {
    AE: { writeDataPoint: d => rows.push(d.blobs) },
    ASSETS: { async fetch() { return new Response('a') } },
    MEDIA_CACHE: r2,
    MEDIA_RESOLVER: {
      getByName: () => ({
        async fetch(_url, init) { container.push({ at: Date.now(), ...JSON.parse(init.body) }); return new Response('{"error":"mux failed"}', { status: 502 }) },
      }),
    },
    MUX_RUNNER: { getByName: key => ({ async schedule() { alarms.push(key) }, async claim() { return true }, async release() {} }) },
    TRANSLATE_GOOGLE: 'off',
    YT_ACCOUNTS: JSON.stringify([{ label: 'yt1', cookies: JAR }]),
  }
  const ctx = { waitUntil(p) { work.push(Promise.resolve(p).catch(() => null)) } }
  const deps = {
    cache, fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null,
    resolvePinShortlink: async () => null, resolveMetaShare: async () => null,
  }
  return {
    env, ctx, deps, container, alarms, r2, cache,
    counted: outcome => rows.filter(b => b[1] === outcome).length,
    ask: (path, ua = DISCORD, h = handle) =>
      h(new Request(path.startsWith('https:') ? path : `https://mbedfx.app${path}`, { headers: { 'user-agent': ua } }), env, ctx, deps),
    /** Everything handed to waitUntil, including what that work hands to it in turn. */
    async settle() { for (let n = -1; n !== work.length;) { n = work.length; await Promise.all(work); await slow(5) } },
  }
}
const sid = id => encodeStatusId(refKey({ p: 'yt', id }))
const page = id => `https://www.youtube.com/watch?v=${id}`

// ── The rule.

test('ONLY YOUTUBE SAYING SO MAKES AN ID GONE: 404 "Not Found", or 400 "Bad Request" about an impossible id', () => {
  const json = 'application/json; charset=UTF-8'
  // The five words from production, with the answer YouTube gave for each on 2026-12-23.
  for (const id of ['credentials', 'configprops', 'requestlogs']) assert.equal(oembedSaysGone(id, 404, json, 'Not Found'), true, id)
  for (const id of ['Jenkinsfile', 'vault-token']) assert.equal(oembedSaysGone(id, 400, json, 'Bad Request'), true, id)

  const id = 'dQw4w9WgXcQ'
  for (const [status, type, body, why] of [
    [200, 'application/json', '{"title":"x"}', 'a video'],
    [401, json, 'Unauthorized', 'embedding is disabled, the video exists'],
    [403, json, 'Forbidden', 'private, the video exists'],
    [429, json, 'Too Many Requests', 'a refusal of the request, not an answer about the id'],
    [500, json, 'Internal Server Error', 'a fault'],
    [404, 'text/html; charset=UTF-8', '<title>Error 404 (Not Found)!!1</title>', 'the page Google serves for a path it does not have: /oembed has moved'],
    [404, 'text/html', 'Not Found', 'the right words from something that is not oEmbed'],
    [404, json, '{"error":"Not Found"}', 'a body nobody has measured'],
    [404, json, '', 'an empty body'],
    [400, json, 'Bad Request', 'a possible id, so the request format is what was refused'],
  ]) assert.equal(oembedSaysGone(id, status, type, body), false, `${status}: ${why}`)
  // An impossible id is not gone until YouTube says it: it used to redirect these to the real video.
  assert.equal(oembedSaysGone('vault-token', 403, json, 'Forbidden'), false)
  assert.equal(oembedSaysGone('vault-token', 400, 'text/html', 'Bad Request'), false)
})

test('A 400 MEANS NOTHING FOR ANY OF THE 16 LAST CHARACTERS A REAL ID CAN HAVE, and only for those', () => {
  // 11 base64url characters are 66 bits and an id is 64, so the last character's low two bits are zero.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const possible = [...alphabet].filter((_, i) => i % 4 === 0)
  assert.equal(possible.length, 16)
  for (const c of alphabet) {
    assert.equal(oembedSaysGone(`AAAAAAAAAA${c}`, 400, 'application/json', 'Bad Request'), !possible.includes(c), `last character ${c}`)
  }
  // The videos this repo's fixtures and tests are built on. Each answered 200, 401 or 403 on 2026-12-23.
  for (const id of ['dQw4w9WgXcQ', 'jNQXAC9IVRw', 'G0sORVBL4kM', 'xDWQ3LkccY8', '9bZkp7q19f0', 'M7lc1UVf-VE', '0cVnt1bUzLI', 'Jky5ZXI0axc', 'txqiwrbYGrs', 'wEpMzbXi1CM', 'zp8_bKhhnlw', '6j7bugx2hvk', 'jfKfPfyJRdk']) {
    assert.equal(oembedSaysGone(id, 400, 'application/json', 'Bad Request'), false, id)
  }
})

test('INNERTUBE KNOWING THE VIDEO OVERRULES oEmbed, and Innertube refusing says nothing either way', async () => {
  const ask = (oembed, innertube) => fetchYouTube({ p: 'yt', id: 'goneRule0aA' }, async u => (String(u).includes('/oembed') ? oembed() : innertube()))
  assert.equal((await ask(NOT_FOUND, KNOWN)).gone, undefined, 'its details are proof the video exists')
  assert.equal((await ask(NOT_FOUND, WALL)).gone, true, 'the bot wall is no evidence')
  assert.equal((await ask(NOT_FOUND, () => new Response('', { status: 403 }))).gone, true)
  // The wall in front of a video oEmbed will not describe: about 40% of ordinary videos meet it from here.
  for (const oembed of [refusal(401, 'Unauthorized'), refusal(403, 'Forbidden'), () => { throw new TypeError('reset') }]) {
    const got = await ask(oembed, WALL)
    assert.equal(got.ok, false)
    assert.equal(got.gone, undefined, 'both legs failing is not an absence')
  }
})

test('A SLOW, BROKEN OR MISSING ANSWER IS "NOT KNOWN" for the oEmbed-only ask too', async () => {
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => NOT_FOUND()), true)
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => { throw new TypeError('reset') }), false)
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => new Response('', { status: 503 })), false)
  // A request that never answers ends on its own signal, or the mux behind it would never start.
  const hung = (_u, { signal } = {}) => new Promise((_, no) => {
    if (signal?.aborted) no(signal.reason) // as fetch does: askTwice's second ask arrives with the signal spent
    signal?.addEventListener('abort', () => no(signal.reason))
  })
  let timer
  const tooLong = new Promise(r => { timer = setTimeout(r, 6000, 'still waiting') })
  assert.equal(await Promise.race([youtubeSaysGone('goneRule1aA', hung), tooLong]), false)
  clearTimeout(timer)
})

// ── Every surface.

const SURFACES = [
  ['the bare youtu.be path, to Discord', id => `/${id}`, async res => {
    const html = await res.text()
    assert.match(html, /Couldn['’]t load this YouTube post/i, 'the ordinary could-not-load card')
    assert.doesNotMatch(html, /og:video|twitter:player|activity\+json|og:image/, 'and nothing to play or fetch')
  }],
  ['the watch url, to Discord', id => `/watch?v=${id}`, async res => assert.doesNotMatch(await res.text(), /og:video|twitter:player/)],
  ['the bare path, to Telegram', id => `/${id}`, async res => assert.doesNotMatch(await res.text(), /og:video/), TELEGRAM],
  ['the activity document', id => `/users/youtube/statuses/${sid(id)}`, async res => {
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'Record not found' })
  }],
  ['the oEmbed callback', id => `/_oembed/${sid(id)}`, async res => assert.equal(res.status, 404)],
  ['the video url', id => `/_media/${encodeURIComponent(`yt:${id}`)}/0`, async res => assert.equal(res.status, 404)],
  ['the poster url', id => `/_media/${encodeURIComponent(`yt:${id}`)}/poster0`, async res => assert.equal(res.status, 404)],
  ['the converter preview', id => `/_card?p=${encodeURIComponent(`/${id}`)}`, async res => {
    const j = await res.json()
    assert.equal(j.ok, false)
    assert.equal(j.reason, 'fetch_fail')
  }],
  ['the public API', id => `/_api/v1?url=${encodeURIComponent(`https://youtu.be/${id}`)}`, async res => {
    const j = await res.json()
    assert.equal(j.ok, false)
    assert.equal(j.error.code, 'fetch_fail')
    assert.equal(j.error.platform, 'yt')
  }],
  ['the d. host', id => `https://d.mbedfx.app/${id}`, async res => assert.equal(res.status, 404)],
  ['the .mp4 suffix', id => `/shorts/${id}.mp4`, async res => assert.equal(res.status, 404)],
  ['the converter page getting ready', id => `/_prep?p=${encodeURIComponent(`/${id}`)}`, async res => assert.equal(res.status, 200)],
]

for (const [n, [name, path, check, ua]] of SURFACES.entries()) {
  test(`A GONE ID COSTS NO CONTAINER CALL AND NO ALARM: ${name}`, async () => {
    const at = String(n).padStart(2, '0')
    for (const [id, answer] of [[`goneSfc${at}aA`, NOT_FOUND], [`goneSfc${at}aB`, BAD_REQUEST]]) {
      say(id, answer)
      const it = instance()
      await check(await it.ask(path(id), ua))
      await it.settle()
      assert.ok(askedAbout(id) > 0, 'precondition: YouTube was asked, so this surface reached the loader')
      assert.deepEqual(it.container, [], 'no mux and no metadata extract, so no jar left the Worker')
      assert.deepEqual(it.alarms, [], 'and no alarm to retry one')
      assert.equal(it.counted('notfound'), 1, 'counted as what it is')
      assert.equal(it.counted('assert_fail'), 0, 'not as an oEmbed miss')
      assert.equal(it.counted('yt_innertube_fail'), 0, 'nor against Innertube, which was right')
    }
  })
}

test('A REAL VIDEO YOUTUBE WILL NOT DESCRIBE STILL MUXES, WITH THE JAR, on every answer that is not "gone"', async () => {
  let n = 0
  for (const [why, oembed, innertube] of [
    ['an ordinary video behind the bot wall', VIDEO],
    ['embedding disabled', refusal(401, 'Unauthorized')],
    ['private', refusal(403, 'Forbidden')],
    ['rate limited', refusal(429, 'Too Many Requests')],
    ['a server error', refusal(500, 'Internal Server Error')],
    ['a reset connection', () => { throw new TypeError('reset') }],
    ['an HTML 404, which is /oembed having moved', () => new Response('<title>Error 404 (Not Found)!!1</title>', { status: 404, headers: { 'content-type': 'text/html; charset=UTF-8' } })],
    ['a 400 about a possible id', BAD_REQUEST],
    ['a 404 about a video Innertube knows', NOT_FOUND, KNOWN],
  ]) {
    for (const [surface, path] of [['head', id => `/${id}`], ['document', id => `/users/youtube/statuses/${sid(id)}`], ['API', id => `/_api/v1?url=/${id}`]]) {
      const id = `realVid${String(n++).padStart(2, '0')}aA`
      say(id, oembed, innertube)
      const it = instance()
      const res = await it.ask(path(id))
      await it.settle()
      assert.equal(res.status, 200, `${why}, ${surface}`)
      const mux = it.container.filter(b => !b.meta)
      assert.equal(mux.length > 0, true, `${why}, ${surface}: the container was asked`)
      assert.equal(mux[0].page, page(id))
      assert.match(mux[0].cookies, /COOKIE-FIXTURE/, `${why}, ${surface}: with the jar, as before`)
      assert.ok(it.alarms.includes(`mux/yt:${id}/0`), `${why}, ${surface}: and the alarm armed`)
      assert.equal(it.counted('notfound'), 0)
    }
  }
})

// ── When the mux starts.

test('A COLD PASTE\'S MUX STARTS WHEN oEmbed ANSWERS, whatever it says short of "gone", without waiting for Innertube', async () => {
  // It started before anything was asked until 2026-12-23. Innertube is the slow leg (about 1.7 s from
  // production), so waiting for the whole fetch would hand back the head start 1.15.0 bought.
  for (const [id, answer] of [['goneTime0aA', VIDEO], ['goneTime2aA', refusal(403, 'Forbidden')], ['goneTime3aA', () => { throw new TypeError('reset') }]]) {
    let oembedAt = 0
    let innertubeAt = 0
    say(id, async () => { await slow(60); oembedAt = Date.now(); return answer() }, async () => { await slow(400); innertubeAt ||= Date.now(); return WALL() })
    const it = instance()
    await it.ask(`/${id}`)
    await it.settle()
    assert.ok(it.container[0].at >= oembedAt, `${id}: not before YouTube had answered`)
    assert.ok(it.container[0].at < innertubeAt, `${id}: ${it.container[0].at - innertubeAt} ms after Innertube first answered, must be before`)
  }
})

test('A PASTE THE POST CACHE HOLDS STARTS ITS MUX WITH NO QUESTION ASKED', async () => {
  const id = 'goneTime1aA'
  say(id, VIDEO)
  const it = instance()
  await it.ask(`/${id}`)
  await it.settle()
  const [asked, muxes] = [askedAbout(id), it.container.length]
  await it.ask(`/${id}`)
  await it.settle()
  assert.equal(askedAbout(id), asked, 'the Post was cached, so nobody was asked again')
  assert.ok(it.container.length > muxes, 'and the degraded card\'s next render tried the mux again')
})

// ── Remembering the answer.

test('A GONE ID IS NOT ASKED ABOUT AGAIN, in this isolate or in another one that shares the cache', async () => {
  const id = 'goneKeep0aA'
  say(id, NOT_FOUND)
  const it = instance()
  await it.ask(`/${id}`)
  const once = askedAbout(id)
  assert.ok(once > 0)
  for (const path of [`/${id}`, `/watch?v=${id}`, `/users/youtube/statuses/${sid(id)}`, `/_card?p=/${id}`]) await it.ask(path)
  assert.equal(askedAbout(id), once, 'four more requests on three surfaces, no question')
  assert.equal(it.counted('notfound'), 1, 'and one point, for the one time YouTube was asked')

  // A second module instance has its own memory, so what it knows can only come from the cache.
  const other = await import('../src/worker.ts?isolate=2')
  const there = instance({ cache: it.cache })
  there.deps.fetchPost = other.liveFetchPost
  await there.ask(`/${id}`, DISCORD, other.handle)
  await there.settle()
  assert.equal(askedAbout(id), once, 'the marker answered')
  assert.deepEqual(there.container, [])
  const marker = [...it.cache.store].find(([k]) => k.includes('ytgone'))
  assert.equal(marker[1].headers.get('cache-control'), 'max-age=900')

  const elsewhere = instance()
  elsewhere.deps.fetchPost = other.liveFetchPost
  await elsewhere.ask(`/${id}`, DISCORD, other.handle)
  assert.ok(askedAbout(id) > once, 'control: with neither, YouTube is asked')
})

test('WHERE THE CACHE API DOES NOTHING, THE ISOLATE STILL REMEMBERS', async () => {
  // Cloudflare documents working Cache API operations on custom domains only, and wrangler.jsonc deploys to
  // *.workers.dev.
  const id = 'goneKeep1aA'
  say(id, NOT_FOUND)
  const it = instance({ cache: { async match() { return undefined }, async put() {} } })
  await it.ask(`/${id}`)
  const once = askedAbout(id)
  await it.ask(`/${id}`)
  assert.equal(askedAbout(id), once)
})

test('THE ANSWER LASTS 15 MINUTES, so a video uploaded in the meantime is not refused for the day', async t => {
  const id = 'goneKeep2aA'
  say(id, NOT_FOUND)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const cache = { async match() { return undefined }, async put() {} }
  const it = instance({ cache })
  assert.equal(await liveFetchPost({ p: 'yt', id }, it.env, 'discord', undefined, it.ctx, undefined, undefined, cache), null)
  say(id, VIDEO)
  t.mock.timers.tick(899_000)
  assert.equal(await liveFetchPost({ p: 'yt', id }, it.env, 'discord', undefined, it.ctx, undefined, undefined, cache), null, 'still remembered')
  t.mock.timers.tick(2_000)
  const post = await liveFetchPost({ p: 'yt', id }, it.env, 'discord', undefined, it.ctx, undefined, undefined, cache)
  assert.equal(post.title, 'a real video', 'asked again, and it is there now')
})

test('AN ANSWER THAT IS NOT "GONE" IS NEVER REMEMBERED AS ONE', async () => {
  const id = 'goneKeep3aA'
  say(id, refusal(403, 'Forbidden'))
  const it = instance()
  await it.ask(`/${id}`)
  await it.settle()
  assert.ok(![...it.cache.store.keys()].some(k => k.includes('ytgone')))
})

test('A DELETED VIDEO WHOSE MP4 IS STILL IN R2 IS NOT SERVED, and one YouTube only refuses to describe is', async () => {
  const bytes = id => ({ r2: fakeR2({ [`mux/yt:${id}/0`]: 'MP4-BYTES' }) })
  say('goneHeld0aA', NOT_FOUND)
  say('goneHeld1aA', refusal(403, 'Forbidden'))
  const media = id => `/_media/${encodeURIComponent(`yt:${id}`)}/0`
  assert.equal((await instance(bytes('goneHeld0aA')).ask(media('goneHeld0aA'))).status, 404)
  const held = await instance(bytes('goneHeld1aA')).ask(media('goneHeld1aA'))
  assert.equal(held.status, 200)
  assert.equal(await held.text(), 'MP4-BYTES')
})

// ── A Reddit post that links the video.

test('A REDDIT POST LINKING A DELETED VIDEO STARTS NO MUX, and its card is final', async () => {
  const embed = readFileSync(new URL('./fixtures/reddit-embed-link-youtube.html', import.meta.url), 'utf8')
  const linked = '6j7bugx2hvk'
  reddit = u => (u.startsWith('https://embed.reddit.com/')
    ? new Response(embed, { status: 200 })
    : new Response('<meta name="description" content="2.4M subscribers in the theydidthemath community. x">', { status: 301 }))
  const url = '/r/theydidthemath/comments/1mizdfz/x/'
  try {
    // The control first: a gone answer is remembered, and this id is the fixture's own.
    say(linked, refusal(403, 'Forbidden'))
    const alive = instance()
    await alive.ask(url)
    await alive.settle()
    assert.ok(alive.container.some(b => b.page === page(linked)), 'control: an undescribed video is muxed')

    say(linked, NOT_FOUND)
    const it = instance()
    const html = await (await it.ask(url)).text()
    await it.settle()
    assert.match(html, /mosquito laser/, 'the Reddit post itself is unharmed')
    assert.deepEqual(it.container, [], 'neither the early mux nor the linked card asked the container')
    assert.deepEqual(it.alarms, [])
    // Every other failed linked load is pending, because it may arrive. This one will not, and a card marked
    // pending is never cached, so each render would have loaded it all again.
    const api = await (await it.ask(`/_api/v1?url=${encodeURIComponent(`https://www.reddit.com${url}`)}`)).json()
    assert.equal(api.ok, true)
    assert.equal(api.pending, false)
    assert.ok([...it.cache.store.keys()].some(k => decodeURIComponent(k).includes('resp:')), 'the head was response-cached')
  } finally { reddit = null }
})

// ── The alarm.

const job = id => ({ key: `mux/yt:${id}/0`, slotKey: `yt:${id}`, source: { page: page(id) } })

test('THE ALARM ASKS YOUTUBE BEFORE EACH ATTEMPT, for a job armed while oEmbed was not answering', async () => {
  say('goneAlrm0aA', NOT_FOUND)
  const it = instance()
  assert.equal(await runMuxJob(it.env, job('goneAlrm0aA')), 'gone')
  assert.deepEqual(it.container, [])

  for (const [id, answer] of [['goneAlrm1aA', VIDEO], ['goneAlrm2aA', refusal(403, 'Forbidden')], ['goneAlrm3aA', () => { throw new TypeError('reset') }]]) {
    say(id, answer)
    const real = instance()
    assert.equal(await runMuxJob(real.env, job(id)), false, 'the container refused, so there are no bytes')
    assert.equal(real.container.length, 1, `${id}: and it was asked`)
  }

  // Bytes already there answer the job. YouTube is not asked, and a deletion does not undo a finished mux.
  say('goneAlrm4aA', NOT_FOUND)
  const warm = instance({ r2: fakeR2({ 'mux/yt:goneAlrm4aA/0': 'MP4' }) })
  assert.equal(await runMuxJob(warm.env, job('goneAlrm4aA')), true)
  assert.equal(askedAbout('goneAlrm4aA'), 0)
})

test('A GONE JOB ENDS: no retry is scheduled, no give-up mark is left, and an old mark is cleared', async () => {
  // The real MuxRunner, whose one import that Node lacks is stood in for. Its marks are how this was found:
  // `muxfail/` should list videos that could not be made, not words a scanner tried.
  registerHooks({
    resolve: (spec, ctx, next) => (spec === 'cloudflare:workers'
      ? { url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}', shortCircuit: true }
      : next(spec, ctx)),
  })
  const { MuxRunner } = await import('../src/muxrunner.ts')
  const run = async (id, attempt) => {
    const it = instance({ r2: fakeR2({ [muxFailMarkKey(job(id).key)]: '' }) })
    const store = new Map([['job', job(id)], ['attempt', attempt]])
    let alarm = null
    const storage = {
      async get(k) { return store.get(k) }, async put(k, v) { store.set(k, v) }, async deleteAll() { store.clear() },
      async setAlarm(at) { alarm = at }, async getAlarm() { return alarm },
    }
    await new MuxRunner({ storage }, it.env).alarm()
    return { it, alarm, left: store.size, marked: it.r2.store.has(muxFailMarkKey(job(id).key)) }
  }
  say('goneAlrm5aA', NOT_FOUND)
  const gone = await run('goneAlrm5aA', 0)
  assert.deepEqual([gone.alarm, gone.left, gone.marked, gone.it.container.length], [null, 0, false, 0])
  // The control: a video that exists and will not mux is retried.
  say('goneAlrm6aA', VIDEO)
  const real = await run('goneAlrm6aA', 0)
  assert.ok(real.alarm > Date.now())
  assert.equal(real.it.container.length, 1)

  // And the Node adapter's runner, which is that class rebuilt around the same runMuxJob.
  say('goneAlrm7aA', NOT_FOUND)
  const { key } = job('goneAlrm7aA')
  const it = instance({ r2: fakeR2({ [muxFailMarkKey(key)]: '' }) })
  const armed = []
  const runner = inProcessMuxRunner(it.env, p => armed.push(p), { first: () => 0, next: n => { armed.push(n); return 60_000 }, run: runMuxJob })
  await runner.getByName(key).schedule(job('goneAlrm7aA'))
  await slow(20)
  await Promise.all(armed)
  assert.equal(it.r2.store.has(muxFailMarkKey(key)), false)
  assert.equal(it.container.length, 0)
  runner.close()
})
