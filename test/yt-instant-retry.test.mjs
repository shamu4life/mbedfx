import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { YT_MUX_BOT_MS, handle, probePools, runMuxJob } from '../src/worker.ts'
import { POOL_PROBES } from '../src/poolprobe.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import {
  MUX_PAGE_WALL_MS, MUX_RETRY_WITHIN_MS, YT_CLIENT_LISTS, asksAgain, leadList, otherList, ranList, ytGateWhy,
} from '../src/muxpolicy.ts'

/**
 * YOUTUBE'S BOT CHECK GETS ONE MORE TRY AT ONCE, and the two player-client lists on trial (2026-12-25).
 *
 * Measured on production on 2026-12-24 and 12-25: YouTube refused 13 of 23 page muxes in fifteen minutes with
 * "Sign in to confirm you're not a bot", jar and all, following neither the video nor the container, each in
 * about 2 s. A second ask usually works, and the next one used to be the alarm's, 35 s away. The why and the
 * limits are at asksAgain in src/muxpolicy.ts.
 *
 * NO NETWORK. oEmbed and Innertube are answered here and every other host throws; the container is a stub.
 * The ids are made up, and each test has its own, because muxInflight is a module-level map.
 */
const OEMBED = { title: 'a title', author_name: 'a channel', author_url: 'https://www.youtube.com/@achannel', thumbnail_url: 'https://i.ytimg.com/vi/x/hqdefault.jpg' }
globalThis.fetch = async url => {
  const u = String(url)
  if (u.includes('youtube.com/oembed')) return Response.json(OEMBED)
  if (u.includes('/youtubei/')) return new Response('offline', { status: 503 })
  throw new Error(`unexpected network call in an offline test: ${u}`)
}
// The container's own reasons are logged on purpose. Kept here so a test can read them and the run stays quiet.
const logged = []
console.error = (...args) => { logged.push(args.map(String).join(' ')) }

const COOKIE = '# Netscape HTTP Cookie File\n.example\tTRUE\t/\tTRUE\t0\tsid\tCOOKIE-FIXTURE\n'
const JAR = { YT_ACCOUNTS: JSON.stringify([{ label: 'yt1', cookies: COOKIE }]) }

/** What the container answers. `clients` is echoed only when the request named a list, as server.py does. */
const says = (status, error, detail, body, extra = {}) => Response.json(
  { error, ...(detail ? { detail } : {}), run_ms: 1, uptime_s: 1, variant: 'page', ...(body.clients ? { clients: body.clients } : {}), ...extra }, { status })
const refusal = body => says(502, 'mux failed', 'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser', body)
const video = body => new Response('MP4', {
  headers: { 'content-type': 'video/mp4', 'content-length': '3', 'x-mux-variant': 'page', ...(body.clients ? { 'x-mux-clients': body.clients } : {}) },
})

/** A container that gives the nth call the nth answer, and remembers the slot and the body of every call. */
function container(...answers) {
  const calls = []
  return {
    calls,
    binding: {
      getByName: slot => ({
        fetch: async (_url, init) => {
          const body = JSON.parse(init.body)
          calls.push({ slot, body })
          const answer = answers[Math.min(calls.length, answers.length) - 1]
          return answer(body)
        },
      }),
    },
  }
}
function fakeR2() {
  const store = new Map()
  return {
    store,
    async head(k) { const v = store.get(k); return v ? { size: v.length, uploaded: new Date() } : null },
    async get(k) { const v = store.get(k); return v ? { body: new Response(v).body, size: v.length } : null },
    async put(k, body) { store.set(k, new Uint8Array(await new Response(body).arrayBuffer())) },
    async delete(k) { store.delete(k) },
  }
}
const envWith = (c, over = {}) => {
  const rows = []
  return {
    rows, stage: () => rows.filter(r => r.blobs[1] === 'stage_times'), mux: () => rows.filter(r => r.blobs[1].startsWith('mux_')),
    env: {
      AE: { writeDataPoint(d) { rows.push(d) } }, ASSETS: { async fetch() { return new Response('a') } }, TRANSLATE_GOOGLE: 'off',
      MEDIA_RESOLVER: c.binding, MEDIA_CACHE: fakeR2(), ...over,
    },
  }
}
const ref = id => ({ p: 'yt', id })
const job = (r, page = `https://www.youtube.com/watch?v=${r.id}`) => ({ key: `mux/${refKey(r)}/0`, slotKey: refKey(r), source: { page } })
/** One dispatch, driven through the alarm's own entry point: the same ensureMuxed every caller reaches. */
const dispatch = (id, c, over) => { const e = envWith(c, over); return runMuxJob(e.env, job(ref(id))).then(done => ({ ...e, done })) }

// ── Part 1: the extra try.

test('A BOT-CHECK REFUSAL IS ASKED AGAIN AT ONCE, ON ANOTHER CONTAINER SLOT, and the second answer is the dispatch\'s', async () => {
  const c = container(refusal, video)
  const { env, done, mux } = await dispatch('retry-aaa01', c, JAR)
  assert.equal(done, true, 'the bytes are in R2 without waiting for the alarm\'s next turn')
  assert.equal(env.MEDIA_CACHE.store.get('mux/yt:retry-aaa01/0').length, 3)
  assert.equal(c.calls.length, 2)
  assert.notEqual(c.calls[0].slot, c.calls[1].slot, 'a different instance')
  const slot = s => /^(resolver-g\d+)-([0-3])$/.exec(s)
  assert.ok(slot(c.calls[1].slot), `still one of the pool's four names: ${c.calls[1].slot}`)
  assert.equal(slot(c.calls[0].slot)[1], slot(c.calls[1].slot)[1], 'of the same generation')
  assert.deepEqual(mux().map(r => r.blobs[1]), ['mux_ok'], 'one mux_* row per dispatch, for the try that decided it')
})

test('AT MOST ONE EXTRA TRY PER DISPATCH, so a video YouTube keeps refusing costs an account two asks and not a loop', async () => {
  const c = container(refusal)
  const { done, mux } = await dispatch('retry-aaa02', c, JAR)
  assert.equal(done, false, 'a failed attempt, which the alarm\'s schedule still follows')
  assert.equal(c.calls.length, 2)
  assert.deepEqual(mux().map(r => r.blobs[1]), ['mux_gate'], 'and it is counted as one failed dispatch, not two')
})

test('NO OTHER FAILURE GETS IT: a wall, a timeout or a full pool answers the same thing two seconds later', async () => {
  const gate = detail => body => says(502, 'mux failed', detail, body)
  const others = [
    gate('ERROR: [youtube] x: Private video. Sign in if you\'ve been granted access to this video'),
    gate('ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader'),
    gate('ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users.'),
    gate('ERROR: [youtube] x: Requested format is not available. Use --list-formats'),
    gate('ERROR: unable to download video data: HTTP Error 403: Forbidden'),
    gate('ERROR: [youtube] x: The current session has been rate-limited by YouTube for up to an hour.'),
    gate(''),
    body => says(502, 'empty or oversized result', '', body),
    body => says(502, 'incomplete result', '', body),
    body => says(504, 'mux timed out', '', body),
    body => says(500, 'internal error', '', body),
    () => new Response('Maximum number of running container instances exceeded', { status: 503 }),
    () => new Response('not json: Sign in to confirm you\'re not a bot', { status: 502 }),
  ]
  for (const [i, answer] of others.entries()) {
    const c = container(answer)
    const { done } = await dispatch(`other-aaa${String(i).padStart(2, '0')}`, c, JAR)
    assert.equal(done, false)
    assert.equal(c.calls.length, 1, `case ${i}: one ask, then the alarm's schedule`)
  }
})

test('ONLY YOUTUBE GETS IT, whatever another platform\'s error says', async () => {
  const c = container(refusal)
  const e = envWith(c, JAR)
  const st = { p: 'st', id: 'botcheck1' }
  assert.equal(await runMuxJob(e.env, job(st, 'https://streamable.com/botcheck1')), false)
  assert.equal(c.calls.length, 1)
  assert.equal(e.stage()[0].blobs.length, 6, 'and its stage row is the shape it always was')
})

test('A REFUSAL THAT TOOK TOO LONG IS LEFT TO THE ALARM: a try that starts near the 30 s ceiling is killed before it can store anything', async t => {
  assert.equal(asksAgain('first', 'bot', MUX_RETRY_WITHIN_MS), true)
  assert.equal(asksAgain('first', 'bot', MUX_RETRY_WITHIN_MS + 1), false)
  assert.equal(asksAgain('retry', 'bot', 1), false)
  assert.equal(asksAgain('first', 'gate', 1), false)
  assert.ok(MUX_RETRY_WITHIN_MS + 7_000 < 30_000, 'a tenth of successful muxes fit in what is left of the 30 s')
  t.mock.timers.enable({ apis: ['Date'] })
  for (const [id, took, calls] of [['slow-aaaa01', MUX_RETRY_WITHIN_MS - 1000, 2], ['slow-aaaa02', MUX_RETRY_WITHIN_MS + 1000, 1]]) {
    const c = container(body => { t.mock.timers.tick(took); return refusal(body) }, refusal)
    await dispatch(id, c, JAR)
    assert.equal(c.calls.length, calls, `a refusal after ${took} ms`)
  }
})

test('THE REASON IS READ THE WAY YOUTUBE AND THE CONTAINER SEND IT, and turned into one fixed word', () => {
  const table = {
    'ERROR: [youtube] x: Sign in to confirm you\'re not a bot. Use --cookies': 'bot',
    'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies': 'bot',
    'ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate': 'gate',
    'ERROR: [youtube] x: Please sign in': 'gate',
    'ERROR: [youtube] x: Video unavailable': 'gate',
    '': 'gate',
    // The three spellings of "extracted, and the bytes were refused", run against yt-dlp 2026.12.12 on
    // 2026-12-25 with a local server that answers 403, plus HttpFD's own.
    'ERROR: unable to download video data: HTTP Error 403: Forbidden': 'download',
    'ERROR: [download] Got error: HTTP Error 403: Forbidden. Giving up after 10 retries': 'download',
    'ERROR: The downloaded file is empty': 'download',
    'ERROR: fragment 3 not found, unable to continue': 'download',
    'ERROR: [youtube] x: Requested format is not available. Use --list-formats for a list of available formats': 'format',
  }
  for (const [detail, want] of Object.entries(table)) assert.equal(ytGateWhy(detail), want, detail)
})

test('A SECOND TRY THAT GETS NO ANSWER LEAVES THE REFUSAL STANDING, and a first one still throws', async () => {
  // The alarm reads a throw as "nothing was learned about this video" and leaves no give-up mark. A refusal is
  // something learned, so a container that vanishes under the second try must not turn it into a throw.
  const gone = () => { throw new Error('Network connection lost') }
  const c = container(refusal, gone)
  const { done, mux, stage } = await dispatch('noans-aaa01', c, JAR)
  assert.equal(done, false)
  assert.equal(c.calls.length, 2)
  assert.deepEqual(mux().map(r => r.blobs[1]), ['mux_gate'], 'counted as the refusal it was')
  assert.deepEqual(stage().map(r => [r.blobs[4], r.blobs[6], r.blobs[7], r.blobs[8]]).at(-1), ['error', 'unknown', 'retry', 'error'])
  await assert.rejects(dispatch('noans-aaa02', container(gone), JAR), /connection lost/)
})

// ── Who waits on the dispatch.

test('BOTH TRIES TOGETHER GET THE TIME ONE HAD: no /_media reader and no alarm waits past the container\'s own page wall', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }
  const spent = 3000
  const c = container(body => { t.mock.timers.tick(spent); return refusal(body) }, () => new Promise(() => {}))
  let done
  void dispatch('wall-aaaa01', c, JAR).then(r => { done = r })
  await flush()
  assert.equal(c.calls.length, 2, 'the second try is out, and will never answer')
  t.mock.timers.tick(MUX_PAGE_WALL_MS - spent - 1)
  await flush()
  assert.equal(done, undefined, 'it gets everything the first one left')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(done?.done, false, `and not a second more: ${MUX_PAGE_WALL_MS} ms for the two`)
})

test('A READER ALREADY WAITING GETS THE SECOND ANSWER, and starts no download of its own', async () => {
  // Same isolate: /_media joins the running dispatch through muxInflight.
  const r = ref('join-aaaa01')
  let release
  const held = new Promise(res => { release = res })
  const c = container(async body => { await held; return refusal(body) }, video)
  const { env } = envWith(c, JAR)
  const running = runMuxJob(env, job(r))
  await new Promise(res => setTimeout(res, 20))
  const reader = handle(new Request(`https://mbedfx.app/_media/${encodeURIComponent(refKey(r))}/0`), env, { waitUntil() {} }, deps(r))
  await new Promise(res => setTimeout(res, 20))
  release()
  const res = await reader
  assert.equal(res.status, 200, 'the reader was not handed the refusal')
  assert.equal(await res.text(), 'MP4')
  assert.equal(await running, true)
  assert.equal(c.calls.length, 2, 'two asks in all, both the dispatch\'s')
})

test('ONE CLAIM COVERS BOTH TRIES, so another isolate\'s poll finds the second try\'s bytes and never starts a third', async () => {
  const events = []
  const c = container(body => { events.push('refused'); return refusal(body) }, body => { events.push('muxed'); return video(body) })
  const runner = { getByName: () => ({
    async schedule() {}, async claim() { events.push('claim'); return true }, async release() { events.push('release') },
  }) }
  const r = ref('claim-aaa01')
  const { env } = envWith(c, { ...JAR, MUX_RUNNER: runner })
  const waits = []
  await handle(bot(`https://mbedfx.app/watch?v=${r.id}`), env, { waitUntil(p) { waits.push(p) } }, deps(r))
  await Promise.all(waits)
  assert.deepEqual(events.slice(0, 4), ['claim', 'refused', 'muxed', 'release'])
})

test('THE ACTIVITY DOCUMENT STILL ANSWERS INSIDE ITS OWN BUDGET while the second try runs', async () => {
  const r = ref('budget-aa01')
  // Answered at the end, or the wall it is raced against would hold this file open for six minutes.
  let answer
  const c = container(refusal, () => new Promise(res => { answer = res }))
  const { env } = envWith(c, JAR)
  const t0 = Date.now()
  const res = await handle(bot(`https://mbedfx.app/users/anyone/statuses/${encodeStatusId(refKey(r))}`), env, { waitUntil() {} }, deps(r))
  const took = Date.now() - t0
  assert.equal((await res.json()).media_attachments[0].type, 'image', 'the still, as for any mux that is not ready')
  assert.ok(c.calls.filter(x => !x.body.meta).length === 2, 'the second try was running')
  assert.ok(took < YT_MUX_BOT_MS + 1000, `${took} ms against a ${YT_MUX_BOT_MS} ms budget`)
  answer(new Response('', { status: 502 }))
})

const bot = url => new Request(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } })
function deps(r, createdAt = new Date('2026-12-01T00:00:00Z')) {
  const m = new Map()
  const page = `https://www.youtube.com/watch?v=${r.id}`
  return {
    cache: { async match(k) { const v = m.get(k); return v ? v.clone() : undefined }, async put(k, v) { m.set(k, v.clone()) } },
    fetchPost: async () => ({
      ref: r, canonical: page, author: { name: 'a', handle: 'a', url: 'https://www.youtube.com/@a' }, text: 'a clip', createdAt,
      counts: {}, sensitive: false,
      media: [{ kind: 'video', url: page, w: 0, h: 0, poster: 'https://i.ytimg.com/vi/x/hqdefault.jpg', posterW: 480, posterH: 360, duration: 60, remux: { page } }],
    }),
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null,
  }
}

// ── Part 2: which client list.

test('EACH LIST LEADS ON A FAIR COIN, and the extra try always runs the other one with the same account', async () => {
  assert.deepEqual([0, 0.25, 0.4999, 0.5, 0.75, 0.9999].map(x => leadList(() => x)), ['embed', 'embed', 'embed', 'tv_web', 'tv_web', 'tv_web'])
  assert.deepEqual(YT_CLIENT_LISTS.map(otherList), ['tv_web', 'embed'])
  const two = { YT_ACCOUNTS: JSON.stringify([{ label: 'a', cookies: `${COOKIE}# one\n` }, { label: 'b', cookies: `${COOKIE}# two\n` }]) }
  const led = new Set()
  for (let i = 0; i < 40; i++) {
    const c = container(refusal)
    await dispatch(`coin-aaaa${String(i).padStart(2, '0')}`, c, two)
    const [first, second] = c.calls.map(x => x.body)
    assert.ok(YT_CLIENT_LISTS.includes(first.clients), `a name, never a list: ${first.clients}`)
    assert.equal(second.clients, otherList(first.clients))
    assert.equal(second.cookies, first.cookies, 'one dispatch spends one account')
    led.add(first.clients)
  }
  assert.equal(led.size, 2, 'both led at least once in forty (a fair coin misses this once in 2^39)')
})

test('WITHOUT A JAR THE REQUEST IS WHAT IT ALWAYS WAS, on both tries: no list is named', async () => {
  // An entry with only a session pair is a pool, and still not a jar.
  for (const [id, over] of [['nojar-aaa01', {}], ['nojar-aaa02', { YT_ACCOUNTS: JSON.stringify([{ label: 'x', auth_token: 'a', ct0: 'b' }]) }]]) {
    const c = container(refusal)
    const { stage } = await dispatch(id, c, over)
    assert.deepEqual(c.calls.map(x => x.body), Array(2).fill({ page: `https://www.youtube.com/watch?v=${id}` }))
    assert.deepEqual(stage().map(r => r.blobs.slice(6)), [['none', 'first', 'bot'], ['none', 'retry', 'bot']], 'and no list is credited')
  }
})

test('EVERY TRY LEAVES ITS LIST, ITS TURN AND ITS OUTCOME IN stage_times, in fixed words and nothing else', async () => {
  const c = container(refusal, video)
  const { stage, rows } = await dispatch('rows-aaaa01', c, JAR)
  const [a, b] = c.calls.map(x => x.body.clients)
  assert.deepEqual(stage().map(r => r.blobs), [
    ['yt', 'stage_times', 'none', 'page', 'fail', 'page', a, 'first', 'bot'],
    ['yt', 'stage_times', 'none', 'page', 'ok', 'page', b, 'retry', 'none'],
  ])
  const all = JSON.stringify(rows)
  for (const leak of ['rows-aaaa01', 'Sign in', 'COOKIE-FIXTURE', 'youtube.com']) assert.ok(!all.includes(leak), leak)
})

test('A LIST THAT EXTRACTS AND CANNOT DELIVER IS THAT LIST\'S FAILURE, by name, however it fails', async () => {
  const cases = [
    [body => says(502, 'mux failed', 'ERROR: unable to download video data: HTTP Error 403: Forbidden', body), 'download'],
    [body => says(502, 'empty or oversized result', '', body), 'empty'],
    [body => says(502, 'incomplete result', '', body), 'incomplete'],
    [body => says(504, 'mux timed out', '', body), 'timeout'],
  ]
  for (const [i, [answer, why]] of cases.entries()) {
    const c = container(answer)
    const { stage } = await dispatch(`cant-aaaa${String(i).padStart(2, '0')}`, c, JAR)
    assert.deepEqual(stage()[0].blobs.slice(4), ['fail', 'page', c.calls[0].body.clients, 'first', why])
  }
})

test('WHAT IS COUNTED IS WHAT THE CONTAINER SAYS IT RAN: an image that ignores the field credits neither list', async () => {
  // Until RESOLVER_GENERATION moves, a warm instance on the old image runs `embed` whatever it is asked. The
  // extra try works against it all the same, because `detail` is older than this change.
  const old = body => says(502, 'mux failed', 'ERROR: [youtube] x: Sign in to confirm you’re not a bot.', { ...body, clients: undefined })
  const oldVideo = () => new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3', 'x-mux-variant': 'page' } })
  const c = container(old, oldVideo)
  const { stage, done } = await dispatch('stale-aaa01', c, JAR)
  assert.equal(done, true)
  assert.deepEqual(stage().map(r => r.blobs.slice(6)), [['unknown', 'first', 'bot'], ['unknown', 'retry', 'none']])
  // And the header is allowlisted: whatever else a container answers, the dataset gains no new word.
  assert.deepEqual([ranList(true, 'embed'), ranList(true, 'tv_web'), ranList(true, 'https://x/y'), ranList(true, null), ranList(false, 'embed')],
    ['embed', 'tv_web', 'unknown', 'unknown', 'none'])
})

test('THE ACCOUNT-POOL PROBE AND THE METADATA CALL NEVER NAME A LIST: a verdict must not hang on a coin', async () => {
  const meta = () => Response.json({ title: 't', timestamp: 1605871096, age_limit: 18, format_selected: true })
  const yt = POOL_PROBES.find(p => p.platform === 'yt')
  for (let i = 0; i < 20; i++) {
    const c = container(meta)
    const [r] = await probePools(envWith(c, JAR).env, [yt])
    assert.equal(r.verdict, 'ok')
    assert.ok(c.calls.length >= 1)
    for (const { body } of c.calls) {
      assert.equal(typeof body.cookies, 'string', 'the jar went out, so this is the call that could have joined')
      assert.equal('clients' in body, false)
    }
  }
  const r = ref('metaa-aaa01')
  const c = container(body => (body.meta ? meta() : video(body)))
  const waits = []
  // An undated post is what makes a render ask for the metadata (youtubeMeta).
  await handle(bot(`https://mbedfx.app/users/anyone/statuses/${encodeStatusId(refKey(r))}`), envWith(c, JAR).env, { waitUntil(p) { waits.push(p) } }, deps(r, new Date(0)))
  await Promise.all(waits)
  const metas = c.calls.filter(x => x.body.meta)
  assert.ok(metas.length >= 1 && c.calls.some(x => x.body.clients), 'a render made both calls')
  for (const { body } of metas) assert.equal('clients' in body, false)
})

test('/_clients SPENDS NO ACCOUNT, even where one is configured', async () => {
  const c = container(() => Response.json({ serving: ['web_embedded'] }))
  await handle(new Request('https://mbedfx.app/_clients'), envWith(c, JAR).env, { waitUntil() {} }, {})
  assert.deepEqual(c.calls.map(x => x.body), [{ probe: true }])
})

test('THE WORKER, THE CONTAINER AND THE DOCUMENTED QUERY NAME THE SAME TWO LISTS', () => {
  // Three files and no import between them. A list renamed in one of them counts as `unknown`, or as nothing.
  const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
  const dict = /^YT_MUX_CLIENTS = \{(.+)\}$/m.exec(read('container/server.py'))
  assert.ok(dict, 'container/server.py still declares YT_MUX_CLIENTS on one line')
  assert.deepEqual([...dict[1].matchAll(/"(\w+)":/g)].map(m => m[1]), [...YT_CLIENT_LISTS])
  const query = /blob7 IN \(([^)]+)\)/.exec(read('docs/METRICS.md'))
  assert.ok(query, 'docs/METRICS.md still has the comparison')
  assert.deepEqual([...query[1].matchAll(/'(\w+)'/g)].map(m => m[1]), [...YT_CLIENT_LISTS])
})

test('A REFUSAL THE SECOND TRY REPAIRED IS STILL IN THE LOG, or wrangler tail would stop seeing refusals', async () => {
  logged.length = 0
  await dispatch('logged-aa01', container(refusal, video), JAR)
  const line = logged.find(l => l.includes('asking once more'))
  assert.match(line ?? '', /Sign in to confirm/)
  assert.ok(!logged.some(l => l.includes('COOKIE-FIXTURE')), 'and never the jar')
})
