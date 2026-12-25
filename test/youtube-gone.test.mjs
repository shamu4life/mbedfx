import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { inProcessMuxRunner } from '../adapters/node/bindings.ts'
import { handle, liveFetchPost, muxFailMarkKey, runMuxJob } from '../src/worker.ts'
import { innertubeKnows } from '../src/platforms/youtube/innertube.ts'
import { fetchYouTube, youtubeSaysGone } from '../src/platforms/youtube/fetch.ts'
import { oembedSaysGone } from '../src/platforms/youtube/normalize.ts'
import { MUX_RETRY_MS } from '../src/muxpolicy.ts'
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
/** What Innertube answered for every id oEmbed denied. The wall and this are the two ways to know nothing. */
const DENIED = () => Response.json({ playabilityStatus: { status: 'ERROR', reason: 'This video is unavailable' } })
const HUNG = (_u, { signal } = {}) => new Promise((_, no) => {
  if (signal?.aborted) no(signal.reason) // as fetch does: askTwice's second ask arrives with the signal spent
  signal?.addEventListener('abort', () => no(signal.reason))
})
const KNOWN = () => Response.json(JSON.parse(readFileSync(new URL('./fixtures/youtube-innertube-ordinary.json', import.meta.url), 'utf8')))

const youtube = { oembed: new Map(), innertube: new Map(), asked: [] }
/** What YouTube says about one id. An id nobody described fails the test that asked for it. */
const say = (id, oembed, innertube = WALL) => { youtube.oembed.set(id, oembed); youtube.innertube.set(id, innertube) }
const askedAbout = id => youtube.asked.filter(a => a.endsWith(id)).length
const oembedAsks = id => youtube.asked.filter(a => a === `oembed ${id}`).length
/** For fetchYouTube directly: oEmbed says `first` and then hangs, with Innertube walled. */
const inTurnByLeg = first => { const oembed = inTurn(first, HUNG); return async (u, init) => (String(u).includes('/oembed') ? oembed(u, init) : WALL()) }
/** One answer after another, the last one from then on. */
const inTurn = (...answers) => { let n = 0; return (...a) => answers[Math.min(n++, answers.length - 1)](...a) }
/** As fetch does: an answer that is late for its signal is an abort, or a slow stub would hide a short limit. */
const untilAborted = (answer, { signal } = {}) => Promise.race([answer, HUNG('', { signal })])
let reddit = null
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const u = String(input)
  if (u.startsWith('https://www.youtube.com/oembed')) {
    const id = new URL(new URL(u).searchParams.get('url')).searchParams.get('v')
    youtube.asked.push(`oembed ${id}`)
    return untilAborted(youtube.oembed.get(id)(u, init), init)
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
/**
 * An instance with a loaded pool, a container that records and refuses, and a runner that records what it was asked to
 * start and does it, as MuxRunner does since 2026-12-25 (test/yt-mux-in-runner.test.mjs has the real one).
 */
function instance({ r2 = fakeR2(), cache = fakeCache() } = {}) {
  const container = []
  const alarms = []
  const armedAt = []
  const runs = new Map()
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
    MUX_RUNNER: { getByName: key => ({
      async start(job) {
        if (runs.has(key)) return 'busy'
        alarms.push(key); armedAt.push(Date.now())
        runs.set(key, runMuxJob(env, job, {}, { asked: true }).catch(() => false).finally(() => runs.delete(key)))
        return 'started'
      },
      async over() { await runs.get(key) },
      async schedule() { throw new Error('a YouTube page is started, not scheduled') },
    }) },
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
    env, ctx, deps, container, alarms, armedAt, r2, cache,
    /** How much work the request has handed to waitUntil, i.e. what survives a reader who hangs up. */
    kept: () => work.length,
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
    [403, json, 'Forbidden', 'private, or removed for breaking the rules: not an answer about the id'],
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

test('INNERTUBE HAS THREE THINGS TO SAY: here it is, there is none, or nothing', () => {
  assert.equal(innertubeKnows({ playabilityStatus: { status: 'ERROR', reason: 'This video is unavailable' } }), false)
  assert.equal(innertubeKnows({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } }), undefined, 'the wall')
  for (const junk of [null, undefined, 'x', [], {}, { videoDetails: {} }, { playabilityStatus: {} }]) assert.equal(innertubeKnows(junk), undefined)
  // Any sign of the video outranks the verdict beside it, which is UNPLAYABLE even on an ordinary one.
  for (const sign of [{ videoDetails: { videoId: 'x' } }, { videoDetails: { isLive: true } }, { microformat: { playerMicroformatRenderer: {} } }]) {
    assert.equal(innertubeKnows({ playabilityStatus: { status: 'ERROR' }, ...sign }), true, JSON.stringify(sign))
  }
})

test('ONE 404 IS NOT ENOUGH ON ITS OWN: it is confirmed by Innertube or by the id, or asked again', async () => {
  // REWRITTEN 2026-12-23, after review. This pinned "404 beside a walled Innertube is gone", full stop. The wall
  // is what about 40% of ordinary videos meet from here, so that was one answer from one YouTube machine.
  const ask = async (oembed, innertube, id = 'goneRule0aA') => {
    let asks = 0
    const got = await fetchYouTube({ p: 'yt', id }, async (u, init) => (String(u).includes('/oembed') ? (asks++, oembed(u, init)) : innertube(u, init)))
    return [got.gone, asks, got.ok]
  }
  const refused = () => new Response('', { status: 403 })
  assert.deepEqual(await ask(NOT_FOUND, DENIED), ['confirmed', 1, false], 'Innertube agrees')
  assert.deepEqual(await ask(BAD_REQUEST, WALL, 'goneRule0aB'), ['confirmed', 1, false], 'no real id ends in B, so the wall does not matter')
  assert.deepEqual(await ask(NOT_FOUND, inTurn(DENIED, WALL)), ['confirmed', 1, false], 'one client saying so outlives the other being walled')
  assert.deepEqual(await ask(NOT_FOUND, inTurn(WALL, DENIED)), ['confirmed', 1, false])
  for (const innertube of [WALL, refused, () => { throw new TypeError('reset') }]) {
    assert.deepEqual(await ask(NOT_FOUND, innertube), ['unconfirmed', 2, false], 'no witness, so oEmbed is asked again')
  }
  // The second ask decides, and it can bring the video with it.
  assert.deepEqual(await ask(inTurn(NOT_FOUND, VIDEO), WALL), [undefined, 2, true])
  assert.deepEqual(await ask(inTurn(NOT_FOUND, refusal(403, 'Forbidden')), WALL), [undefined, 2, false])
  assert.deepEqual(await ask(inTurn(NOT_FOUND, () => { throw new TypeError('reset') }), WALL), [undefined, 3, false], 'no second answer is not a second no')
  // Innertube knowing the video overrules oEmbed, however little it knows.
  for (const known of [KNOWN, () => Response.json({ videoDetails: { isLive: true } })]) {
    assert.deepEqual(await ask(NOT_FOUND, known), [undefined, 1, false])
  }
  // And no oEmbed no, no question.
  for (const oembed of [refusal(401, 'Unauthorized'), refusal(403, 'Forbidden')]) {
    for (const innertube of [WALL, DENIED]) assert.deepEqual(await ask(oembed, innertube), [undefined, 1, false])
  }
})

test('A SLOW, BROKEN OR MISSING ANSWER IS "NOT KNOWN" for the oEmbed-only ask too', async () => {
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => NOT_FOUND()), true)
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => { throw new TypeError('reset') }), false)
  assert.equal(await youtubeSaysGone('goneRule1aA', async () => new Response('', { status: 503 })), false)
  // A request that never answers ends on its own signal, or the mux behind it would never start.
  let timer
  const tooLong = new Promise(r => { timer = setTimeout(r, 6000, 'still waiting') })
  const t0 = Date.now()
  assert.equal(await Promise.race([youtubeSaysGone('goneRule1aA', HUNG), tooLong]), false)
  assert.ok(Date.now() - t0 < 3000, 'at the mux\'s limit, not the title\'s')
  clearTimeout(timer)
})

// ── Every surface.

/** no-store: with no header of ours the zone adds one, and this answer may be different in a moment. */
const notStored = async res => {
  assert.equal(res.status, 404)
  assert.equal(res.headers.get('cache-control'), 'no-store')
}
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
  ['the video url', id => `/_media/${encodeURIComponent(`yt:${id}`)}/0`, notStored],
  ['the poster url', id => `/_media/${encodeURIComponent(`yt:${id}`)}/poster0`, notStored],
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
    // Confirmed by Innertube, confirmed by the id, and unconfirmed: three strengths, one outcome for the request.
    for (const [id, answer, innertube] of [[`goneSfc${at}aA`, NOT_FOUND, DENIED], [`goneSfc${at}aB`, BAD_REQUEST, WALL], [`goneSfc${at}aE`, NOT_FOUND, WALL]]) {
      say(id, answer, innertube)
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
    ['a 404 about a broadcast Innertube only calls live', NOT_FOUND, () => Response.json({ videoDetails: { isLive: true } })],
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

test('A COLD PASTE\'S MUX AND ITS ALARM START WHEN oEmbed ANSWERS, whatever it says short of "gone", without waiting for Innertube', async () => {
  // Both started before anything was asked until 2026-12-23. Innertube is the leg that can take 2.5 s, so
  // waiting for the whole fetch would hand back the head start 1.15.0 bought.
  for (const [id, answer] of [['goneTime0aA', VIDEO], ['goneTime2aA', refusal(403, 'Forbidden')], ['goneTime3aA', () => { throw new TypeError('reset') }]]) {
    let oembedAt = 0
    let innertubeAt = 0
    say(id, async () => { await slow(60); oembedAt = Date.now(); return answer() }, async () => { await slow(400); innertubeAt ||= Date.now(); return WALL() })
    const it = instance()
    await it.ask(`/${id}`)
    await it.settle()
    assert.ok(it.container[0].at >= oembedAt, `${id}: not before YouTube had answered`)
    assert.ok(it.container[0].at < innertubeAt, `${id}: ${it.container[0].at - innertubeAt} ms after Innertube first answered, must be before`)
    assert.ok(it.armedAt[0] < innertubeAt, `${id}: the alarm too, for the mux this request will not live to finish`)
  }
})

test('AN oEmbed THAT HANGS COSTS THE HEAD START, NOT THE VIDEO: the mux and its alarm still start, reader or no reader', async () => {
  // Found in review, 2026-12-23: the ask had no bound and nothing kept the load alive, so a crawler that hung
  // up first left no mux and no alarm, where the old T0 dispatch had left both.
  say('goneHang0aA', HUNG)
  say('goneHang1aA', HUNG)
  const it = instance()
  const job = instance()
  const t0 = Date.now()
  const head = it.ask('/goneHang0aA')
  const alarm = runMuxJob(job.env, { key: 'mux/yt:goneHang1aA/0', slotKey: 'yt:goneHang1aA', source: { page: page('goneHang1aA') } })
  await slow(50)
  assert.deepEqual(it.container, [], 'precondition: nothing has started, YouTube has not answered')
  assert.ok(it.kept() > 0, 'but the load is in waitUntil, so it goes on if the reader leaves now')
  let timer
  const tooLong = new Promise(r => { timer = setTimeout(r, 6000, 'still waiting') })
  assert.equal(await Promise.race([alarm, tooLong]), false, 'the alarm gives up on the answer and tries the mux')
  assert.equal(job.container.length, 1)
  const res = await Promise.race([head, tooLong])
  clearTimeout(timer)
  assert.equal(res.status, 200)
  assert.ok(Date.now() - t0 < 5000, `inside the head's own deadline (${Date.now() - t0} ms)`)
  await it.settle()
  assert.ok(it.container[0].at - t0 < 3000, `the mux did not wait for the head (${it.container[0].at - t0} ms)`)
  assert.ok(it.alarms.includes('mux/yt:goneHang0aA/0'))
})

test('A SLOW oEmbed STILL NAMES THE VIDEO: at 2.5 s the mux goes ahead, and the card waits for the title', async () => {
  // Review, 2026-12-23: one 2.5 s limit did both jobs, so an oEmbed that took 3 s cost an ordinary video its
  // title and author, and the cached Post kept them off for 15 minutes.
  const id = 'goneSlow0aA'
  say(id, async () => { await slow(3000); return VIDEO() })
  const it = instance()
  const t0 = Date.now()
  assert.match(await (await it.ask(`/${id}`)).text(), /a real video/)
  await it.settle()
  const started = it.container[0].at - t0
  assert.ok(started >= 2400 && started < 2950, `the mux started at the limit, not with the answer (${started} ms)`)
  const asked = askedAbout(id)
  assert.match(await (await it.ask(`/${id}`)).text(), /a real video/)
  assert.equal(askedAbout(id), asked, 'and a Post with its title is cached like any other')
})

test('A TITLE THAT NEVER CAME IS NOT CACHED AS THE TITLE, and a refusal still is', async () => {
  const id = 'goneSlow1aA'
  // Innertube knows the video, so only the title is missing.
  say(id, HUNG, KNOWN)
  const it = instance()
  const keep = setInterval(() => {}, 1000)
  const [html, api] = await Promise.all([
    it.ask(`/${id}`).then(res => res.text()),
    it.ask(`/_api/v1?url=/${id}`).then(async res => [res.headers.get('cache-control'), await res.json()]),
  ])
  clearInterval(keep)
  assert.match(html, /YouTube video/, 'a card all the same')
  assert.deepEqual([api[0], api[1].pending, api[1].post.title], ['no-store', true, 'YouTube video'])
  await it.settle()
  assert.deepEqual([...it.cache.store.keys()].filter(k => decodeURIComponent(k).includes(id)), [], 'neither the Post nor its card')
  say(id, VIDEO, KNOWN)
  assert.match(await (await it.ask(`/${id}`)).text(), /a real video/, 'so the next paste has it')

  // The control: YouTube declining to describe a video is its answer, and that Post caches as it always has.
  say('goneSlow2aA', refusal(403, 'Forbidden'))
  const declined = instance()
  await declined.ask('/goneSlow2aA')
  await declined.settle()
  assert.ok([...declined.cache.store.keys()].some(k => decodeURIComponent(k).includes('goneSlow2aA')))
})

test('THE SECOND ASK GETS ONE SECOND, or what is left of the first one\'s 4.5', async () => {
  // Without its own limit a doubtful 404 could hold the head for 9 s, past anything Discord waits for.
  const keep = setInterval(() => {}, 1000)
  const timed = async (first, id) => {
    const t0 = Date.now()
    const got = await fetchYouTube({ p: 'yt', id }, inTurnByLeg(first))
    return [Date.now() - t0, got]
  }
  const [[quick, a], [tail, b]] = await Promise.all([
    timed(NOT_FOUND, 'goneTwce0aA'),
    timed(async () => { await slow(4000); return NOT_FOUND() }, 'goneTwce1aA'),
  ])
  clearInterval(keep)
  assert.ok(quick >= 950 && quick < 2000, `one second (${quick} ms)`)
  assert.ok(tail < 4850, `4 s and the half second left, not 4 and 1 (${tail} ms)`)
  for (const got of [a, b]) assert.deepEqual([got.ok, got.gone, got.late], [false, undefined, true], 'no second answer: not gone, and not cached')
})

test('THE EARLY START STAYS INSIDE ITS CAP: with two muxes running, a third waits for its own Post', async () => {
  // SPECULATIVE_MUX_CAP is 2 per isolate. A fresh module instance, because these muxes never answer and would
  // cap out every test after this one. settleMux is not under the cap, so the third still muxes in the end.
  // With no runner, since 2026-12-25: with one, YouTube's muxes are the runner's and fill no place in the isolate.
  const own = await import('../src/worker.ts?isolate=cap')
  const it = instance()
  delete it.env.MUX_RUNNER
  it.deps.fetchPost = own.liveFetchPost
  const started = []
  it.env.MEDIA_RESOLVER = { getByName: () => ({ fetch: (_u, init) => { started.push({ at: Date.now(), page: JSON.parse(init.body).page }); return new Promise(() => {}) } }) }
  let innertubeAt = 0
  const late = async () => { await slow(300); innertubeAt = Date.now(); return WALL() }
  for (const id of ['goneCapd0aA', 'goneCapd1aA']) {
    say(id, VIDEO, late)
    innertubeAt = 0
    await it.ask(`/${id}`, DISCORD, own.handle)
    assert.ok(started.some(j => j.page === page(id)), 'precondition: two muxes in flight')
  }
  let firstLate = 0
  say('goneCapd2aA', VIDEO, async () => { await slow(300); firstLate ||= Date.now(); return WALL() })
  await it.ask('/goneCapd2aA', DISCORD, own.handle)
  const third = started.find(j => j.page === page('goneCapd2aA'))
  assert.ok(third.at >= firstLate, 'the third did not start early')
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
  say(id, NOT_FOUND, DENIED)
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
  say(id, NOT_FOUND, DENIED)
  const it = instance({ cache: { async match() { return undefined }, async put() {} } })
  await it.ask(`/${id}`)
  const once = askedAbout(id)
  await it.ask(`/${id}`)
  assert.equal(askedAbout(id), once)
})

test('THE ANSWER LASTS 15 MINUTES, so a video uploaded in the meantime is not refused for the day', async t => {
  const id = 'goneKeep2aA'
  say(id, NOT_FOUND, DENIED)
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

test('AN ANSWER NOBODY CONFIRMED IS NOT REMEMBERED: the video is back on the next request', async () => {
  // The review's reproduction: YouTube wrong about a real video for one request, with Innertube walled. The
  // failure card, the 404 document and the 404 on a stored mp4 then lasted 15 minutes across the colo.
  const id = 'goneKeep3aA'
  const it = instance()
  say(id, NOT_FOUND, WALL)
  assert.match(await (await it.ask(`/${id}`)).text(), /Couldn['’]t load this YouTube post/i, 'refused while oEmbed says so twice')
  await it.settle()
  assert.deepEqual([it.container.length, it.alarms.length], [0, 0], 'and dispatched nothing')
  assert.ok(![...it.cache.store.keys()].some(k => k.includes('ytgone')), 'no marker for the colo')
  say(id, VIDEO, WALL)
  assert.match(await (await it.ask(`/${id}`)).text(), /a real video/, 'and nothing in the isolate either')
  assert.equal((await it.ask(`/users/youtube/statuses/${sid(id)}`)).status, 200)
  await it.settle()
  assert.ok(it.container.length > 0)

  // A 404 the second ask does not repeat never reaches the reader at all.
  say('goneKeep4aA', inTurn(NOT_FOUND, VIDEO), WALL)
  assert.match(await (await instance().ask('/goneKeep4aA')).text(), /a real video/)
  // And an answer that was never "gone" leaves no marker, whatever Innertube thought.
  say('goneKeep5aA', refusal(403, 'Forbidden'), DENIED)
  const kept = instance()
  await kept.ask('/goneKeep5aA')
  await kept.settle()
  assert.ok(![...kept.cache.store.keys()].some(k => k.includes('ytgone')))
})

test('A SCAN CANNOT PUSH OUT THE NOTES ABOUT REAL POSTS, and its own memory is bounded', async () => {
  // The first version kept both in metaFailed, whose 512 entries a scanner could turn over in one pass. What
  // that map holds is "the container just failed on this post": losing it buys another 2-6 s extract.
  const cache = { async match() { return undefined }, async put() {} }
  const it = instance({ cache })
  const load = ref => liveFetchPost(ref, it.env, 'discord', undefined, it.ctx, undefined, undefined, cache)
  const dm = { p: 'dm', id: 'x9gonesc' }
  await load(dm)
  await load(dm)
  assert.equal(it.container.length, 1, 'precondition: the second ask was answered from the note')
  const junk = n => `goneSc${String(n).padStart(4, '0')}A`
  for (let n = 0; n <= 512; n++) { say(junk(n), NOT_FOUND, DENIED); await load({ p: 'yt', id: junk(n) }) }
  await load(dm)
  assert.equal(it.container.length, 1, 'and still is, 513 junk ids later')
  const [first, last] = [askedAbout(junk(0)), askedAbout(junk(512))]
  await load({ p: 'yt', id: junk(512) })
  await load({ p: 'yt', id: junk(0) })
  assert.equal(askedAbout(junk(512)), last, 'the newest is remembered')
  assert.ok(askedAbout(junk(0)) > first, 'the oldest was let go')
})

// ── A video that is gone from YouTube and still in R2.

test('A STORED VIDEO KEEPS SERVING AFTER ITS DELETION, and YouTube is not asked about it', async () => {
  // REWRITTEN 2026-12-23, after review. This pinned the opposite, a 404 for a deleted video still in R2. That
  // broke every message it had been pasted into, 60 days before the bucket's own expiry would.
  const media = (id, i) => `/_media/${encodeURIComponent(`yt:${id}`)}/${i}`
  const id = 'goneHeld0aA'
  say(id, NOT_FOUND, DENIED)
  const it = instance({ r2: fakeR2({ [`mux/yt:${id}/0`]: 'MP4-BYTES' }) })
  const thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
  const served = async () => {
    const video = await it.ask(media(id, 0))
    assert.equal(video.status, 200)
    assert.equal(video.headers.get('content-type'), 'video/mp4')
    assert.equal(await video.text(), 'MP4-BYTES')
    const part = await handle(new Request(`https://mbedfx.app${media(id, 0)}`, { headers: { 'user-agent': DISCORD, range: 'bytes=0-2' } }), it.env, it.ctx, it.deps)
    assert.equal(part.status, 206, 'ranges too')
    const poster = await it.ask(media(id, 'poster0'))
    assert.deepEqual([poster.status, poster.headers.get('location')], [302, thumb])
    // The d. and .mp4 links are the same file by another address, and sit in messages the same way.
    for (const link of [`https://d.mbedfx.app/${id}`, `/shorts/${id}.mp4`]) {
      const res = await it.ask(link)
      assert.equal(res.status, 302, link)
      assert.match(res.headers.get('location'), new RegExp(`/_media/yt%3A${id}/0$`))
    }
    for (const nothing of [1, 'poster1', 'avatar']) assert.equal((await it.ask(media(id, nothing))).status, 404, `/${nothing}`)
  }
  await served()
  assert.equal(askedAbout(id), 0, 'nobody was asked')

  // A new paste of it is refused like any other gone id, and does not take the file away.
  assert.match(await (await it.ask(`/${id}`)).text(), /Couldn['’]t load this YouTube post/i)
  assert.equal((await it.ask(`/users/youtube/statuses/${sid(id)}`)).status, 404)
  await it.settle()
  assert.deepEqual(it.container, [])
  const asked = askedAbout(id)
  await served()
  assert.equal(askedAbout(id), asked)
})

// ── A Reddit post that links the video.

/** The captured Reddit post, linking `id` instead of the video it really links. */
const redditLinking = id => {
  const embed = readFileSync(new URL('./fixtures/reddit-embed-link-youtube.html', import.meta.url), 'utf8').replaceAll('6j7bugx2hvk', id)
  assert.ok(embed.includes(id), 'precondition: the fixture links a video')
  return u => (u.startsWith('https://embed.reddit.com/')
    ? new Response(embed, { status: 200 })
    : new Response('<meta name="description" content="2.4M subscribers in the theydidthemath community. x">', { status: 301 }))
}

test('A REDDIT POST LINKING A DELETED VIDEO STARTS NO MUX, and answers as the contract says', async () => {
  const url = '/r/theydidthemath/comments/1mizdfz/x/'
  const api = `/_api/v1?url=${encodeURIComponent(`https://www.reddit.com${url}`)}`
  try {
    reddit = redditLinking('goneRddt0aA')
    say('goneRddt0aA', refusal(403, 'Forbidden'), DENIED)
    const alive = instance()
    await alive.ask(url)
    await alive.settle()
    assert.ok(alive.container.some(b => b.page === page('goneRddt0aA')), 'control: a video oEmbed only withholds is muxed')

    reddit = redditLinking('goneRddt1aA')
    say('goneRddt1aA', NOT_FOUND, DENIED)
    const it = instance()
    const html = await (await it.ask(url)).text()
    await it.settle()
    assert.match(html, /mosquito laser/, 'the Reddit post itself is unharmed')
    assert.deepEqual(it.container, [], 'neither the early mux nor the linked card asked the container')
    assert.deepEqual(it.alarms, [])
    // REWRITTEN 2026-12-23, after review: this pinned pending:false. docs/API.md and openapi.json both say a
    // linked post that is gone for good keeps `pending` set, and a published answer outranks a saved render.
    const j = await (await it.ask(api)).json()
    assert.deepEqual([j.ok, j.pending, j.post.media], [true, true, []])
  } finally { reddit = null }
})

test('A LINKED VIDEO ALREADY KNOWN TO BE GONE IS NOT ASKED ABOUT, by the early mux or by the card', async () => {
  try {
    reddit = redditLinking('goneRddt2aA')
    say('goneRddt2aA', NOT_FOUND, DENIED)
    const it = instance()
    // The marker alone, as another isolate in this colo would have left it.
    await it.cache.put('https://mbedfx.internal/ytgone/goneRddt2aA', new Response(''))
    await it.ask('/r/theydidthemath/comments/1mizdfz/x/')
    await it.settle()
    assert.equal(askedAbout('goneRddt2aA'), 0)
    assert.deepEqual(it.container, [])
  } finally { reddit = null }
})

// ── The alarm.

const job = id => ({ key: `mux/yt:${id}/0`, slotKey: `yt:${id}`, source: { page: page(id) } })

test('THE ALARM ASKS YOUTUBE BEFORE EACH ATTEMPT, for a job armed while oEmbed was not answering', async () => {
  say('goneAlrm0aA', NOT_FOUND, DENIED)
  const it = instance()
  assert.equal(await runMuxJob(it.env, job('goneAlrm0aA')), 'gone')
  // Unconfirmed: a throw, which both runners read as an attempt that learned nothing about the video.
  say('goneAlrm8aA', NOT_FOUND, WALL)
  await assert.rejects(runMuxJob(it.env, job('goneAlrm8aA')), /unconfirmed/)
  assert.deepEqual(it.container, [], 'no mux while oEmbed says there is no such video')

  for (const [id, answer] of [['goneAlrm1aA', VIDEO], ['goneAlrm2aA', refusal(403, 'Forbidden')], ['goneAlrm3aA', () => { throw new TypeError('reset') }]]) {
    say(id, answer)
    const real = instance()
    assert.equal(await runMuxJob(real.env, job(id)), false, 'the container refused, so there are no bytes')
    assert.equal(real.container.length, 1, `${id}: and it was asked`)
  }

  // Bytes already there answer the job. YouTube is not asked, and a deletion does not undo a finished mux.
  say('goneAlrm4aA', NOT_FOUND, DENIED)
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
  const run = async (id, attempt, marked = true) => {
    const it = instance({ r2: fakeR2(marked ? { [muxFailMarkKey(job(id).key)]: '' } : {}) })
    const store = new Map([['job', job(id)], ['attempt', attempt]])
    let alarm = null
    const storage = {
      async get(k) { return store.get(k) }, async put(k, v) { store.set(k, v) }, async deleteAll() { store.clear() },
      async setAlarm(at) { alarm = at }, async getAlarm() { return alarm },
    }
    await new MuxRunner({ storage }, it.env).alarm()
    return { it, alarm, left: store.size, marked: it.r2.store.has(muxFailMarkKey(job(id).key)) }
  }
  say('goneAlrm5aA', NOT_FOUND, DENIED)
  const gone = await run('goneAlrm5aA', 0)
  assert.deepEqual([gone.alarm, gone.left, gone.marked, gone.it.container.length], [null, 0, false, 0])
  // The control: a video that exists and will not mux is retried.
  say('goneAlrm6aA', VIDEO)
  const real = await run('goneAlrm6aA', 0)
  assert.ok(real.alarm > Date.now())
  assert.equal(real.it.container.length, 1)
  // And so is one YouTube denied with nobody to confirm it, without a container call.
  say('goneAlrm9aA', NOT_FOUND, WALL)
  const doubted = await run('goneAlrm9aA', 0)
  assert.ok(doubted.alarm > Date.now())
  assert.equal(doubted.it.container.length, 0)
  // On the last attempt it leaves no mark, which would hide the video everywhere for six hours over an answer
  // nobody confirmed. The control is a last attempt the container failed: that one is a verdict, and marks.
  const last = await run('goneAlrm9aA', MUX_RETRY_MS.length, false)
  assert.deepEqual([last.alarm, last.left, last.marked, last.it.container.length], [null, 0, false, 0])
  const failed = await run('goneAlrm6aA', MUX_RETRY_MS.length, false)
  assert.deepEqual([failed.alarm, failed.left, failed.marked, failed.it.container.length], [null, 0, true, 1])

  // And the Node adapter's runner, which is that class rebuilt around the same runMuxJob.
  say('goneAlrm7aA', NOT_FOUND, DENIED)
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
