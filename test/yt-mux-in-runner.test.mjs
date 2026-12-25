import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { MUX_WAIT_FLOOR_MS, handle, muxFailMarkKey, runMuxJob } from '../src/worker.ts'
import { inProcessMuxRunner } from '../adapters/node/bindings.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  MUX_CLAIM_TTL_MS, MUX_FIRST_ATTEMPT_MS, MUX_PAGE_WALL_MS, MUX_REFUSED_PAUSE_MS, MUX_RETRY_MS, muxPaused, standingOf,
} from '../src/muxpolicy.ts'

/**
 * A YOUTUBE VIDEO IS MUXED BY ITS MuxRunner OBJECT, NOT BY THE REQUEST THAT WANTS IT (2026-12-25, MuxRunner.start in
 * src/muxrunner.ts and muxByRunner in src/worker.ts, where the measurements and the why are).
 *
 * Was yt-refused-pause.test.mjs until the same day. The pause after a bot-check refusal lives in the same object and
 * is still here, with its lengths and its cost; what it is asked through changed from claim() to start(). The tests
 * at the end are for a mux that does run in a request: no runner bound, or a runner with no start(), which is the
 * path every other platform takes.
 *
 * THE REAL MuxRunner RUNS HERE, with its one import that Node lacks stood in for, and TWO ISOLATES of the
 * Worker share it: the second copy of worker.ts is a separate module with its own in-flight map, which is
 * what a second isolate is. NO NETWORK: oEmbed is answered, the container is a stub, every id is made up.
 */
registerHooks({
  resolve: (spec, ctx, next) => (spec === 'cloudflare:workers'
    ? { url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}', shortCircuit: true }
    : next(spec, ctx)),
})
const { MuxRunner } = await import('../src/muxrunner.ts')
const elsewhere = await import('../src/worker.ts?isolate=2')
// The FIRST isolate is the one MuxRunner itself runs in, since it imports the same module.
assert.notEqual(elsewhere.handle, handle, 'a second isolate, not the same module twice')

/** Set by a test to hold oEmbed's answer back. */
let oembedHeld = null
let oembedAsked = 0
globalThis.fetch = async url => {
  const u = String(url)
  if (u.includes('youtube.com/oembed')) { oembedAsked++; await oembedHeld }
  if (u.includes('youtube.com/oembed')) return Response.json({ title: 't', author_name: 'a', author_url: 'https://www.youtube.com/@a' })
  if (u.includes('/youtubei/')) return new Response('offline', { status: 503 })
  throw new Error(`unexpected network call in an offline test: ${u}`)
}
console.error = () => {}

const JAR = { YT_ACCOUNTS: JSON.stringify([{ label: 'yt1', cookies: '# Netscape HTTP Cookie File\n.example\tTRUE\t/\tTRUE\t0\tsid\tCOOKIE-FIXTURE\n' }]) }
const fails = detail => () => Response.json({ error: 'mux failed', detail }, { status: 502 })
const refusal = fails('ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies')
const video = () => new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)) }

/**
 * A REQUEST CAN BE CUT, as Cloudflare cuts one 30 s after its response: nothing it was waiting for comes back,
 * its timers never fire, no `finally` runs. That is what `request` carries, and only a deployment made with
 * `cuts` does it. Checked against workerd itself on 2026-12-25 by closing a response under a running mux.
 */
const request = new AsyncLocalStorage()
const unlessCut = async work => {
  const mine = request.getStore()
  const never = new Promise(() => {})
  try { const v = await work; return mine?.cut ? await never : v } catch (err) { if (mine?.cut) await never; throw err }
}
const cuttable = o => Object.fromEntries(Object.entries(o).map(([k, f]) => [k, typeof f === 'function' ? (...a) => unlessCut(f(...a)) : f]))
/** After the timers are mocked: a cut request's timers go quiet. Undone by the mock's own reset. */
function cuttableTimers() {
  for (const name of ['setTimeout', 'setInterval']) {
    const set = globalThis[name]
    globalThis[name] = (f, ms, ...a) => { const mine = request.getStore(); return set(() => { if (!mine?.cut) f(...a) }, ms) }
  }
}

const INLINE = { ...JAR, MUX_RUNNER: 'inline' }

/**
 * The Durable Object namespace: one MuxRunner per key. AN ALARM SET TO NOW GOES OFF BY ITSELF, as it does on
 * Cloudflare, and in no request's name, so no cut reaches it. A later one is the test's to fire. One at a time: an
 * alarm that comes due while the last one is running waits for it.
 */
function objects(env) {
  const all = new Map()
  const at = key => {
    if (!all.has(key)) {
      const kv = new Map()
      const o = { due: null, running: null, kv }
      const soon = () => { if (o.due !== null && o.due <= Date.now()) request.exit(() => setImmediate(() => { if (o.due !== null && !o.running) void o.fire() })) }
      const storage = {
        async get(k) { return kv.get(k) }, async put(k, v) { kv.set(k, v) }, async delete(k) { kv.delete(k) }, async deleteAll() { kv.clear() },
        async getAlarm() { return o.due }, async setAlarm(ms) { o.due = ms; soon() },
      }
      o.runner = new MuxRunner({ storage }, env)
      o.fire = () => (o.running ??= (async () => {
        const scheduledTime = o.due ?? Date.now()
        o.due = null
        await o.runner.alarm({ scheduledTime, isRetry: false, retryCount: 0 })
      })().finally(() => { o.running = null; soon() }))
      all.set(key, o)
    }
    return all.get(key)
  }
  const stub = r => cuttable({
    schedule: j => r.schedule(j), claim: () => r.claim(), release: () => r.release(), standing: () => r.standing(),
    start: (j, rest) => r.start(j, rest), over: () => r.over(),
  })
  return { at, all, getByName: key => stub(at(key).runner) }
}
/** A runner that cannot be asked to start anything, so that YouTube is muxed in the request like everybody else. */
const older = runner => ({ ...runner, getByName: key => { const { start, over, ...rest } = runner.getByName(key); return rest } })

/** One deployment: a container that answers from `say.answer`, one bucket, one namespace, two isolates. */
function deployment(answer, over = JAR, cuts = false) {
  const say = { answer, calls: [] }
  const store = new Map()
  const env = {
    AE: { rows: [], writeDataPoint(d) { this.rows.push(d) } }, ASSETS: { async fetch() { return new Response('a') } }, TRANSLATE_GOOGLE: 'off',
    MEDIA_CACHE: cuttable({
      store,
      async head(k) { const v = store.get(k); return v ? { size: v.bytes.length, uploaded: v.at } : null },
      async get(k) { const v = store.get(k); return v ? { body: new Response(v.bytes).body, size: v.bytes.length, uploaded: v.at } : null },
      async put(k, body) { store.set(k, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), at: new Date() }) },
      async delete(k) { store.delete(k) },
    }),
    MEDIA_RESOLVER: { getByName: () => cuttable({ fetch: async (_u, init) => { const b = JSON.parse(init.body); if (b.meta) return new Response('', { status: 502 }); say.calls.push(b); return say.answer(b) } }) },
    ...over,
  }
  // `null` is a deployment that binds no runner, and `inline` one whose runner has no start().
  if (env.MUX_RUNNER === null) delete env.MUX_RUNNER
  else if (env.MUX_RUNNER === 'inline') env.MUX_RUNNER = older(objects(env))
  else env.MUX_RUNNER ??= objects(env)
  const caches = [new Map(), new Map()]
  const isolates = [handle, elsewhere.handle].map((serve, i) => async (req, id, make = post) => {
    const waits = []
    const m = caches[i]
    const t0 = performance.now()
    const mine = { cut: false }
    const res = await request.run(mine, () => serve(req, env, { waitUntil(p) { waits.push(Promise.resolve(p).catch(() => null)) } }, {
      // Kept as text and rebuilt per read: a thousand clones of one Response is more than undici puts up with.
      cache: {
        async match(k) { const v = m.get(k); return v ? new Response(v.body, v.init) : undefined },
        async put(k, v) { const init = { status: v.status, headers: [...v.headers] }; m.set(k, { body: await v.text(), init }) },
      },
      fetchPost: async () => make(id), resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null,
    }))
    if (cuts) setTimeout(() => { mine.cut = true }, 30_000)
    return { res, ms: performance.now() - t0, settled: () => Promise.all(waits), pages: () => [...m.keys()].filter(k => /resp|card|_api/.test(k)) }
  })
  const key = id => `mux/yt:${id}/0`
  return { say, env, isolates, key, object: id => env.MUX_RUNNER.at(key(id)) }
}
const page = id => `https://www.youtube.com/watch?v=${id}`
const post = id => ({
  ref: { p: 'yt', id }, canonical: page(id), author: { name: 'a', handle: 'a', url: 'https://www.youtube.com/@a' }, text: 'a clip', createdAt: new Date('2026-12-01T00:00:00Z'),
  counts: {}, sensitive: false,
  media: [{ kind: 'video', url: page(id), w: 0, h: 0, poster: 'https://i.ytimg.com/vi/x/hqdefault.jpg', posterW: 480, posterH: 360, duration: 60, remux: { page: page(id) } }],
})
const BOT = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } }
const card = id => new Request(`https://mbedfx.app/_card?p=${encodeURIComponent(`/watch?v=${id}`)}`)
const head = id => new Request(`https://mbedfx.app/watch?v=${id}`, BOT)
const file = id => new Request(`https://mbedfx.app/_media/${encodeURIComponent(refKey({ p: 'yt', id }))}/0`)
const activity = id => new Request(`https://mbedfx.app/users/anyone/statuses/${encodeStatusId(refKey({ p: 'yt', id }))}`, BOT)
/** Paste it once and let everything the paste started finish. */
const paste = async (d, id, isolate = 0) => { const r = await d.isolates[isolate](card(id), id); await r.settled(); return r }

// ── The rules, against both runners.

const job = id => ({ key: `mux/yt:${id}/0`, slotKey: `yt:${id}`, source: { page: page(id) } })
/** Both runners on a mocked clock, and a container that answers when the test says so. */
for (const [name, make] of [['the Durable Object', objects], ['the Node adapter', env => inProcessMuxRunner(env, () => {})]]) {
  const node = name === 'the Node adapter'
  const n = node ? 2 : 1
  const setup = t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
    const answers = []
    const d = deployment(() => new Promise(r => { answers.push(r) }))
    const runner = d.env.MUX_RUNNER = make(d.env)
    /** Let the clock run, a quarter of a second at a time, and fire the object's alarm when it is due. */
    const pass = async ms => {
      for (let left = ms; left >= 0; left -= 250) {
        await flush()
        if (!node) for (const o of runner.all.values()) if (o.due !== null && o.due <= Date.now()) { void o.fire(); await flush() }
        t.mock.timers.tick(Math.min(250, left))
      }
      await flush()
    }
    t.after(() => { if (node) runner.close() })
    return { d, stub: id => runner.getByName(`mux/yt:${id}/0`), pass, calls: d.say.calls, answer: async (i, res) => { answers[i](res); await flush() }, stored: id => d.env.MEDIA_CACHE.store.has(`mux/yt:${id}/0`) }
  }

  test(`ONE RUN FOR EVERYBODY WHO ASKS, on ${name}: the first ask starts it, the rest are told busy, and all of them hear it end`, async t => {
    const { stub, calls, answer, stored, pass } = setup(t)
    const id = `onerun-aa0${n}`
    const s = stub(id)
    await s.over()
    assert.deepEqual(await Promise.all([s.start(job(id)), s.start(job(id)), s.start(job(id))]), ['started', 'busy', 'busy'])
    let ended = 0
    const waiting = [s.over(), s.over()].map(p => p.then(() => { ended++ }))
    await pass(0)
    assert.equal(calls.length, 1, 'at once, and not at the schedule\'s 35 s')
    // Longer than a claim lived, and than a request may.
    await pass(60_000)
    assert.deepEqual([await s.start(job(id)), await s.standing(), ended, calls.length], ['busy', 'busy', 0, 1])
    await answer(0, video())
    await Promise.all(waiting)
    assert.equal(stored(id), true, 'and the bytes are there when it does')
    await s.over()
    assert.equal(await s.standing(), 'free')
  })

  test(`A REFUSED RUN PAUSES THE VIDEO FOR EVERYBODY, on ${name}, and the pause ends by itself`, async t => {
    const { stub, calls, answer, pass } = setup(t)
    const id = `refuse-aa0${n}`
    const s = stub(id)
    await s.start(job(id))
    await pass(0)
    await answer(0, refusal()); await answer(1, refusal())
    assert.equal(calls.length, 2, 'the second try is inside the run')
    await s.over()
    assert.equal(await s.start(job(id)), 'paused')
    await s.over()
    // The schedule is not a reader: it goes on at 35 s, and its refusal starts the pause again.
    await pass(MUX_FIRST_ATTEMPT_MS)
    assert.equal(calls.length, 3)
    assert.equal(await s.start(job(id)), 'busy', 'and a reader who comes meanwhile waits for its bytes')
    await answer(2, refusal()); await answer(3, refusal())
    await pass(MUX_REFUSED_PAUSE_MS - 1)
    assert.equal(await s.start(job(id)), 'paused')
    await pass(1)
    assert.equal(await s.start(job(id)), 'started', 'well before the schedule\'s next turn')
    // A different video is a different object.
    assert.equal(await stub(`refuse-ab0${n}`).start(job(`refuse-ab0${n}`)), 'started')
  })

  test(`A RUN THAT FAILED ANY OTHER WAY PAUSES NOBODY, on ${name}, but a reader that says how long to rest is held to it`, async t => {
    const { stub, calls, answer, pass } = setup(t)
    const id = `resting-a0${n}`
    const s = stub(id)
    await s.start(job(id))
    await pass(0)
    await answer(0, fails('ERROR: [youtube] x: Private video')())
    assert.equal(await s.start(job(id), 9000), 'paused')
    await pass(8999)
    assert.equal(await s.start(job(id), 9000), 'paused')
    assert.equal(await s.start(job(id)), 'started', 'a card asks again at once, as before')
    await pass(0)
    await answer(1, fails('ERROR: [youtube] x: Private video')())
    await pass(9000)
    assert.equal(await s.start(job(id), 9000), 'started')
    await pass(0)
    assert.equal(calls.length, 3)
  })

  test(`A READER'S RUN LEAVES THE SCHEDULE WHERE IT WAS, on ${name}: 35 s after the first ask, then 2 min, then 20`, async t => {
    const { d, stub, calls, answer, pass } = setup(t)
    const id = `schedul-a0${n}`
    const s = stub(id)
    const no = fails('ERROR: [youtube] x: Video unavailable')
    await s.start(job(id)); await pass(0); await answer(0, no())
    await pass(10_000)
    // A second reader, ten seconds in. Neither run is one of the schedule's, and neither moves it.
    await s.start(job(id)); await pass(0); await answer(1, no())
    await pass(MUX_FIRST_ATTEMPT_MS - 10_000 - 250)
    assert.equal(calls.length, 2)
    await pass(250)
    assert.equal(calls.length, 3, 'due at 35 s from the FIRST ask')
    await answer(2, no())
    // And one between two of the schedule's own steps.
    await pass(60_000)
    await s.start(job(id)); await pass(0); await answer(3, no())
    await pass(MUX_RETRY_MS[0] - 60_000 - 250)
    assert.equal(calls.length, 4)
    await pass(250)
    assert.equal(calls.length, 5)
    await answer(4, no())
    await pass(MUX_RETRY_MS[1] - 250)
    assert.equal(calls.length, 5)
    await pass(250)
    assert.equal(calls.length, 6)
    assert.equal(d.env.MEDIA_CACHE.store.size, 0)
    await answer(5, no())
    assert.equal([...d.env.MEDIA_CACHE.store.keys()].filter(k => k.startsWith('muxfail/')).length, 1, 'and then it gives up')
    await pass(MUX_RETRY_MS[1] * 2)
    assert.equal(calls.length, 6)
  })

  test(`A READER'S RUN THAT GOES PAST THE DUE TIME WAS THE DUE ATTEMPT, on ${name}: no second one follows on its heels`, async t => {
    const { stub, calls, answer, pass } = setup(t)
    const id = `crossed-a0${n}`
    await stub(id).start(job(id))
    await pass(MUX_FIRST_ATTEMPT_MS + 5000)
    await answer(0, fails('ERROR: [youtube] x: Video unavailable')())
    await pass(MUX_RETRY_MS[0] - 250)
    assert.equal(calls.length, 1)
    await pass(250)
    assert.equal(calls.length, 2, 'the schedule\'s next step, from when it ended')
  })

  test(`A SUCCESS LEAVES NOTHING BEHIND, on ${name}: no pause, no schedule, no more calls`, async t => {
    const { stub, calls, answer, pass } = setup(t)
    const id = `success-a0${n}`
    const s = stub(id)
    await s.start(job(id)); await pass(0)
    await answer(0, refusal()); await answer(1, refusal())
    await pass(MUX_FIRST_ATTEMPT_MS)
    await answer(2, video())
    assert.equal(await s.standing(), 'free')
    await pass(MUX_RETRY_MS[1])
    assert.equal(calls.length, 3)
    assert.equal(await s.start(job(id)), 'started', 'the pause went with it')
  })

  test(`YOUTUBE IS ASKED ABOUT THE ID BEFORE A SCHEDULED RUN AND NOT BEFORE A READER'S, on ${name}`, async t => {
    const { stub, calls, answer, pass } = setup(t)
    const id = `askedyt-a0${n}`
    const s = stub(id)
    oembedAsked = 0
    await s.start(job(id)); await pass(0)
    assert.deepEqual([calls.length, oembedAsked], [1, 0], 'whoever starts one has waited for that answer already')
    await answer(0, fails('ERROR: [youtube] x: Video unavailable')())
    await pass(MUX_FIRST_ATTEMPT_MS)
    assert.deepEqual([calls.length, oembedAsked], [2, 1])
    await answer(1, fails('ERROR: [youtube] x: Video unavailable')())
    // A job armed by schedule() has no due time: another platform's, or one from before there was one.
    const old = stub(`askedyt-b0${n}`)
    await old.schedule(job(`askedyt-b0${n}`))
    await pass(MUX_FIRST_ATTEMPT_MS)
    assert.deepEqual([calls.length, oembedAsked], [3, 2])
    await answer(2, fails('ERROR: [youtube] x: Video unavailable')())
    await pass(MUX_RETRY_MS[0])
    assert.ok(calls.length >= 4, 'and its schedule goes on as it did')
  })
}

test('A JOB THE CODE BEFORE THIS ONE LEFT BEHIND KEEPS ITS SCHEDULE when a reader asks for it, with no due time and with an old one', async t => {
  // Only the object: the Node runner's jobs are in memory and never outlive the code that made them.
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const marks = d => [...d.env.MEDIA_CACHE.store.keys()].filter(k => k.startsWith('muxfail/')).length
  for (const [i, [attempt, wait, due]] of [
    [1, 100_000, undefined], [2, 900_000, undefined],
    // Rolled back and forward again: the old code moved the alarm on and left `due` where it was.
    [1, 100_000, -60_000], [2, 900_000, -60_000],
  ].entries()) {
    const id = `leftjob-a0${i}`
    const d = deployment(fails('ERROR: [youtube] x: Video unavailable'))
    const o = d.object(id)
    const at = Date.now() + wait
    o.kv.set('job', job(id)); o.kv.set('attempt', attempt)
    if (due !== undefined) o.kv.set('due', Date.now() + due)
    o.due = at
    assert.equal(await o.runner.start(job(id)), 'started')
    await o.runner.over(); await flush()
    assert.deepEqual([d.say.calls.length, o.due, o.kv.get('attempt'), marks(d)], [1, at, attempt, 0], `case ${i}: still to come, and not spent`)
    // And when its time comes it is the attempt it always was.
    t.mock.timers.tick(wait)
    await o.fire()
    assert.deepEqual([d.say.calls.length, marks(d)], [2, attempt === 2 ? 1 : 0], `case ${i}`)
    if (attempt === 1) assert.equal(o.due, Date.now() + MUX_RETRY_MS[1])
  }
})

test('AN OBJECT LOST BEFORE ITS ALARM WENT OFF KEEPS ITS SCHEDULE TOO: an alarm in the past is not the schedule', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const id = 'leftjob-b01'
  const d = deployment(fails('ERROR: [youtube] x: Video unavailable'))
  const o = d.object(id)
  const due = Date.now() + 30_000
  o.kv.set('job', job(id)); o.kv.set('due', due)
  o.due = Date.now() - 10
  assert.equal(await o.runner.start(job(id)), 'started')
  await o.runner.over(); await flush()
  assert.deepEqual([d.say.calls.length, o.due, o.kv.has('attempt')], [1, due, false])
})

test('A STORAGE THAT FAILS LEAVES NOBODY WAITING for a run that is not coming', async () => {
  const d = deployment(video)
  const o = d.object('storage-a01')
  const real = o.kv.get
  o.kv.get = () => { throw new Error('storage reset') }
  const failing = o.runner.start(job('storage-a01'))
  const waiting = o.runner.over()
  await assert.rejects(failing, /storage reset/)
  await waiting
  o.kv.get = real
  assert.equal(await o.runner.start(job('storage-a01')), 'started')
})

test('THE PAUSE OUTLASTS THE SCHEDULE\'S FIRST STEP AND NOT ITS SECOND, so the paste\'s refusal is followed by the schedule and then by whoever still asks', () => {
  // REWRITTEN TWICE on 2026-12-25 after review. At 155 s it outlasted the 2 minute step too, and an open tab waited
  // twice as long for a video YouTube would have given it. At 30 s it ended just before the alarm's first try.
  assert.equal(MUX_REFUSED_PAUSE_MS, 45_000)
  assert.ok(MUX_REFUSED_PAUSE_MS > MUX_FIRST_ATTEMPT_MS && MUX_REFUSED_PAUSE_MS * 2 < MUX_RETRY_MS[0])
  const at = 1_800_000_000_000
  const refused = (age, rest = 0) => muxPaused({ at: at - age, refused: true }, rest, at)
  assert.deepEqual([refused(0), refused(44_999), refused(45_000), refused(45_000, 60_000)], [true, true, false, true])
  // A clock that went backwards is no reason to refuse a video for longer than that.
  assert.deepEqual([refused(-1), muxPaused(undefined, 9000, at), muxPaused({ at: NaN, refused: true }, 0, at)], [false, false, false])
})

test('ONLY YOUTUBE IS EVER PAUSED, whatever another platform\'s error says', async () => {
  const d = deployment(refusal, { ...JAR, IG_ACCOUNTS: JAR.YT_ACCOUNTS })
  const o = d.env.MUX_RUNNER.at('mux/ig:p:Fixture03X2/0')
  await o.runner.schedule({ key: 'mux/ig:p:Fixture03X2/0', slotKey: 'ig:p:Fixture03X2', source: { page: 'https://www.instagram.com/p/Fixture03X2/' } })
  await o.fire()
  assert.equal(d.say.calls.length, 1)
  assert.equal('cookies' in d.say.calls[0], true, 'the one other platform whose mux carries a jar')
  assert.equal(o.kv.get('failed').refused, false)
})

test('HOW LATE THE ALARM WENT OFF IS COUNTED, on the first try of a run and on no other row', async () => {
  const d = deployment(refusal)
  const o = d.object('lateby-aa01')
  o.kv.set('job', job('lateby-aa01'))
  await o.runner.alarm({ scheduledTime: Date.now() - 1234, isRetry: false, retryCount: 0 })
  const rows = d.env.AE.rows.filter(r => r.blobs[1] === 'stage_times')
  assert.deepEqual(rows.map(r => [r.blobs[6], r.doubles.length]), [['first', 6], ['retry', 5]])
  assert.ok(rows[0].doubles[5] >= 1234 && rows[0].doubles[5] < 5000, String(rows[0].doubles[5]))
})

// ── What a reader gets.

/** A request the test will not wait for: made, and then left. */
const left = async (d, req, id, isolate = 0) => { await d.isolates[isolate](req(id), id); await sleep(20) }

test('ONE PASTE, SEEN FROM EVERY ISOLATE AND EVERY ROUTE AT ONCE, IS ONE DOWNLOAD', async () => {
  let answer
  const d = deployment(() => new Promise(r => { answer = r }))
  const id = 'onedown-a01'
  const all = [head, activity, card, file].flatMap(req => d.isolates.map(ask => ask(req(id), id)))
  await sleep(300)
  answer(video())
  const media = await Promise.all(all)
  assert.equal(d.say.calls.length, 1)
  for (const { res } of media.slice(-2)) assert.deepEqual([res.status, await res.text()], [200, 'MP4'])
  for (const { res } of media.slice(4, 6)) assert.equal((await res.json()).media[0].kind, 'video')
  const said = d.env.AE.rows.map(r => r.blobs[1])
  assert.equal(said.filter(o => o === 'mux_ok').length, 1)
  assert.ok(said.includes('mux_joined'), 'and whoever waited for somebody else\'s run is counted as that')
})

test('A STORED VIDEO ASKS THE RUNNER NOTHING, and no route arms anything for one', async () => {
  const d = deployment(video)
  await paste(d, 'warmone-a01')
  const asked = []
  const o = d.object('warmone-a01')
  for (const m of ['start', 'over', 'schedule', 'claim', 'standing']) o.runner[m] = async () => { asked.push(m) }
  for (const req of [card, file, head, activity]) await (await d.isolates[1](req('warmone-a01'), 'warmone-a01')).settled()
  assert.deepEqual(asked, [])
})

test('ONLY YOUTUBE IS HANDED TO THE RUNNER: another platform\'s page is muxed in the request, with the alarm behind it', async () => {
  const d = deployment(video)
  const id = 'otherpla01'
  const url = `https://streamable.com/${id}`
  const st = () => ({ ...post(id), ref: { p: 'st', id }, canonical: url, media: [{ ...post(id).media[0], url, remux: { page: url } }] })
  const asked = []
  const { runner } = d.env.MUX_RUNNER.at(`mux/st:${id}/0`)
  for (const m of ['start', 'schedule', 'claim', 'release']) { const real = runner[m].bind(runner); runner[m] = (...a) => { asked.push(m); return real(...a) } }
  const { res } = await d.isolates[0](new Request(`https://mbedfx.app/_media/st%3A${id}/0`), id, st)
  assert.equal(res.status, 200)
  assert.deepEqual([...new Set(asked)].sort(), ['claim', 'release', 'schedule'])
})

test('/_media COUNTS A DISPATCH WHEN IT SET THE MUX OFF, and not when it waited for one', async () => {
  const d = deployment(video)
  await d.isolates[0](file('counted-a01'), 'counted-a01')
  const said = () => d.env.AE.rows.map(r => r.blobs[1])
  assert.deepEqual([said().filter(o => o === 'video_dispatch').length, said().filter(o => o === 'video_ok').length], [1, 1])
  let answer
  d.say.answer = () => new Promise(r => { answer = r })
  await left(d, head, 'counted-a02')
  const waiting = d.isolates[1](file('counted-a02'), 'counted-a02')
  await sleep(50)
  answer(video())
  assert.equal((await waiting).res.status, 200)
  assert.equal(said().filter(o => o === 'video_dispatch').length, 1)
})

test('A VIDEO THE SCHEDULE GAVE UP ON IS NOT STARTED AGAIN while its mark is fresh, by a card or by /_media', async () => {
  const d = deployment(video)
  d.env.MEDIA_CACHE.store.set(muxFailMarkKey(d.key('gaveupo-a01')), { bytes: new Uint8Array(0), at: new Date() })
  await paste(d, 'gaveupo-a01')
  assert.equal((await d.isolates[0](file('gaveupo-a01'), 'gaveupo-a01')).res.status, 503)
  assert.deepEqual([d.say.calls.length, d.object('gaveupo-a01').kv.size], [0, 0])
})

test('A RUNNER THAT CANNOT BE ASKED LEAVES THE MUX TO THE REQUEST, with its schedule armed, as it was before', async () => {
  // An object still on the last deploy has no start(): the call is answered with an error, and so is a lost one.
  const lost = async () => { throw new TypeError('The RPC receiver does not implement the method "start".') }
  const armed = []
  let answer = video
  const d = deployment(() => answer(), { ...JAR, YT_PROMISE: 'on', MUX_RUNNER: { getByName: key => ({
    start: lost, over: lost, async schedule(j) { armed.push([key, j.source.page]) }, async claim() { return true }, async release() {}, standing: lost,
  }) } })
  const { res } = await paste(d, 'cannot-aa01')
  assert.equal((await res.json()).media[0].kind, 'video')
  assert.deepEqual([d.say.calls.length, armed], [1, [[d.key('cannot-aa01'), page('cannot-aa01')]]])
  // And where the promise is on, that is not a reason to break the document or to withhold it.
  answer = () => new Promise(() => {})
  const doc = await d.isolates[0](activity('cannot-aa02'), 'cannot-aa02')
  assert.equal((await doc.res.json()).media_attachments[0].type, 'video')
})

test('A RUN THAT IS LOST SIGHT OF ENDS THE WAIT, with the bytes if they are there', async () => {
  let d
  const runner = { getByName: () => ({
    async schedule() {}, async start() { return 'busy' },
    async over() { d.env.MEDIA_CACHE.store.set(d.key('sightof-a01'), { bytes: new TextEncoder().encode('MP4'), at: new Date() }); throw new Error('object reset') },
  }) }
  d = deployment(refusal, { ...JAR, MUX_RUNNER: runner })
  assert.equal((await (await d.isolates[0](card('sightof-a01'), 'sightof-a01')).res.json()).media[0].kind, 'video')
})

test('A PAUSED VIDEO IS NOT ASKED FOR AGAIN, IN ANY ISOLATE, and the card answers at once, uncached', async () => {
  const d = deployment(refusal)
  await paste(d, 'paused-aa01')
  assert.equal(d.say.calls.length, 2, 'the first paste asks, and once more')
  for (const isolate of [0, 1]) {
    for (const req of [card, head, activity]) {
      const r = await d.isolates[isolate](req('paused-aa01'), 'paused-aa01')
      await r.settled()
      assert.ok(r.ms < 1000, `answered in ${Math.round(r.ms)} ms, not after a budget for a mux nobody started`)
      if (req === card) {
        const j = await r.res.json()
        assert.equal(j.muxing, true, 'the same answer as any video that is not ready')
        assert.equal(j.media[0].kind, 'image')
      }
      if (req === activity) assert.equal((await r.res.json()).media_attachments[0].type, 'image')
      assert.ok(!r.pages().some(k => k.includes('resp')), `nothing is response-cached: ${r.pages()}`)
    }
  }
  assert.equal(d.say.calls.length, 2, 'and not one more container call')
})

test('/_media ANSWERS A PAUSED VIDEO 503 AT ONCE, instead of polling nine seconds for bytes nobody is making', async () => {
  const d = deployment(refusal)
  await paste(d, 'media-aaa01')
  for (const ask of d.isolates) {
    const { res, ms } = await ask(file('media-aaa01'), 'media-aaa01')
    assert.equal(res.status, 503)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.ok(ms < 1000, `${Math.round(ms)} ms`)
  }
  assert.equal(d.say.calls.length, 2)
  const said = d.env.AE.rows.map(r => r.blobs[1])
  assert.equal(said.filter(o => o === 'video_fail').length, 2)
  assert.equal(said.includes('video_dispatch'), false, 'and no dispatch is counted, because there was none')
})

test('A READER WHO COMES WHILE THE ALARM IS MUXING GETS ITS BYTES, and starts nothing', async () => {
  const d = deployment(refusal)
  await paste(d, 'joinal-aa01')
  let answer
  d.say.answer = () => new Promise(r => { answer = r })
  const fired = d.object('joinal-aa01').fire()
  await flush()
  assert.equal(d.say.calls.length, 3, 'the alarm is on it')
  const asked = [d.isolates[1](file('joinal-aa01'), 'joinal-aa01'), d.isolates[1](card('joinal-aa01'), 'joinal-aa01')]
  await sleep(300)
  answer(video())
  const [media, drawn] = await Promise.all(asked)
  await fired
  assert.equal(media.res.status, 200)
  assert.equal(await media.res.text(), 'MP4')
  assert.equal((await drawn.res.json()).media[0].kind, 'video')
  assert.equal(d.say.calls.length, 3)
})

test('A READER WAITING ON A MUX THAT IS THEN REFUSED IS LET GO, not kept for the rest of nine seconds', async () => {
  let answer
  const d = deployment(() => new Promise(r => { answer = r }))
  const first = d.isolates[0](card('letgo-aaa1x'), 'letgo-aaa1x')
  await sleep(50)
  // Both ways of waiting: /_media looks for another isolate's bytes first, a card asks for the claim and loses.
  const drawing = d.isolates[1](card('letgo-aaa1x'), 'letgo-aaa1x')
  await sleep(300)
  const waiting = d.isolates[1](file('letgo-aaa1x'), 'letgo-aaa1x')
  await sleep(300)
  answer(refusal()); await sleep(20); answer(refusal())
  const { res, ms } = await waiting
  assert.equal(res.status, 503)
  assert.ok(ms < 3000, `/_media: ${Math.round(ms)} ms`)
  const drawn = await drawing
  assert.equal((await drawn.res.json()).muxing, true)
  assert.ok(drawn.ms < 3000, `/_card: ${Math.round(drawn.ms)} ms`)
  await first
  assert.equal(d.say.calls.length, 2, 'and it did not start one of its own')
})

test('THE ALARM\'S SUCCESS SHOWS ON THE NEXT REQUEST, whatever was left of the pause', async () => {
  const d = deployment(refusal)
  await paste(d, 'clears-aa01')
  d.say.answer = video
  await d.object('clears-aa01').fire()
  const { res } = await paste(d, 'clears-aa01', 1)
  const j = await res.json()
  assert.deepEqual([j.muxing, j.media[0].kind], [false, 'video'])
  assert.equal(d.say.calls.length, 3)
  // Nor does a pause hide bytes that are already there, say from an alarm cut off before it could clear up.
  const left = deployment(refusal)
  await paste(left, 'clears-aa02')
  left.env.MEDIA_CACHE.store.set(left.key('clears-aa02'), { bytes: new TextEncoder().encode('MP4'), at: new Date() })
  assert.equal((await (await paste(left, 'clears-aa02')).res.json()).media[0].kind, 'video')
})

test('ONLY A REFUSAL PAUSES: a dispatch the bot check never touched is asked for again by the next request, as before', async () => {
  for (const [i, answer] of [
    fails('ERROR: [youtube] x: Private video'), fails('ERROR: unable to download video data: HTTP Error 403: Forbidden'),
    () => Response.json({ error: 'mux timed out' }, { status: 504 }), () => new Response('', { status: 503 }),
  ].entries()) {
    const d = deployment(answer)
    const id = `otherf-aa0${i}`
    await paste(d, id)
    await paste(d, id, 1)
    assert.equal(d.say.calls.length, 2, `case ${i}: one ask each`)
  }
})

test('A REFUSAL PAUSES HOWEVER THE SECOND TRY THEN FAILED, and a second try that works pauses nothing', async () => {
  // REWRITTEN 2026-12-25 after review, on the owner's decision: this used to pin that a refusal followed by some
  // other failure did not pause. Each request then cost two tries where main cost one, so a tab left open on a
  // private video during a wave came to 44 against main's 40.
  for (const [i, second] of [
    fails('ERROR: [youtube] x: Private video'), () => Response.json({ error: 'mux timed out' }, { status: 504 }),
    () => new Response('', { status: 503 }), () => Promise.reject(new Error('Network connection lost')),
    // Made, and then not storable: over the buffer this deployment allows.
    () => new Response(new Blob(['MP4']).stream(), { headers: { 'content-type': 'video/mp4' } }),
  ].entries()) {
    const d = deployment(refusal, { ...JAR, MUX_BUFFER_MAX: '1' })
    d.say.answer = () => (d.say.calls.length % 2 ? refusal() : second())
    const id = `mixedf-aa0${i}`
    await paste(d, id)
    await paste(d, id, 1)
    assert.equal(d.say.calls.length, 2, `case ${i}`)
    assert.equal(await d.object(id).runner.start(job(id)), 'paused', `case ${i}`)
  }
  const works = deployment(refusal)
  works.say.answer = () => (works.say.calls.length % 2 ? refusal() : video())
  await paste(works, 'mixedf-aa09')
  assert.equal(works.env.MEDIA_CACHE.store.has(works.key('mixedf-aa09')), true)
  assert.equal(await works.object('mixedf-aa09').runner.standing(), 'free')
})

test('A FIRST PASTE OF ANOTHER VIDEO IS UNAFFECTED, and a deployment with no jar pauses the same way', async () => {
  const d = deployment(refusal, {})
  await paste(d, 'nojarp-aa01')
  await paste(d, 'nojarp-aa01', 1)
  assert.equal(d.say.calls.length, 2, 'paused without a jar')
  assert.equal('cookies' in d.say.calls[0], false)
  d.say.answer = video
  const { res } = await paste(d, 'nojarp-aa02')
  assert.equal((await res.json()).media[0].kind, 'video')
  assert.equal(d.say.calls.length, 3)
})

test('A PAUSED VIDEO IS NEVER PROMISED, where the promise is on: no mux is coming to keep it', async () => {
  const d = deployment(refusal, { ...JAR, YT_PROMISE: 'on' })
  await paste(d, 'promis-aa01')
  const doc = await (await d.isolates[1](activity('promis-aa01'), 'promis-aa01')).res.json()
  assert.equal(doc.media_attachments[0].type, 'image')
  const html = await (await d.isolates[1](head('promis-aa01'), 'promis-aa01')).res.text()
  assert.ok(html.includes('youtube.com/embed/'), 'and the head keeps the stock player instead of standing it down')
  assert.equal(d.env.AE.rows.some(r => r.blobs[1] === 'card_promised'), false)
  // Nor one whose run has just failed some other way, inside this document's own budget.
  const failed = deployment(fails('ERROR: [youtube] x: Private video'), { ...JAR, YT_PROMISE: 'on' })
  const { res } = await failed.isolates[0](activity('promis-aa02'), 'promis-aa02')
  assert.equal((await res.json()).media_attachments[0].type, 'image')
  // One that is on is promised. Either way, a budget that runs out before the runner has answered changes nothing.
  const slowly = (d, id) => {
    const { runner } = d.object(id)
    const start = runner.start.bind(runner)
    runner.start = async (...a) => { await sleep(MUX_WAIT_FLOOR_MS + 300); return start(...a) }
  }
  const on = deployment(() => new Promise(() => {}), { ...JAR, YT_PROMISE: 'on' })
  slowly(on, 'promis-aa03')
  const late = await on.isolates[0](activity('promis-aa03'), 'promis-aa03')
  assert.equal((await late.res.json()).media_attachments[0].type, 'video')
  slowly(d, 'promis-aa01')
  const lateToo = await d.isolates[0](activity('promis-aa01'), 'promis-aa01')
  assert.equal((await lateToo.res.json()).media_attachments[0].type, 'image')
})

// ── What one video can cost.

/**
 * ONE VIDEO ON A CLOCK THE TEST DRIVES: requests, the container, the nine-second waits and the alarm all run on
 * it, overlapping as they would. `reader` is what somebody does; its requests land in `isolates` by turns.
 * `answer(n)` is how long the container's nth try takes and what it says, a refusal after 2.3 s (the median)
 * unless told otherwise. Answers with the tries made by the time the reader stops and once the alarm has given
 * up, when the video was stored, and every moment a try started while another was still running.
 */
async function replay(t, id, reader, { answer = () => [2300, refusal], over = JAR, cuts = false, isolates = [0, 1], make = post } = {}) {
  const T0 = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: T0 })
  cuttableTimers()
  const now = () => Date.now() - T0
  let running = 0
  const d = deployment(() => new Promise(r => {
    const [ms, say] = answer(d.say.calls.length)
    if (++running > 1) out.overlaps.push(now())
    setTimeout(() => { running--; r(say()) }, ms)
  }), over, cuts)
  const o = d.env.MUX_RUNNER ? d.object(id) : { due: null }
  let n = 0
  const out = { during: null, storedAt: null, overlaps: [], env: d.env }
  const ask = async req => (await d.isolates[isolates[n++ % isolates.length]](req(id), id, make)).res
  void reader(ask, now, out).then(() => { out.during = d.say.calls.length })
  for (let tick = 0; tick < 4 * 7200; tick++) {
    for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r))
    if (out.storedAt === null && d.env.MEDIA_CACHE.store.has(d.key(id))) out.storedAt = now()
    if (o.due !== null && Date.now() >= o.due && !o.running) void o.fire()
    else if (out.during !== null && o.due === null && !o.running) break
    t.mock.timers.tick(250)
  }
  t.mock.timers.reset()
  out.total = d.say.calls.length
  return out
}
const api = id => new Request(`https://mbedfx.app/_api/v1?url=${encodeURIComponent(page(id))}`)
const prep = id => new Request(`https://mbedfx.app/_prep?p=${encodeURIComponent(`/watch?v=${id}`)}`)
/** Ask, wait for the answer, wait `gap`, and again until `forMs`. */
const loop = (req, gap, forMs) => async (ask, now) => { while (now() < forMs) { await ask(req); await sleep(gap) } }
/** Ask every `gap` whatever has come back. */
const steady = (req, gap, times) => async ask => { for (let i = 0; i < times; i++) { void ask(req); await sleep(gap) } }
const READERS = {
  'one paste': async ask => { await ask(head) },
  // public/index.html's own schedule: 2.5 s apart for 35 s after the first "muxing", then 10 s, until 395 s.
  'a converter tab left open': async (ask, now) => {
    for (let since = null; ;) {
      const j = await (await ask(card)).json()
      since ??= now()
      const waited = now() - since
      if (!j.muxing || waited >= 395_000) return
      await sleep(waited < 35_000 ? 2500 : 10_000)
    }
  },
  '/_api/v1 asked again every 5 s for 5 min': loop(api, 5000, 300_000),
  '/_media asked again at once for 5 min': loop(file, 250, 300_000),
  '/_prep pressed 12 times in a minute': steady(prep, 5000, 12),
  'a link viewed once a second for 10 min': steady(head, 1000, 600),
  'a link viewed once a second until the alarm gives up': steady(head, 1000, 1400),
}

test('WHAT ONE VIDEO CAN COST WHEN YOUTUBE REFUSES EVERY TRY, by every way of asking, counted at the container', async t => {
  // The numbers docs/CREDENTIALS.md publishes. Counted and not worked out, because the arithmetic is what the
  // old comment in public/index.html got wrong. [when the reader stops, once the alarm has given up]
  const want = {
    'one paste': [1, 8],
    'a converter tab left open': [18, 20],
    '/_api/v1 asked again every 5 s for 5 min': [14, 16],
    '/_media asked again at once for 5 min': [14, 16],
    '/_prep pressed 12 times in a minute': [4, 8],
    'a link viewed once a second for 10 min': [26, 28],
    'a link viewed once a second until the alarm gives up': [58, 58],
  }
  const got = {}
  let i = 0
  for (const [what, reader] of Object.entries(READERS)) {
    const r = await replay(t, `costs-aaa0${i++}`, reader)
    got[what] = [r.during, r.total]
    assert.deepEqual(r.overlaps, [], `${what}: one owner, so never two downloads at a time`)
  }
  assert.deepEqual(got, want)
  // What the same readers cost before any of this, run through this same clock on the commit before it. One paste
  // is the only one that went up: its four dispatches can each be two tries.
  const before = {
    'a converter tab left open': 40, '/_api/v1 asked again every 5 s for 5 min': 43, '/_media asked again at once for 5 min': 29,
    '/_prep pressed 12 times in a minute': 15, 'a link viewed once a second for 10 min': 157, 'a link viewed once a second until the alarm gives up': 358,
  }
  for (const [what, was] of Object.entries(before)) assert.ok(got[what][1] < was, `${what}: ${got[what][1]} against ${was}`)
  // A video that fails some other way is never paused, so what spaces the tries is each reader's own pace. /_media has
  // none, and leaves nine seconds after a failed run (MEDIA_JOIN_MS). It was 29 there before too, and 203 and 40.
  const wall = fails('ERROR: [youtube] x: Private video')
  for (const [what, most] of [['/_media asked again at once for 5 min', 29], ['a link viewed once a second for 10 min', 203], ['a converter tab left open', 40]]) {
    const r = await replay(t, `costs-wal${10 + most % 90}`, READERS[what], { answer: () => [2300, wall] })
    assert.ok(r.total <= most, `${what}, private: ${r.total} against ${most}`)
  }
  // The same when every second try fails some other way, as a private video's does during a wave of refusals.
  const mixed = nth => [2300, nth % 2 ? refusal : fails('ERROR: [youtube] x: Private video')]
  for (const what of ['a converter tab left open', '/_api/v1 asked again every 5 s for 5 min']) {
    const r = await replay(t, `costs-aaa${i++}`.padEnd(11, 'x'), READERS[what], { answer: mixed })
    assert.ok(r.total < before[what], `${what}, mixed: ${r.total} against ${before[what]}`)
  }
  // And with no runner bound there is no pause, so the second try is simply more of them.
  const bare = []
  for (const what of ['a converter tab left open', '/_api/v1 asked again every 5 s for 5 min']) {
    bare.push((await replay(t, `costs-bar${10 + bare.length}`, READERS[what], { over: { ...JAR, MUX_RUNNER: null } })).total)
  }
  assert.deepEqual(bare, [60, 60], 'against 37 and 40 before')
})


// ── A request that is cut.


/** Paste it, and once the video is stored ask for the card again. */
const untilShown = pasted => async (ask, now, out) => {
  await ask(pasted)
  while (out.storedAt === null && now() < 400_000) await sleep(250)
  out.shown = await (await ask(card)).json()
}

test('A READER THAT IS CUT TAKES NOTHING WITH IT: a long mux, or a refusal and then one, is stored when it is done and not when the schedule gets to it', async t => {
  // PRODUCTION, 2026-12-25: a container that has just woken takes 23 to 29 s, and what a request started was cut 30 s
  // after its response. 8 of 28 new videos were stored by the 35 s alarm instead, at 53 to 63 s, the three whose
  // second try had been started among them. Here nothing is lost but the reader's own wait.
  for (const [i, [pasted, answer, storedBy]] of [
    [head, () => [28_000, video], 28_000], [head, () => [40_000, video], 40_000], [card, () => [40_000, video], 40_000],
    [head, n => (n === 1 ? [2300, refusal] : [28_000, video]), 30_300], [head, n => (n === 1 ? [9000, refusal] : [29_000, video]), 38_000],
    // Past the 20 s after which a refusal used to get no second try, because it could not have ended in time.
    [head, n => (n === 1 ? [24_000, refusal] : [28_000, video]), 52_000],
  ].entries()) {
    const id = `readcut-a0${i}`
    const r = await replay(t, id, untilShown(pasted), { answer, cuts: true, isolates: [0] })
    assert.ok(r.storedAt !== null && r.storedAt <= storedBy + 1500, `${id}: stored at ${r.storedAt} ms`)
    assert.deepEqual([r.shown.muxing, r.shown.media[0].kind], [false, 'video'], id)
    assert.deepEqual(r.overlaps, [], `${id}: and nobody downloaded it beside that`)
    assert.equal(r.total, i < 3 ? 1 : 2, id)
  }
})

test('A WAIT ENDS WHEN THE MUX IT WAS FOR FAILS, whatever it failed on, and starts nothing of its own', async t => {
  // It used to run to the end of the reader's budget: nine seconds for the card, for a mux over after 2.3.
  // REWRITTEN 2026-12-25: /_media used to take its own turn at the container after it. The failure it waited for is
  // its answer now, and the next request may ask again.
  for (const [i, [req, over]] of [[card, JAR], [file, JAR], [card, INLINE], [file, INLINE]].entries()) {
    let took
    const r = await replay(t, `holdend-a0${i}`, async (ask, now) => {
      void ask(card)
      await sleep(500)
      const at = now()
      const res = await ask(req)
      if (req === file) assert.equal(res.status, 503)
      took = now() - at
    }, { answer: () => [2300, fails('ERROR: [youtube] x: Private video')], over })
    assert.ok(took <= 3500, `case ${i}: ${took} ms`)
    assert.equal(r.during, 1, `case ${i}`)
  }
})

test('/_media STAYS WITH A LONG RUN TO ITS END, where a card shows what it has', async t => {
  const seen = {}
  await replay(t, 'patient-a00', async (ask, now) => {
    await ask(head)
    const media = ask(file).then(async res => { seen.media = [res.status, await res.text(), now()] })
    void ask(card).then(async res => { seen.card = [(await res.json()).muxing, now()] })
    await media
  }, { answer: () => [200_000, video] })
  assert.deepEqual(seen.media.slice(0, 2), [200, 'MP4'])
  assert.ok(seen.media[2] >= 200_000 && seen.media[2] < 205_000, `at ${seen.media[2]} ms`)
  assert.ok(seen.card[0] === true && seen.card[1] < 25_000, `the card at ${seen.card[1]} ms`)
})

// ── A mux that runs in a request.
//
// Every other platform's does, and YouTube's where there is no runner to give it to. INLINE is a runner without
// start(), which sends YouTube that way too.

test('BESIDE THE ALARM A REQUEST MAY STILL MUX: the claim is about requests', async () => {
  const d = deployment(() => new Promise(() => {}))
  const o = d.object('never-aaa01')
  await o.runner.schedule({ key: d.key('never-aaa01'), slotKey: 'yt:never-aaa01', source: { page: page('never-aaa01') } })
  void o.fire()
  await flush()
  assert.equal(await o.runner.claim(), true)
})

test('ONLY A RELEASE SAYS A MUX IS OVER: a claim that merely ran out ends nobody\'s wait, until no mux could still be running', () => {
  const at = 1_800_000_000_000
  const who = (claimAge, running = false) => standingOf(claimAge === null ? undefined : at - claimAge, running, at)
  assert.deepEqual([
    who(null), who(0), who(MUX_CLAIM_TTL_MS - 1), who(MUX_CLAIM_TTL_MS), who(MUX_PAGE_WALL_MS - 1), who(MUX_PAGE_WALL_MS),
    who(-1000), who(null, true), who(MUX_CLAIM_TTL_MS, true),
  ], ['free', 'busy', 'busy', 'lapsed', 'lapsed', 'free', 'free', 'busy', 'busy'])
})

for (const [name, node] of [['the Durable Object', false], ['the Node adapter', true]]) {
  test(`THE ALARM NEVER WAITS FOR A REQUEST THAT IS ONLY WAITING, on ${name}, though it finds it in its own isolate`, async () => {
    // It holds a place in the isolate's in-flight map like a mux does. When the alarm joined what it found there it
    // sat for 25 s, and the attempt ended with no container call. REWRITTEN 2026-12-25, when the request it was
    // first seen with (one waiting for the alarm itself) stopped coming this way.
    const id = node ? 'eachoth-a02' : 'eachoth-a01'
    const answers = []
    const d = deployment(() => new Promise(r => { answers.push(r) }), INLINE)
    const holder = d.isolates[1](card(id), id)
    await sleep(50)
    const waiting = d.isolates[0](card(id), id)
    await sleep(50)
    assert.equal(answers.length, 1, 'one has the claim, the other waits')
    const done = runMuxJob(d.env, { key: d.key(id), slotKey: `yt:${id}`, source: { page: page(id) } }, {}, { joins: node })
    await sleep(50)
    assert.equal(answers.length, 2, 'the alarm reached the container')
    answers[1](video())
    assert.equal(await done, true)
    assert.equal((await (await waiting).res.json()).media[0].kind, 'video')
    answers[0](video())
    await holder
  })
}

test('BESIDE A RUNNING MUX THE NODE ALARM WAITS, AND THE DURABLE OBJECT\'S DOES NOT, because only there can it be cut', async () => {
  // REWRITTEN 2026-12-25 after review: both used to wait. See the acceptance test below for what that cost.
  for (const [id, node, calls] of [['besides-a01', false, 2], ['besides-a02', true, 1]]) {
    const answers = []
    const d = deployment(() => new Promise(r => { answers.push(r) }), INLINE)
    const fired = !node ? null : new Promise(r => {
      d.env.MUX_RUNNER = older(inProcessMuxRunner(d.env, p => r({ done: p }), {
        first: () => 300, next: () => null, run: (env, job, report) => runMuxJob(env, job, report, { joins: true }),
      }))
    })
    const drawing = d.isolates[0](card(id), id)
    await sleep(500)
    const done = node ? (await fired).done : d.object(id).fire()
    await sleep(50)
    assert.equal(d.say.calls.length, calls, id)
    for (const a of answers) a(video())
    await Promise.all([drawing, done])
    assert.equal(d.say.calls.length, calls, id)
  }
  // And if the mux the Node alarm waited for comes to nothing, or throws, the attempt is not spent on it.
  for (const [id, end] of [['besides-a03', fails('ERROR: [youtube] x: Video unavailable')], ['besides-a04', () => Promise.reject(new Error('Network connection lost'))]]) {
    const answers = []
    const d = deployment(() => new Promise(r => { answers.push(r) }), INLINE)
    const drawing = d.isolates[0](card(id), id)
    await sleep(50)
    const job = runMuxJob(d.env, { key: d.key(id), slotKey: `yt:${id}`, source: { page: page(id) } }, {}, { joins: true })
    await sleep(50)
    answers[0](end())
    await sleep(50)
    assert.equal(d.say.calls.length, 2, id)
    answers[1](video())
    assert.equal(await job, true, id)
    await drawing
  }
})

test('A DOCUMENT THAT FINDS SOMEBODY ELSE\'S MUX PROMISES IT WITHOUT WAITING FOR IT, in its own isolate and in another', async () => {
  const d = deployment(() => new Promise(() => {}), { ...INLINE, YT_PROMISE: 'on' })
  void d.isolates[0](card('foundit-a01'), 'foundit-a01')
  await sleep(50)
  for (const ask of d.isolates) {
    const { res, ms } = await ask(activity('foundit-a01'), 'foundit-a01')
    assert.equal((await res.json()).media_attachments[0].type, 'video')
    assert.ok(ms < 3000, `${Math.round(ms)} ms`)
  }
  assert.equal(d.say.calls.length, 1)
})

test('AN ENTRY IS ONLY EVER REMOVED BY ITS OWN MUX, or a request beside the alarm would start a third one', async () => {
  const answers = []
  const d = deployment(() => new Promise(r => { answers.push(r) }), INLINE)
  const id = 'ownentry-01'
  const first = d.isolates[0](card(id), id)
  await sleep(50)
  const joined = d.isolates[0](card(id), id)
  await sleep(50)
  const done = d.object(id).fire()
  await sleep(50)
  assert.equal(d.say.calls.length, 2, 'the alarm\'s mux took the request\'s place')
  answers[0](fails('ERROR: [youtube] x: Video unavailable')())
  await Promise.all([first, joined])
  const last = d.isolates[0](card(id), id)
  await sleep(100)
  assert.equal(d.say.calls.length, 2, 'the first one ending left the alarm\'s where it was')
  answers[1](video())
  await done
  assert.equal((await (await last).res.json()).media[0].kind, 'video')
})

test('THE LAST LOOK FINDS BYTES THAT LANDED AS THE WAIT ENDED', async () => {
  const id = 'lastlook-01'
  let d
  const runner = { getByName: () => ({
    async schedule() {}, async claim() { return false }, async release() {},
    async standing() { d.env.MEDIA_CACHE.store.set(d.key(id), { bytes: new TextEncoder().encode('MP4'), at: new Date() }); return 'free' },
  }) }
  d = deployment(refusal, { ...JAR, MUX_RUNNER: runner })
  const { res } = await d.isolates[0](card(id), id)
  assert.equal((await res.json()).media[0].kind, 'video')
})

test('A RUNNER THAT CANNOT SAY, OR IS NOT THERE, PAUSES NOTHING, which is what it did before', async () => {
  const lost = () => Promise.reject(new Error('Network connection lost'))
  for (const [i, over] of [
    { MUX_RUNNER: { getByName: () => ({ async schedule() {}, claim: lost, release: lost, standing: lost }) } },
    // An object still on the previous deploy: it answers claim() with a boolean and has no standing().
    { MUX_RUNNER: { getByName: () => ({ async schedule() {}, async claim() { return true }, async release() {}, standing: lost }) } },
    { MUX_RUNNER: null },
  ].entries()) {
    const d = deployment(refusal, { ...JAR, ...over })
    if (!over.MUX_RUNNER) delete d.env.MUX_RUNNER
    await paste(d, `norunn-aa0${i}`)
    await paste(d, `norunn-aa0${i}`, 1)
    assert.equal(d.say.calls.length, 4, `case ${i}`)
  }
  // And where the promise is on, a call that fails is not a reason to break the document or withhold it.
  const on = deployment(() => new Promise(() => {}), {
    ...JAR, YT_PROMISE: 'on', MUX_RUNNER: { getByName: () => ({ async schedule() {}, async claim() { return true }, async release() {}, standing: lost }) },
  })
  const { res } = await on.isolates[0](activity('norunn-aa09'), 'norunn-aa09')
  assert.equal((await res.json()).media_attachments[0].type, 'video')
})

test('A WAIT IS NOT CALLED OFF WHILE THE ALARM IS MUXING', async t => {
  // A long first try. The claim is granted beside the alarm (BESIDE THE ALARM above), so asking what a claim would be
  // told says "nobody", at 40 s when the
  // cut request's own claim runs out, with the alarm five seconds into the download.
  const seen = {}
  await replay(t, 'unrefus-a01', async (ask, now) => {
    await ask(head)
    while (now() < 20_000) await sleep(250)
    const media = ask(file).then(res => { seen.media = [res.status, now()] })
    while (now() < 34_000) await sleep(250)
    void ask(api)
    const drawing = ask(card).then(async res => { seen.card = [(await res.json()).media[0].kind, now()] })
    await Promise.all([media, drawing])
  }, { answer: n => [n === 1 ? 3_000_000 : 6_000, video], cuts: true, isolates: [0, 1, 1, 1], over: INLINE })
  assert.equal(seen.media[0], 200, `/_media: ${seen.media}`)
  assert.equal(seen.card[0], 'video', `card: ${seen.card}`)
  assert.ok(seen.card[1] > 40_000, 'past the claim that ran out')
  // The Node adapter's runner says the same of itself.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
  const d = deployment(() => new Promise(() => {}))
  const k = d.key('unrefus-a02')
  const node = inProcessMuxRunner(d.env, () => {})
  await node.getByName(k).schedule({ key: k, slotKey: 'yt:unrefus-a02', source: { page: page('unrefus-a02') } })
  t.mock.timers.tick(MUX_FIRST_ATTEMPT_MS)
  await flush()
  assert.deepEqual([await node.getByName(k).standing(), await node.getByName(k).claim()], ['busy', true])
  node.close()
  t.mock.timers.reset()
})

test('A READER IS NOT SENT AWAY FROM A HEALTHY DOWNLOAD BECAUSE ITS CLAIM RAN OUT, on any platform', async t => {
  // A claim lasts 40 s and a mux held open by a reader lasts as long as it takes. B came 25 s into A's Bluesky mux
  // and was answered 503 at 40.6 s; before anybody asked who was on the video, B had the file at 45.
  const bs = rkey => ({
    ref: { p: 'bs', did: 'did:plc:lapsed', rkey }, canonical: `https://bsky.app/profile/did:plc:lapsed/post/${rkey}`,
    author: { name: 'a', handle: 'a.bsky.social', url: 'https://bsky.app/profile/a.bsky.social' }, text: 'a clip', createdAt: new Date('2026-12-01T00:00:00Z'), counts: {}, sensitive: false,
    media: [{ kind: 'video', url: 'https://video.bsky.app/x.m3u8', w: 0, h: 0, poster: 'https://video.bsky.app/t.jpg', remux: { video: 'https://video.bsky.app/x.m3u8' } }],
  })
  const bsFile = rkey => new Request(`https://mbedfx.app/_media/${encodeURIComponent(refKey(bs(rkey).ref))}/0`)
  const joins = async (id, req, opts) => {
    const got = {}
    await replay(t, id, async (ask, now) => {
      const a = ask(req)
      while (now() < 25_000) await sleep(250)
      const res = await ask(req)
      Object.assign(got, { status: res.status, at: now(), first: (await a).status })
    }, opts)
    return got
  }
  const bluesky = await joins('lapsedbs001', bsFile, { make: bs, answer: () => [45_000, video] })
  assert.deepEqual([bluesky.first, bluesky.status], [200, 200], `B was answered at ${bluesky.at} ms`)
  // YouTube has no claim to run out, and the schedule's 35 s falls inside the same run.
  const youtube = await joins('lapsedyt001', file, { answer: () => [45_000, video] })
  assert.deepEqual([youtube.first, youtube.status], [200, 200], `B was answered at ${youtube.at} ms`)
  assert.ok(youtube.at < 47_000, `${youtube.at} ms: nobody looks for nine seconds first any more`)
})

test('THE ALARM\'S FIRST TRY HAS THE VIDEO TO ITSELF, because the pause after the paste\'s refusal ends after it', async t => {
  // At 30 s the pause ended at 34.6, a reader started a mux, and the alarm started its own at 35.
  for (const what of ['a link viewed once a second for 10 min', 'a converter tab left open']) {
    const r = await replay(t, `alone-aaa0${what.length % 10}`, READERS[what])
    assert.deepEqual(r.overlaps.filter(at => at < 60_000), [], what)
  }
})

test('/_media STAYS WITH A LONG MUX THAT IS STILL RUNNING, and counts a dispatch only when it made one', async t => {
  const dispatches = r => r.env.AE.rows.filter(x => x.blobs[1] === 'video_dispatch').length
  // The alarm has it, for a minute: longer than the nine seconds and the 25 of a lost claim together.
  let status
  const long = await replay(t, 'patient-a01', async (ask, now) => {
    await ask(card)
    while (now() < 36_000) await sleep(250)
    status = (await ask(file)).status
  }, { answer: n => (n <= 2 ? [2300, refusal] : [60_000, video]) })
  assert.equal(status, 200)
  assert.equal(dispatches(long), 0, 'it dispatched nothing')
  assert.equal(long.total, 3)
  // Nobody has it: its own, at once. With no runner to say so, nine seconds of looking first, as ever.
  for (const [id, over, least, most] of [['patient-a02', JAR, 2300, 3500], ['patient-a03', { ...JAR, MUX_RUNNER: null }, 11_300, 12_500]]) {
    let took
    const own = await replay(t, id, async (ask, now) => { status = (await ask(file)).status; took = now() }, { answer: () => [2300, video], over })
    assert.deepEqual([status, dispatches(own), own.during], [200, 1, 1])
    assert.ok(took >= least && took <= most, `${took} ms`)
  }
})

test('A SECOND TRY THAT IS CUT LEAVES NOTHING BEHIND: the video is stored no later than without one, and the next card shows it', async t => {
  // THE REVIEW'S SCENARIO, everything in one isolate. The refusal's second try was cut 30 s after the response with
  // its entry still in the map, the alarm joined that and spent its attempts, and a video main stores 40 s after
  // the alarm's 35 was not there minutes later. Main had it for a first try as long. Run against workerd too.
  const slow = [40_000, video]
  for (const [id, pasted, answer] of [
    ['cutshrt-a01', head, n => (n === 1 ? [2300, refusal] : slow)],
    ['cutshrt-a02', card, n => (n === 1 ? [2300, refusal] : slow)],
    ['cutshrt-a03', head, () => slow],
  ]) {
    const r = await replay(t, id, untilShown(pasted), { answer, cuts: true, isolates: [0], over: INLINE })
    assert.ok(r.storedAt !== null && r.storedAt <= MUX_FIRST_ATTEMPT_MS + 40_000 + 1000, `${id}: stored at ${r.storedAt} ms`)
    assert.deepEqual([r.shown.muxing, r.shown.media[0].kind], [false, 'video'], id)
  }
})

test('A CARD NEVER WAITS ON A REQUEST THAT WAS CUT FOR LONGER THAN IT TAKES TO NOTICE, and finds stored bytes even before', async t => {
  // No alarm here, so the only way out is for the requests themselves to see that nobody is there.
  const seen = []
  const r = await replay(t, 'cutjoin-a01', async (ask, now, out) => {
    await ask(head)
    while (now() < 32_000) await sleep(250)
    out.env.MEDIA_CACHE.store.set('mux/yt:cutjoin-a01/0', { bytes: new TextEncoder().encode('MP4'), at: new Date() })
    const at = now()
    seen.push((await (await ask(card)).json()).media[0].kind, now() - at < 1000)
    out.env.MEDIA_CACHE.store.delete('mux/yt:cutjoin-a01/0')
    while (now() < 40_000) await sleep(250)
    void ask(card)
    await sleep(500)
  }, { answer: () => [3_000_000, video], cuts: true, isolates: [0], over: { ...JAR, MUX_RUNNER: null } })
  assert.deepEqual(seen, ['video', true], 'at once, right after the cut, with the entry not yet known to be dead')
  assert.equal(r.during, 2, 'and once it is, the next card starts a mux instead of joining it')
})

test('A READER ALREADY WAITING ON A REQUEST WHEN IT IS CUT IS LET GO, with the bytes if somebody else has stored them', async t => {
  // /_media has no deadline of its own, so waiting for a promise that will never settle was waiting for good.
  const nobody = { answer: () => [3_000_000, video], cuts: true, isolates: [0], over: { ...JAR, MUX_RUNNER: null } }
  let left
  await replay(t, 'cutwait-a01', async (ask, now) => {
    await ask(head)
    while (now() < 20_000) await sleep(250)
    assert.equal((await ask(file)).status, 503)
    left = now()
  }, nobody)
  assert.ok(left < 40_000, `let go at ${left} ms, for a request cut at about 31500`)
  let drawn
  await replay(t, 'cutwait-a02', async (ask, now, out) => {
    await ask(head)
    while (now() < 30_000) await sleep(250)
    const waiting = ask(card)
    while (now() < 33_000) await sleep(250)
    out.env.MEDIA_CACHE.store.set('mux/yt:cutwait-a02/0', { bytes: new TextEncoder().encode('MP4'), at: new Date() })
    drawn = await (await waiting).json()
  }, nobody)
  assert.equal(drawn.media[0].kind, 'video')
})

test('THE NODE ADAPTER\'S OWN ALARM WAITS FOR A MUX THAT OUTLIVES IT, with the policy it really runs', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
  const d = deployment(() => new Promise(r => setTimeout(() => r(video()), 50_000)))
  const runner = inProcessMuxRunner(d.env, () => {})
  d.env.MUX_RUNNER = older(runner)
  const drawing = d.isolates[0](card('nodeown-a01'), 'nodeown-a01')
  for (let at = 0; at < 60_000; at += 250) { await flush(); t.mock.timers.tick(250) }
  await drawing
  assert.equal(d.env.MEDIA_CACHE.store.has(d.key('nodeown-a01')), true)
  assert.equal(d.say.calls.length, 1, 'the alarm went off at 35 s and did not start a second download')
  runner.close()
  t.mock.timers.reset()
})

test('A REQUEST THAT WAS CUT GIVES ITS PLACE UNDER THE SPECULATIVE CAP BACK', async t => {
  // Two places per isolate (SPECULATIVE_MUX_CAP). Two cut YouTube muxes held both for the life of the isolate, and
  // from then on no Bluesky or Reddit video in it was started before Discord asked for the file.
  const bs = rkey => ({
    ref: { p: 'bs', did: 'did:plc:capped', rkey }, canonical: `https://bsky.app/profile/did:plc:capped/post/${rkey}`,
    author: { name: 'a', handle: 'a.bsky.social', url: 'https://bsky.app/profile/a.bsky.social' }, text: 'a clip', createdAt: new Date('2026-12-01T00:00:00Z'), counts: {}, sensitive: false,
    media: [{ kind: 'video', url: 'https://video.bsky.app/x.m3u8', w: 0, h: 0, poster: 'https://video.bsky.app/t.jpg', remux: { video: 'https://video.bsky.app/x.m3u8' } }],
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
  cuttableTimers()
  const d = deployment(() => new Promise(() => {}), { ...JAR, MUX_RUNNER: null }, true)
  const go = async ms => { for (let at = 0; at < ms; at += 250) { await flush(); t.mock.timers.tick(250) } await flush() }
  const bluesky = rkey => void d.isolates[0](new Request(`https://mbedfx.app/profile/did:plc:capped/post/${rkey}`, BOT), rkey, bs)
  for (const id of ['capcut-aa01', 'capcut-aa02']) void d.isolates[0](head(id), id)
  await go(5000)
  bluesky('cap0001')
  await go(1000)
  assert.equal(d.say.calls.length, 2, 'both places taken')
  await go(40_000)
  bluesky('cap0002')
  await go(1000)
  assert.equal(d.say.calls.at(-1).video, 'https://video.bsky.app/x.m3u8')
  t.mock.timers.reset()
})

