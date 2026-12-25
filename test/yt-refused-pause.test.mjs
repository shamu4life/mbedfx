import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { handle, runMuxJob } from '../src/worker.ts'
import { inProcessMuxRunner } from '../adapters/node/bindings.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { MUX_FIRST_ATTEMPT_MS, MUX_REFUSED_PAUSE_MS, MUX_RETRY_MS, MUX_RETRY_WITHIN_MS } from '../src/muxpolicy.ts'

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
  return { at, getByName: key => at(key).runner }
}

/** One deployment: a container that answers from `say.answer`, one bucket, one namespace, two isolates. */
function deployment(answer, over = JAR) {
  const say = { answer, calls: [] }
  const store = new Map()
  const env = {
    AE: { rows: [], writeDataPoint(d) { this.rows.push(d) } }, ASSETS: { async fetch() { return new Response('a') } }, TRANSLATE_GOOGLE: 'off',
    MEDIA_CACHE: {
      store,
      async head(k) { const v = store.get(k); return v ? { size: v.bytes.length, uploaded: v.at } : null },
      async get(k) { const v = store.get(k); return v ? { body: new Response(v.bytes).body, size: v.bytes.length, uploaded: v.at } : null },
      async put(k, body) { store.set(k, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), at: new Date() }) },
      async delete(k) { store.delete(k) },
    },
    MEDIA_RESOLVER: { getByName: () => ({ fetch: async (_u, init) => { const b = JSON.parse(init.body); if (b.meta) return new Response('', { status: 502 }); say.calls.push(b); return say.answer(b) } }) },
    ...over,
  }
  env.MUX_RUNNER ??= objects(env)
  const caches = [new Map(), new Map()]
  const isolates = [handle, elsewhere.handle].map((serve, i) => async (req, id) => {
    const waits = []
    const m = caches[i]
    const t0 = performance.now()
    const res = await serve(req, env, { waitUntil(p) { waits.push(Promise.resolve(p).catch(() => null)) } }, {
      // Kept as text and rebuilt per read: a thousand clones of one Response is more than undici puts up with.
      cache: {
        async match(k) { const v = m.get(k); return v ? new Response(v.body, v.init) : undefined },
        async put(k, v) { const init = { status: v.status, headers: [...v.headers] }; m.set(k, { body: await v.text(), init }) },
      },
      fetchPost: async () => post(id), resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null,
    })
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
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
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
    assert.equal(await s.paused(), true)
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
    assert.equal(await s2.paused(), false)
    assert.equal(await s2.claim(), true)
    it2.close()
  })

  test(`THE ALARM ON ${name}: requests join it while it muxes, its refusal starts the pause again, its success ends it at once`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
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
    assert.equal(await s.paused(), false)
    // Past the claim's own lifetime, which is far shorter than a mux in an alarm may run.
    t.mock.timers.tick(60_000)
    assert.equal(await s.claim(), false)

    answer(refusal()); await flush()
    assert.equal(d.say.calls.length, 1, 'a refusal a minute late gets no second try (MUX_RETRY_WITHIN_MS)')
    assert.equal(await s.claim(), 'paused', 'refused again, so paused again')
    t.mock.timers.tick(MUX_RETRY_MS[0] - 1)
    assert.equal(await s.claim(), 'paused', 'right up to the alarm\'s next turn')

    await it.fire(t, k, 1)
    assert.equal(d.say.calls.length, 2)
    // Every render arms the alarm, and while it runs there is none armed, so this arms another. The job that is
    // about to finish must still take the pause with it.
    await s.schedule({ key: k, slotKey: 'yt:alarm-aaa01', source: { page: page('alarm-aaa01') } })
    answer(video()); await flush()
    assert.equal(d.env.MEDIA_CACHE.store.has(k), true)
    assert.equal(await s.paused(), false, 'its success ends the pause')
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

test('THE PAUSE OUTLASTS THE ALARM\'S TWO SHORT STEPS AND NOT ITS LONG ONE', () => {
  assert.ok(MUX_REFUSED_PAUSE_MS > MUX_RETRY_MS[0], 'or requests are back before the alarm\'s second turn')
  assert.ok(MUX_REFUSED_PAUSE_MS >= MUX_RETRY_MS[0] + 30_000, 'with room for an alarm that fires late')
  assert.ok(MUX_REFUSED_PAUSE_MS < MUX_RETRY_MS[1] / 4, 'and a busy link does not wait out the twenty minutes')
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
      d.env.MUX_RUNNER = inProcessMuxRunner(d.env, p => r({ done: p }), { first: () => 1000, next: () => null, run: runMuxJob })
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

test('THE ALARM STILL JOINS A MUX THAT IS RUNNING BESIDE IT, rather than downloading the video twice', async () => {
  let answer
  const d = deployment(() => new Promise(r => { answer = r }))
  const drawing = d.isolates[0](card('besides-a01'), 'besides-a01')
  await sleep(50)
  assert.equal(d.say.calls.length, 1)
  const done = d.object('besides-a01').fire()
  await sleep(50)
  answer(video())
  await Promise.all([drawing, done])
  assert.equal(d.say.calls.length, 1)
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
    assert.equal(await d.object(id).runner.paused(), true, `case ${i}`)
  }
  const works = deployment(refusal)
  works.say.answer = () => (works.say.calls.length % 2 ? refusal() : video())
  await paste(works, 'mixedf-aa09')
  assert.equal(works.env.MEDIA_CACHE.store.has(works.key('mixedf-aa09')), true)
  assert.equal(await works.object('mixedf-aa09').runner.paused(), false)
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
})

test('THE PAUSE IS STORED BEFORE THE DISPATCH IS OVER, so the runtime cannot end it with the message unsent', async () => {
  let stored = false
  const runner = { getByName: () => ({
    async schedule() {}, async claim() { return true }, async paused() { return false },
    async release(refused) { await sleep(60); stored = refused },
  }) }
  await paste(deployment(refusal, { ...JAR, MUX_RUNNER: runner }), 'stored-aa01')
  assert.equal(stored, true)
})

test('A RUNNER THAT CANNOT SAY, OR IS NOT THERE, PAUSES NOTHING, which is what it did before', async () => {
  const lost = () => Promise.reject(new Error('Network connection lost'))
  for (const [i, over] of [
    { MUX_RUNNER: { getByName: () => ({ async schedule() {}, claim: lost, release: lost, paused: lost }) } },
    // An object still on the previous deploy: it answers claim() with a boolean and has no paused().
    { MUX_RUNNER: { getByName: () => ({ async schedule() {}, async claim() { return true }, async release() {}, paused: lost }) } },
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
    ...JAR, YT_PROMISE: 'on', MUX_RUNNER: { getByName: () => ({ async schedule() {}, async claim() { return true }, async release() {}, paused: lost }) },
  })
  const { res } = await on.isolates[0](activity('norunn-aa09'), 'norunn-aa09')
  assert.equal((await res.json()).media_attachments[0].type, 'video')
})

// ── What one video can cost.

/**
 * ONE VIDEO, EVERY TRY REFUSED AFTER 2.3 s (the median), on a clock the test drives: requests, the container,
 * the nine-second waits and the alarm all run on it, overlapping as they would. `reader` is what somebody does;
 * its requests land in the two isolates by turns. Answers with the container tries made by the time the reader
 * stops, and with all of them once the alarm has given up. `answer(n)` is what the nth try gets.
 */
async function replay(t, id, reader, answer = refusal) {
  const T0 = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const d = deployment(() => new Promise(r => { const nth = d.say.calls.length; setTimeout(() => r(answer(nth)), 2300) }))
  const o = d.object(id)
  let n = 0
  let alarms = 0
  let during = null
  const ask = req => d.isolates[n++ % 2](req(id), id).then(r => r.res)
  void reader(ask, () => Date.now() - T0).then(() => { during = d.say.calls.length })
  for (let tick = 0; tick < 4 * 7200; tick++) {
    for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r))
    if (o.due !== null && Date.now() >= o.due) { alarms++; void o.fire().finally(() => { alarms-- }) }
    else if (during !== null && o.due === null && !alarms) break
    t.mock.timers.tick(250)
  }
  assert.ok(d.env.MEDIA_CACHE.store.size > 0, 'the alarm gave up and left its mark')
  t.mock.timers.reset()
  return [during, d.say.calls.length]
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
    'a converter tab left open': [8, 10],
    '/_api/v1 asked again every 5 s for 5 min': [6, 8],
    '/_media asked again at once for 5 min': [6, 8],
    '/_prep pressed 12 times in a minute': [4, 8],
    'a link viewed once a second for 10 min': [10, 12],
    'a link viewed once a second until the alarm gives up': [22, 22],
  }
  const got = {}
  let i = 0
  for (const [what, reader] of Object.entries(READERS)) got[what] = await replay(t, `costs-aaa0${i++}`, reader)
  assert.deepEqual(got, want)
  // The same when every second try fails some other way, as a private video's does during a wave of refusals.
  const mixed = nth => (nth % 2 ? refusal() : fails('ERROR: [youtube] x: Private video')())
  for (const what of ['a converter tab left open', '/_api/v1 asked again every 5 s for 5 min']) {
    assert.deepEqual(await replay(t, `costs-aaa${i++}`.padEnd(11, 'x'), READERS[what], mixed), want[what], what)
  }
})
