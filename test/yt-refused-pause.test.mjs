import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { handle, runMuxJob } from '../src/worker.ts'
import { inProcessMuxRunner } from '../adapters/node/bindings.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  MUX_CLAIM_TTL_MS, MUX_FIRST_ATTEMPT_MS, MUX_PAGE_WALL_MS, MUX_REFUSED_PAUSE_MS, MUX_RETRY_MS, MUX_RETRY_WITHIN_MS,
  claimAnswer, standingOf,
} from '../src/muxpolicy.ts'

/**
 * A VIDEO YOUTUBE'S BOT CHECK REFUSED IS LEFT TO THE ALARM FOR A WHILE (2026-12-25, MUX_REFUSED_PAUSE_MS in
 * src/muxpolicy.ts, where the why and the length are).
 *
 * Every render of a card with no bytes starts a mux, and a refusal is over in 2 s, so a refused video used to
 * be asked for again by whoever looked next, 40 signed-in tries because of one converter tab left open.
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
globalThis.fetch = async url => {
  const u = String(url)
  if (u.includes('youtube.com/oembed')) await oembedHeld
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

/** The Durable Object namespace: one MuxRunner per key, with storage and an alarm the test fires itself. */
function objects(env) {
  const all = new Map()
  const at = key => {
    if (!all.has(key)) {
      const kv = new Map()
      const o = { due: null }
      const storage = {
        async get(k) { return kv.get(k) }, async put(k, v) { kv.set(k, v) }, async delete(k) { kv.delete(k) }, async deleteAll() { kv.clear() },
        async getAlarm() { return o.due }, async setAlarm(ms) { o.due = ms },
      }
      o.runner = new MuxRunner({ storage }, env)
      o.fire = () => { o.due = null; return o.runner.alarm() }
      all.set(key, o)
    }
    return all.get(key)
  }
  const stub = r => cuttable({
    schedule: j => r.schedule(j), claim: () => r.claim(), release: x => r.release(x), standing: () => r.standing(),
  })
  return { at, getByName: key => stub(at(key).runner) }
}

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
  // `null` is a deployment that binds no runner.
  if (env.MUX_RUNNER === null) delete env.MUX_RUNNER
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

for (const [name, make] of [
  ['the Durable Object', env => { const o = objects(env); return { stub: k => o.getByName(k), fire: async (_t, k) => { void o.at(k).fire(); await flush() }, close() {} } }],
  ['the Node adapter', env => {
    const r = inProcessMuxRunner(env, () => {})
    return { stub: k => r.getByName(k), fire: async (t, _k, ms) => { t.mock.timers.tick(ms); await flush() }, close: () => r.close() }
  }],
]) {
  test(`THE PAUSE ON ${name}: a refused dispatch starts it, it ends by itself, and only while an alarm is still to come`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
    const { env } = deployment(refusal)
    const it = make(env)
    const job = k => ({ key: k, slotKey: k.slice(4, -2), source: { page: page('x') } })
    const k = 'mux/yt:rule-aaaa01/0'
    const s = it.stub(k)

    // Nobody to leave it to: no alarm was armed, so a refusal pauses nothing.
    assert.equal(await s.claim(), true)
    await s.release(true)
    assert.equal(await s.claim(), true, 'no alarm, no pause')
    await s.release()

    await s.schedule(job(k))
    assert.equal(await s.claim(), true)
    assert.equal(await s.claim(), false, 'somebody is on it: join')
    await s.release()
    assert.equal(await s.claim(), true, 'a dispatch that failed any other way pauses nothing')
    await s.release(true)
    assert.equal(await s.claim(), 'paused')
    assert.equal(await s.standing(), 'paused')
    // A different video is a different object.
    assert.equal(await it.stub('mux/yt:rule-aaaa02/0').claim(), true)
    it.close()

    // And it ends by itself, on a runner whose alarm is far enough away not to interfere.
    const k2 = 'mux/yt:rule-aaaa03/0'
    const it2 = name === 'the Node adapter'
      ? (r => ({ stub: x => r.getByName(x), close: () => r.close() }))(inProcessMuxRunner(env, () => {}, { first: () => 1e9, next: () => null, run: async () => false }))
      : make(env)
    const s2 = it2.stub(k2)
    await s2.schedule(job(k2))
    await s2.claim()
    await s2.release(true)
    t.mock.timers.tick(MUX_REFUSED_PAUSE_MS - 1)
    assert.equal(await s2.claim(), 'paused')
    t.mock.timers.tick(1)
    assert.equal(await s2.standing(), 'free')
    assert.equal(await s2.claim(), true)
    it2.close()
  })

  test(`THE ALARM ON ${name}: requests join it while it muxes, its refusal starts the pause again, its success ends it at once`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 })
    let answer
    const d = deployment(() => new Promise(r => { answer = r }))
    const it = make(d.env)
    const k = 'mux/yt:alarm-aaa01/0'
    const s = it.stub(k)
    await s.schedule({ key: k, slotKey: 'yt:alarm-aaa01', source: { page: page('alarm-aaa01') } })
    await s.claim()
    await s.release(true)
    await it.fire(t, k, MUX_FIRST_ATTEMPT_MS)
    assert.equal(d.say.calls.length, 1, 'the alarm is not a request: the pause does not stop it')
    assert.equal(await s.claim(), false, 'and while it muxes a request waits for its bytes')
    assert.equal(await s.standing(), 'busy')
    // Past the claim's own lifetime, which is far shorter than a mux in an alarm may run.
    t.mock.timers.tick(60_000)
    assert.equal(await s.claim(), false)

    answer(refusal()); await flush()
    assert.equal(d.say.calls.length, 1, 'a refusal a minute late gets no second try (MUX_RETRY_WITHIN_MS)')
    assert.equal(await s.claim(), 'paused', 'refused again, so paused again')
    t.mock.timers.tick(MUX_REFUSED_PAUSE_MS - 1)
    assert.equal(await s.standing(), 'paused')
    t.mock.timers.tick(1)
    assert.equal(await s.standing(), 'free', 'well before the alarm\'s next turn')

    await it.fire(t, k, MUX_RETRY_MS[0] - MUX_REFUSED_PAUSE_MS)
    assert.equal(d.say.calls.length, 2)
    // Every render arms the alarm, and while it runs there is none armed, so this arms another. The job that is
    // about to finish must still take the pause with it.
    await s.schedule({ key: k, slotKey: 'yt:alarm-aaa01', source: { page: page('alarm-aaa01') } })
    answer(video()); await flush()
    assert.equal(d.env.MEDIA_CACHE.store.has(k), true)
    assert.equal(await s.standing(), 'free', 'its success leaves nothing behind')
    assert.equal(await s.claim(), true)
    it.close()
  })
}

test('BESIDE THE ALARM, A VIDEO THAT WAS NEVER REFUSED IS HANDLED AS BEFORE', async () => {
  const d = deployment(() => new Promise(() => {}))
  const o = d.object('never-aaa01')
  await o.runner.schedule({ key: d.key('never-aaa01'), slotKey: 'yt:never-aaa01', source: { page: page('never-aaa01') } })
  void o.fire()
  await flush()
  assert.equal(await o.runner.claim(), true)
})

test('THE PAUSE OUTLASTS THE ALARM\'S FIRST STEP AND NOT ITS SECOND, so the paste\'s refusal is followed by the alarm and then by whoever still asks', () => {
  // REWRITTEN TWICE on 2026-12-25 after review. At 155 s it outlasted the 2 minute step too, and an open tab waited
  // twice as long for a video YouTube would have given it. At 30 s it ended just before the alarm's first try.
  assert.equal(MUX_REFUSED_PAUSE_MS, 45_000)
  assert.ok(MUX_REFUSED_PAUSE_MS > MUX_FIRST_ATTEMPT_MS && MUX_REFUSED_PAUSE_MS * 2 < MUX_RETRY_MS[0])
  // A clock that went backwards is no reason to refuse a video for longer than that.
  const at = 1_800_000_000_000
  const asked = refusedAt => claimAnswer({ claimedAt: undefined, refusedAt, alarmRunning: false }, at)
  assert.deepEqual([at, at - 44_999, at - 45_000, at + 1, at + 9_000_000].map(asked), ['paused', 'paused', true, true, true])
})

test('ONLY A RELEASE SAYS A MUX IS OVER: a claim that merely ran out ends nobody\'s wait, until no mux could still be running', () => {
  const at = 1_800_000_000_000
  const who = (claimAge, refusedAge, alarmRunning = false) =>
    standingOf({ claimedAt: claimAge === null ? undefined : at - claimAge, refusedAt: refusedAge === null ? undefined : at - refusedAge, alarmRunning }, at)
  assert.deepEqual([
    who(null, null), who(null, 1000), who(0, null), who(MUX_CLAIM_TTL_MS - 1, 1000),
    who(MUX_CLAIM_TTL_MS, null), who(MUX_CLAIM_TTL_MS, 1000), who(MUX_PAGE_WALL_MS - 1, null),
    who(MUX_PAGE_WALL_MS, null), who(MUX_PAGE_WALL_MS, 1000), who(-1000, null), who(null, null, true), who(MUX_CLAIM_TTL_MS, 1000, true),
  ], ['free', 'paused', 'busy', 'busy', 'lapsed', 'lapsed', 'lapsed', 'free', 'paused', 'free', 'busy', 'busy'])
})

test('ONLY YOUTUBE IS EVER PAUSED, whatever another platform\'s error says', async () => {
  const d = deployment(refusal, { ...JAR, IG_ACCOUNTS: JAR.YT_ACCOUNTS })
  const k = 'mux/ig:p:Fixture03X2/0'
  const o = d.env.MUX_RUNNER.at(k)
  await o.runner.schedule({ key: k, slotKey: 'ig:p:Fixture03X2', source: { page: 'https://www.instagram.com/p/Fixture03X2/' } })
  await o.fire()
  assert.equal(d.say.calls.length, 1)
  assert.equal('cookies' in d.say.calls[0], true, 'the one other platform whose mux carries a jar')
  assert.equal(await o.runner.standing(), 'free')
})

test('A REFUSAL THAT COMES IN WHILE THE ALARM IS MUXING IS KEPT, although no alarm is armed at that moment', async () => {
  let answer
  const d = deployment(() => new Promise(r => { answer = r }))
  const o = d.object('beside-aa01')
  await o.runner.schedule({ key: d.key('beside-aa01'), slotKey: 'yt:beside-aa01', source: { page: page('beside-aa01') } })
  const done = o.fire()
  await flush()
  assert.equal(await o.runner.claim(), true, 'never refused, so a request may still mux beside the alarm')
  await o.runner.release(true)
  answer(fails('ERROR: [youtube] x: Private video')())
  await done
  assert.equal(await o.runner.standing(), 'paused')
})

// ── What a reader gets.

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

for (const [name, nodeRunner] of [['the Durable Object', false], ['the Node adapter', true]]) {
  test(`THE ALARM NEVER WAITS FOR A REQUEST THAT IS WAITING FOR IT: they share an isolate on ${name}`, async () => {
    // The alarm says it is running, then asks oEmbed. A request that comes in between loses the claim to it and
    // waits for its bytes in this isolate's in-flight map, where the alarm looks next. When it joined what it
    // found there, both sat for 25 s and the attempt ended with no container call.
    const id = nodeRunner ? 'eachoth-a02' : 'eachoth-a01'
    const d = deployment(refusal)
    // The Node runner fires its own alarm, by a timer; `track` is where it says so.
    const byTimer = !nodeRunner ? null : new Promise(r => {
      d.env.MUX_RUNNER = inProcessMuxRunner(d.env, p => r({ done: p }), {
        first: () => 1000, next: () => null, run: (env, job, report) => runMuxJob(env, job, report, true),
      })
    })
    // Its timer is unref'd, so something else has to keep the process up until it goes off.
    const fire = async () => { if (byTimer) await sleep(1100); return byTimer ?? { done: d.object(id).fire() } }
    await paste(d, id)
    assert.equal(d.say.calls.length, 2)
    d.say.answer = video
    let release
    oembedHeld = new Promise(r => { release = r })
    try {
      const { done } = await fire()
      await flush()
      const waiting = d.isolates[0](card(id), id)
      await sleep(50)
      release()
      await done
      assert.equal(d.say.calls.length, 3, 'the alarm reached the container')
      const { res, ms } = await waiting
      assert.equal((await res.json()).media[0].kind, 'video', 'and the request got what it made')
      assert.ok(ms < 3000, `${Math.round(ms)} ms`)
      assert.equal(d.say.calls.length, 3)
    } finally {
      release()
      oembedHeld = null
    }
  })
}

test('BESIDE A RUNNING MUX THE NODE ALARM WAITS, AND THE DURABLE OBJECT\'S DOES NOT, because only there can it be cut', async () => {
  // REWRITTEN 2026-12-25 after review: both used to wait. See the acceptance test below for what that cost.
  for (const [id, node, calls] of [['besides-a01', false, 2], ['besides-a02', true, 1]]) {
    const answers = []
    const d = deployment(() => new Promise(r => { answers.push(r) }))
    const fired = !node ? null : new Promise(r => {
      d.env.MUX_RUNNER = inProcessMuxRunner(d.env, p => r({ done: p }), {
        first: () => 300, next: () => null, run: (env, job, report) => runMuxJob(env, job, report, true),
      })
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
    const d = deployment(() => new Promise(r => { answers.push(r) }))
    const drawing = d.isolates[0](card(id), id)
    await sleep(50)
    const job = runMuxJob(d.env, { key: d.key(id), slotKey: `yt:${id}`, source: { page: page(id) } }, {}, true)
    await sleep(50)
    answers[0](end())
    await sleep(50)
    assert.equal(d.say.calls.length, 2, id)
    answers[1](video())
    assert.equal(await job, true, id)
    await drawing
  }
})

test('AN ENTRY IS ONLY EVER REMOVED BY ITS OWN MUX, or a request beside the alarm would start a third one', async () => {
  const answers = []
  const d = deployment(() => new Promise(r => { answers.push(r) }))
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
    assert.equal(await d.object(id).runner.standing(), 'paused', `case ${i}`)
  }
  const works = deployment(refusal)
  works.say.answer = () => (works.say.calls.length % 2 ? refusal() : video())
  await paste(works, 'mixedf-aa09')
  assert.equal(works.env.MEDIA_CACHE.store.has(works.key('mixedf-aa09')), true)
  assert.equal(await works.object('mixedf-aa09').runner.standing(), 'free')
})

test('A REFUSAL TOO SLOW FOR A SECOND TRY PAUSES TOO, or each slow one would be asked for again by the next poll', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const d = deployment(() => { t.mock.timers.tick(MUX_RETRY_WITHIN_MS + 1000); return refusal() })
  await paste(d, 'slowre-aa01')
  assert.equal(d.say.calls.length, 1)
  await paste(d, 'slowre-aa01', 1)
  assert.equal(d.say.calls.length, 1)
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
  // Nor when the runner cannot say whether an older mux is still going: a mux of this render's own would be `busy`.
  const unsure = deployment(refusal, { ...JAR, YT_PROMISE: 'on', MUX_RUNNER: { getByName: () => ({
    async schedule() {}, async claim() { return 'paused' }, async release() {}, async standing() { return 'lapsed' },
  }) } })
  const { res } = await unsure.isolates[0](activity('promis-aa02'), 'promis-aa02')
  assert.equal((await res.json()).media_attachments[0].type, 'image')
})

test('THE PAUSE IS STORED BEFORE THE DISPATCH IS OVER, so the runtime cannot end it with the message unsent', async () => {
  let stored = false
  const runner = { getByName: () => ({
    async schedule() {}, async claim() { return true }, async standing() { return 'free' },
    async release(refused) { await sleep(60); stored = refused },
  }) }
  await paste(deployment(refusal, { ...JAR, MUX_RUNNER: runner }), 'stored-aa01')
  assert.equal(stored, true)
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
  let alarms = 0
  const out = { during: null, storedAt: null, overlaps: [], env: d.env }
  const ask = async req => (await d.isolates[isolates[n++ % isolates.length]](req(id), id, make)).res
  void reader(ask, now, out).then(() => { out.during = d.say.calls.length })
  for (let tick = 0; tick < 4 * 7200; tick++) {
    for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r))
    if (out.storedAt === null && d.env.MEDIA_CACHE.store.has(d.key(id))) out.storedAt = now()
    // One alarm at a time, as Cloudflare runs them: one that comes due meanwhile waits for the other to end.
    if (o.due !== null && Date.now() >= o.due && !alarms) { alarms++; void o.fire().finally(() => { alarms-- }) }
    else if (out.during !== null && o.due === null && !alarms) break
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
    'a link viewed once a second until the alarm gives up': [60, 60],
  }
  const got = {}
  let i = 0
  for (const [what, reader] of Object.entries(READERS)) {
    const r = await replay(t, `costs-aaa0${i++}`, reader)
    got[what] = [r.during, r.total]
  }
  assert.deepEqual(got, want)
  // What the same readers cost before any of this, run through this same clock on the commit before it. One paste
  // is the only one that went up: its four dispatches can each be two tries.
  const before = {
    'a converter tab left open': 40, '/_api/v1 asked again every 5 s for 5 min': 43, '/_media asked again at once for 5 min': 29,
    '/_prep pressed 12 times in a minute': 15, 'a link viewed once a second for 10 min': 157, 'a link viewed once a second until the alarm gives up': 358,
  }
  for (const [what, was] of Object.entries(before)) assert.ok(got[what][1] < was, `${what}: ${got[what][1]} against ${was}`)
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
    const r = await replay(t, id, untilShown(pasted), { answer, cuts: true, isolates: [0] })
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
  const runner = d.env.MUX_RUNNER = inProcessMuxRunner(d.env, () => {})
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

// ── How long a reader waits, and what is counted.

test('A WAIT ENDS WHEN THE MUX IT WAS FOR FAILS, whatever it failed on, and /_media then takes its own turn', async t => {
  // It used to run to the end of the reader's budget: nine seconds for the card, for a mux over after 2.3.
  for (const [id, req, least, most] of [['holdend-a01', card, 1, 3500], ['holdend-a02', file, 2, 6500]]) {
    let took
    const r = await replay(t, id, async (ask, now) => {
      void ask(card)
      await sleep(500)
      const at = now()
      const res = await ask(req)
      if (req === file) assert.equal(res.status, 503)
      took = now() - at
    }, { answer: () => [2300, fails('ERROR: [youtube] x: Private video')] })
    assert.ok(took <= most, `${id}: ${took} ms`)
    assert.equal(r.during, least, `${id}: a card shows what it has, /_media asks the container itself`)
  }
})

test('A WAIT IS NOT CALLED OFF WHILE THE ALARM IS MUXING, for a video nobody ever recorded a refusal of', async t => {
  // A long first try, or a second try that was cut before it could report its refusal. The claim is granted beside
  // the alarm there (BESIDE THE ALARM above), so asking what a claim would be told says "nobody", at 40 s when the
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
  }, { answer: n => [n === 1 ? 3_000_000 : 6_000, video], cuts: true, isolates: [0, 1, 1, 1] })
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
  // YouTube, with the alarm coming and going beside A, refused: that starts a pause, and A is still at it.
  const youtube = await joins('lapsedyt001', file, { answer: n => (n === 1 ? [45_000, video] : [2300, refusal]) })
  assert.deepEqual([youtube.first, youtube.status], [200, 200], `B was answered at ${youtube.at} ms`)
  assert.ok(youtube.at > 9_000 + MUX_CLAIM_TTL_MS, 'past the end of the claim A made after its nine seconds')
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
  // Nobody has it: nine seconds of looking, as ever, and then its own.
  let took
  const own = await replay(t, 'patient-a02', async (ask, now) => { status = (await ask(file)).status; took = now() }, { answer: () => [2300, video] })
  assert.deepEqual([status, dispatches(own), own.during], [200, 1, 1])
  assert.ok(took >= 9000 && took <= 12_500, `${took} ms`)
})
