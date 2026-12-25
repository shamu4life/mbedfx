import { test } from 'node:test'
import assert from 'node:assert/strict'
import { YT_MUX_BOT_MS, handle, runMuxJob } from '../src/worker.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { MUX_PAGE_WALL_MS, MUX_RETRY_WITHIN_MS, asksAgain, ytGateWhy } from '../src/muxpolicy.ts'

/**
 * YOUTUBE'S BOT CHECK GETS ONE MORE TRY AT ONCE (2026-12-25).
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

/** What the container answers, as server.py shapes it. */
const says = (status, error, detail) => Response.json(
  { error, ...(detail ? { detail } : {}), run_ms: 1, uptime_s: 1, variant: 'page' }, { status })
const refusal = () => says(502, 'mux failed', 'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser')
const video = () => new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3', 'x-mux-variant': 'page' } })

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

// ── The extra try.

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
  const gate = detail => () => says(502, 'mux failed', detail)
  const others = [
    gate('ERROR: [youtube] x: Private video. Sign in if you\'ve been granted access to this video'),
    gate('ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader'),
    gate('ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users.'),
    gate('ERROR: [youtube] x: Requested format is not available. Use --list-formats'),
    gate('ERROR: unable to download video data: HTTP Error 403: Forbidden'),
    gate('ERROR: [youtube] x: The current session has been rate-limited by YouTube for up to an hour.'),
    gate(''),
    () => says(502, 'empty or oversized result'),
    () => says(502, 'incomplete result'),
    () => says(504, 'mux timed out'),
    () => says(500, 'internal error'),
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
  // INSTAGRAM ABOVE ALL, the one other platform whose page mux carries a jar (jarPlatform): a check for a jar in
  // place of the check for YouTube would pass on Streamable. Rewritten after review, which found just that.
  const pools = { ...JAR, IG_ACCOUNTS: JSON.stringify([{ label: 'ig1', cookies: COOKIE }]) }
  for (const [r, page, jarred] of [
    [{ p: 'ig', kind: 'p', code: 'Fixture03X1' }, 'https://www.instagram.com/p/Fixture03X1/', true],
    [{ p: 'st', id: 'botcheck1' }, 'https://streamable.com/botcheck1', false],
  ]) {
    const c = container(refusal)
    const e = envWith(c, pools)
    assert.equal(await runMuxJob(e.env, job(r, page)), false)
    assert.equal('cookies' in c.calls[0].body, jarred, r.p)
    assert.equal(c.calls.length, 1, r.p)
    assert.equal(e.stage()[0].blobs.length, 6, `${r.p}: and its stage row is the shape it always was`)
  }
})

test('A REFUSAL THAT TOOK TOO LONG IS LEFT TO THE ALARM: a try that starts near the 30 s ceiling is killed before it can store anything', async t => {
  assert.equal(asksAgain('first', 'bot', MUX_RETRY_WITHIN_MS), true)
  assert.equal(asksAgain('first', 'bot', MUX_RETRY_WITHIN_MS + 1), false)
  assert.equal(asksAgain('retry', 'bot', 1), false)
  assert.equal(asksAgain('first', 'gate', 1), false)
  assert.ok(MUX_RETRY_WITHIN_MS + 7_000 < 30_000, 'a tenth of successful muxes fit in what is left of the 30 s')
  t.mock.timers.enable({ apis: ['Date'] })
  for (const [id, took, calls] of [['slow-aaaa01', MUX_RETRY_WITHIN_MS - 1000, 2], ['slow-aaaa02', MUX_RETRY_WITHIN_MS + 1000, 1]]) {
    const c = container(() => { t.mock.timers.tick(took); return refusal() }, refusal)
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
  assert.deepEqual(stage().map(r => [r.blobs[4], r.blobs[6], r.blobs[7]]).at(-1), ['error', 'retry', 'error'])
  await assert.rejects(dispatch('noans-aaa02', container(gone), JAR), /connection lost/)
})

// ── Who waits on the dispatch.

test('BOTH TRIES TOGETHER GET THE TIME ONE HAD: no /_media reader and no alarm waits past the container\'s own page wall', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }
  const spent = 3000
  const c = container(() => { t.mock.timers.tick(spent); return refusal() }, () => new Promise(() => {}))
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
  const c = container(async () => { await held; return refusal() }, video)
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
  const c = container(() => { events.push('refused'); return refusal() }, () => { events.push('muxed'); return video() })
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
  assert.ok(c.calls.length === 2, 'the second try was running')
  assert.ok(took < YT_MUX_BOT_MS + 1000, `${took} ms against a ${YT_MUX_BOT_MS} ms budget`)
  answer(new Response('', { status: 502 }))
})

const bot = url => new Request(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } })
function deps(r) {
  const m = new Map()
  const page = `https://www.youtube.com/watch?v=${r.id}`
  return {
    cache: { async match(k) { const v = m.get(k); return v ? v.clone() : undefined }, async put(k, v) { m.set(k, v.clone()) } },
    fetchPost: async () => ({
      ref: r, canonical: page, author: { name: 'a', handle: 'a', url: 'https://www.youtube.com/@a' }, text: 'a clip', createdAt: new Date('2026-12-01T00:00:00Z'),
      counts: {}, sensitive: false,
      media: [{ kind: 'video', url: page, w: 0, h: 0, poster: 'https://i.ytimg.com/vi/x/hqdefault.jpg', posterW: 480, posterH: 360, duration: 60, remux: { page } }],
    }),
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null,
  }
}

// ── What the second try sends, and what is counted.

test('THE SECOND TRY IS THE SAME REQUEST: one dispatch spends one account, and a mux without a jar stays without one', async () => {
  const jars = ['one', 'two'].map(n => ({ label: n, cookies: `${COOKIE}# ${n}\n` }))
  // A pool can also hold an entry with no jar. A fresh pick for the second try could draw it, or the other account.
  const pool = { YT_ACCOUNTS: JSON.stringify([...jars, { label: 'x', auth_token: 'a', ct0: 'b' }]) }
  const drawn = new Set()
  for (let i = 0; i < 40; i++) {
    const c = container(refusal)
    await dispatch(`samereq-a${String(i).padStart(2, '0')}`, c, pool)
    assert.equal(c.calls.length, 2)
    assert.deepEqual(c.calls[1].body, c.calls[0].body)
    drawn.add(c.calls[0].body.cookies)
  }
  assert.ok(drawn.size > 1, 'the pool was really drawn from')
  const c = container(refusal)
  await dispatch('samereq-b01', c, {})
  assert.deepEqual(c.calls.map(x => x.body), Array(2).fill({ page: 'https://www.youtube.com/watch?v=samereq-b01' }), 'the body every image has always taken')
})

test('EVERY TRY LEAVES ITS TURN AND ITS REASON IN stage_times, in fixed words and nothing else', async () => {
  const { stage, rows } = await dispatch('rows-aaaa01', container(refusal, video), JAR)
  assert.deepEqual(stage().map(r => r.blobs), [
    ['yt', 'stage_times', 'none', 'page', 'fail', 'page', 'first', 'bot'],
    ['yt', 'stage_times', 'none', 'page', 'ok', 'page', 'retry', 'none'],
  ])
  const all = JSON.stringify(rows)
  for (const leak of ['rows-aaaa01', 'Sign in', 'COOKIE-FIXTURE', 'youtube.com']) assert.ok(!all.includes(leak), leak)
  const cases = [
    [() => says(502, 'mux failed', 'ERROR: unable to download video data: HTTP Error 403: Forbidden'), 'download'],
    [() => says(502, 'empty or oversized result'), 'empty'],
    [() => says(502, 'incomplete result'), 'incomplete'],
    [() => says(504, 'mux timed out'), 'timeout'],
    [() => new Response('', { status: 503 }), 'pool'],
  ]
  for (const [i, [answer, why]] of cases.entries()) {
    const one = await dispatch(`rows-aaab${String(i).padStart(2, '0')}`, container(answer), JAR)
    assert.deepEqual(one.stage().map(r => r.blobs.slice(6)), [['first', why]])
  }
})

test('A REFUSAL THE SECOND TRY REPAIRED IS STILL IN THE LOG, or wrangler tail would stop seeing refusals', async () => {
  logged.length = 0
  await dispatch('logged-aa01', container(refusal, video), JAR)
  const line = logged.find(l => l.includes('asking once more'))
  assert.match(line ?? '', /Sign in to confirm/)
  assert.ok(!logged.some(l => l.includes('COOKIE-FIXTURE')), 'and never the jar')
})
