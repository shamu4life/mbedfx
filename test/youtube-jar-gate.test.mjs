import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, liveFetchPost, metaCacheKey } from '../src/worker.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { cacheUrl, postCacheKey } from '../src/cache.ts'
import { AGE_NOTE, normalizeYouTube, withAgeNote, ytWalled } from '../src/platforms/youtube/normalize.ts'

/**
 * THE JAR DECIDES THE YOUTUBE AGE GATE — measured on production 2026-11-29, before this change.
 *
 * YT_ACCOUNTS was set, and the card for yt:G0sORVBL4kM (age-restricted, embedding disabled) said
 * "🔞 Age-restricted on YouTube. Sign-in required, so no preview here." with no og:video. Through
 * production's own /_media route, `/_media/yt%3AG0sORVBL4kM/0` answered a 32-byte range request with
 * `ftyp mp42`, content-range `bytes 0-31/10740562`, and the movie header read 176.54 s with one video
 * and one sound track. So the jarred page mux (the T0 prewarm sends the jar on every yt dispatch) had
 * already played the video, and the card kept refusing it.
 *
 * THE CAUSE: normalizeYouTube gated on `age_limit > 0`, and yt-dlp sets age_limit from the video's
 * labels, logged in or not (container/server.py, _format_selected). The fix is the container's own
 * answer: `_meta_page` reports `format_selected`, the record keeps it as `formatSelected`, and an
 * age-restricted video is walled unless a JARRED record says a format was selected and a jar is still
 * configured (worker.ts ytJarPlays, normalize.ts ytWalled).
 *
 * NO NETWORK. oembed and Innertube are answered here; every other host throws.
 */
const OEMBED = {
  title: 'E-rotic - Help me Dr. Dick (original music video)',
  author_name: 'E-rotic - official',
  author_url: 'https://www.youtube.com/@e-rotic-official8316',
  thumbnail_url: 'https://i.ytimg.com/vi/G0sORVBL4kM/hqdefault.jpg',
}
/**
 * AN AGE WALL THAT CARRIES A DATE. Whether youtubei/v1/player sends a microformat beside
 * `LOGIN_REQUIRED` for an age-restricted video was NOT measured for this change; innertube.ts measured
 * the playability half only (2026-08-27). The race and persist tests below use this shape because it
 * is the one that could beat the jarred extract, and the guard has to hold if YouTube sends it.
 */
const WALLED_INNERTUBE = {
  playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' },
  microformat: { playerMicroformatRenderer: { publishDate: '2020-11-20T03:18:16-08:00' } },
}
let innertube = null
const realFetch = globalThis.fetch
globalThis.fetch = async url => {
  const u = String(url)
  if (u.includes('youtube.com/oembed')) return Response.json(OEMBED)
  if (u.includes('/youtubei/')) return innertube ? Response.json(innertube) : new Response('offline', { status: 503 })
  throw new Error(`unexpected network call in an offline test: ${u}`)
}
void realFetch

const COOKIE = '# Netscape HTTP Cookie File\n.example\tTRUE\t/\tTRUE\t0\tsid\tCOOKIE-FIXTURE\n'
const POOL = { YT_ACCOUNTS: JSON.stringify([{ label: 'yt1', cookies: COOKIE }]) }
const TS = 1605871096
/** The container's stored answer for the measured video, before the gate fields. */
const REC = { timestamp: TS, duration: 177, ageLimit: 18 }

const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const activity = ref => new Request(
  `https://mbedfx.app/users/anyone/statuses/${encodeStatusId(refKey(ref))}`, { headers: { 'user-agent': DISCORD } })

/** Every promise handed to waitUntil, so a test can wait for the writes it asserts on. */
const collectingCtx = () => {
  const work = []
  return { work, waitUntil(p) { work.push(Promise.resolve(p).catch(() => null)) }, settle: () => Promise.all(work) }
}
const fakeCache = () => {
  const m = new Map()
  return { size: () => m.size, async match(k) { const v = m.get(k); return v ? v.clone() : undefined }, async put(k, v) { m.set(k, v.clone()) } }
}
function fakeR2(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, { text: v, uploaded: new Date() }]))
  return {
    store,
    async head(k) { const v = store.get(k); return v ? { size: v.text.length } : null },
    async get(k) {
      const v = store.get(k)
      if (!v) return null
      return { uploaded: v.uploaded, size: v.text.length, body: new Response(v.text).body, async json() { return JSON.parse(v.text) } }
    },
    async put(k, body) {
      store.set(k, { text: typeof body === 'string' ? body : await new Response(body).text(), uploaded: new Date() })
    },
    async delete(k) { store.delete(k) },
    stored(k) { const v = store.get(k); return v ? JSON.parse(v.text) : undefined },
  }
}
/** Records every body; answers meta calls with `meta` after `delayMs`, and mux calls with three bytes. */
function fakeResolver(meta, delayMs = 0) {
  const bodies = []
  return {
    bodies,
    metaCalls: () => bodies.filter(b => b.meta === true),
    binding: {
      getByName: () => ({
        async fetch(_url, init) {
          const body = JSON.parse(init.body)
          bodies.push(body)
          if (body.meta === true) {
            if (delayMs) await new Promise(r => setTimeout(r, delayMs))
            return Response.json(meta)
          }
          return new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
        },
      }),
    },
  }
}
const envWith = (resolver, r2, secrets = {}) => ({
  AE: { writeDataPoint() {} },
  ASSETS: { async fetch() { return new Response('a') } },
  MEDIA_RESOLVER: resolver, MEDIA_CACHE: r2, ...secrets,
})
const fetched = ref => normalizeYouTube({ ok: true, oembed: OEMBED }, ref)

// ── The pure half: what the normalizer does with the verdict it is handed.

test('A VIDEO THE JAR PLAYS IS NOT WALLED: no gated entry, no note, and still rated adult', () => {
  const ref = { p: 'yt', id: 'G0sORVBL4kM' }
  const plays = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, ageLimit: 18, jarPlays: true, description: 'the description' }, ref)
  assert.equal(plays.media[0].gated, undefined, 'the entry muxes and is served like any other video')
  assert.equal(plays.media[0].kind, 'video')
  assert.doesNotMatch(plays.text, /Sign-in required/, '"Sign-in required, so no preview here" would be false')
  assert.equal(plays.text, 'the description', 'the body is the description, as on an ordinary video')
  // `adult` since the 2026-11-29 merge of the no-adult-blur change, which moved the 18+ rating off
  // `sensitive`: the rating is the platform's, a jar does not change it, and it labels nothing.
  assert.equal(plays.adult, true, 'the platform\'s 18+ rating, which a jar does not change')
  assert.equal(plays.sensitive, false, 'and no content warning')

  // THE CONTROLS: the same fetch with any other verdict is today's card, note and gate together.
  for (const jarPlays of [undefined, false, 'true', 1, null]) {
    const walled = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, ageLimit: 18, jarPlays }, ref)
    assert.equal(walled.media[0].gated, true, `jarPlays=${String(jarPlays)}: walled`)
    assert.equal(walled.text, AGE_NOTE, `jarPlays=${String(jarPlays)}: the note`)
    assert.equal(walled.adult, true)
    assert.equal(walled.sensitive, false)
  }
  // And a verdict with no age restriction is nothing at all.
  const plain = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, jarPlays: true }, ref)
  assert.equal(plain.media[0].gated, undefined)
  assert.equal(plain.sensitive, false)
  assert.equal(plain.adult, undefined)
  assert.equal(ytWalled({ ok: true, oembed: {}, ageLimit: 18, jarPlays: true }), false)
  assert.equal(ytWalled({ ok: true, oembed: {}, ageLimit: 18 }), true)
})

test('withAgeNote with jarPlays sets adult and adds no note, at the late seams too', () => {
  const base = { text: 'a caption', sensitive: false }
  const plays = withAgeNote(base, 18, true)
  assert.equal(plays.text, 'a caption', 'no note on a video the jar plays')
  assert.equal(plays.adult, true, 'but the overlay still rates it, exactly as the note branch does')
  assert.equal(plays.sensitive, false, 'and leaves the content-warning flag alone')
  const already = { text: 'x', sensitive: false, adult: true }
  assert.equal(withAgeNote(already, 18, true), already, 'same reference when there is nothing to change')
  assert.match(withAgeNote(base, 18, false).text, /^🔞 Age-restricted on YouTube/, 'false is today\'s note')
  assert.match(withAgeNote(base, 18, 'true').text, /^🔞 Age-restricted on YouTube/, 'only an explicit true counts')
  assert.equal(withAgeNote(base, 0, true), base, 'no age restriction, nothing to do')
})

// ── The worker half: the record, the pool and the post the platform arm builds from them.

test('THE PLATFORM ARM: a jarred record that selected a format plays, and only while a jar is configured', async () => {
  const build = async (id, record, secrets) => {
    const ref = { p: 'yt', id }
    const env = envWith(undefined, fakeR2({ [metaCacheKey(ref)]: JSON.stringify(record) }), secrets)
    return liveFetchPost(ref, env, 'discord')
  }
  const plays = await build('JARgate0001', { ...REC, jarred: true, formatSelected: true }, POOL)
  assert.equal(plays.media[0].gated, undefined, 'jarred + formatSelected + a pool: the video plays')
  assert.doesNotMatch(plays.text, /Sign-in required/)
  assert.equal(plays.adult, true)
  assert.equal(plays.sensitive, false)

  const walled = await build('JARgate0002', { ...REC, jarred: true, formatSelected: false }, POOL)
  assert.equal(walled.media[0].gated, true, 'the jar went out and nothing was selected: today\'s card')
  assert.equal(walled.text, AGE_NOTE)

  const emptied = await build('JARgate0003', { ...REC, jarred: true, formatSelected: true }, {})
  assert.equal(emptied.media[0].gated, true,
    'the same record after the pool is EMPTIED is walled: the mux would go out cookie-free and answer 503')

  /**
   * THE SELF-HOST PIN. A cookie-free extract can select a format for an age-restricted video that
   * allows embedding (the web_embedded bypass in AGE_NOTE's docstring). With no YT_ACCOUNTS that
   * video was walled before this change and must stay walled, or a deployment that never set a secret
   * would start rendering something new.
   */
  const unjarred = await build('JARgate0004', { ...REC, formatSelected: true }, {})
  assert.equal(unjarred.media[0].gated, true, 'unjarred, with a selection: walled, exactly as before')
  assert.equal(unjarred.text, AGE_NOTE)
})

test('THE ACTIVITY DOCUMENT DRAWS THE PLAYER for a jar-playable video, and the cost stays one R2 read', async () => {
  /**
   * The seam Discord renders for a post with media. Driven through the real platform arm
   * (liveFetchPost as the fetchPost dependency), so the record, the pool, normalizeYouTube, settleMux
   * and the overlays all run. The mux object is warm in R2, which is production's state for
   * G0sORVBL4kM today.
   */
  const run = async (id, record) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [metaCacheKey(ref)]: JSON.stringify(record), [`mux/${refKey(ref)}/0`]: 'MP4' })
    const res = fakeResolver({ title: 't', timestamp: TS })
    const ctx = collectingCtx()
    const j = await (await handle(activity(ref), envWith(res.binding, r2, POOL), ctx,
      { cache: fakeCache(), fetchPost: liveFetchPost, resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })).json()
    await ctx.settle()
    return { j, metaCalls: res.metaCalls().length }
  }
  const plays = await run('JARgate0005', { ...REC, jarred: true, formatSelected: true })
  assert.equal(plays.j.media_attachments[0].type, 'video', 'a player, at last')
  assert.match(plays.j.media_attachments[0].url, /\/0$/, 'at the video slot, which serves the muxed bytes')
  assert.doesNotMatch(plays.j.content, /Sign-in required/, 'and no note saying it cannot play')
  assert.doesNotMatch(plays.j.content, /\[sensitive\]/, 'and, like any 18+ card since 2026-11-29, no [sensitive] label')
  assert.equal(plays.metaCalls, 0, 'a dated, playable post asks the container nothing')

  const walled = await run('JARgate0006', { ...REC, jarred: true, formatSelected: false })
  assert.equal(walled.j.media_attachments[0].type, 'image', 'the jar went out and nothing was selected: still a picture')
  assert.match(walled.j.media_attachments[0].url, /\/poster0$/)
  assert.match(walled.j.content, /Sign-in required/)
  assert.equal(walled.metaCalls, 0,
    'a MEASURED walled record is believed: the widened youtubeMeta gate costs it an R2 read and no container call')
})

test('THE DISCORDBOT HEAD CARRIES og:video for a jar-playable video, the check named for after deploy', async () => {
  /**
   * The post-deploy check reads this head on mbedfx.app/watch?v=G0sORVBL4kM. Before the change it had
   * no og:video and an og:description ending in the note (measured 2026-11-29 with a Discordbot UA).
   */
  const run = async (id, record) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [metaCacheKey(ref)]: JSON.stringify(record), [`mux/${refKey(ref)}/0`]: 'MP4' })
    const ctx = collectingCtx()
    const req = new Request(`https://mbedfx.app/watch?v=${id}`, { headers: { 'user-agent': DISCORD } })
    const html = await (await handle(req, envWith(fakeResolver({}).binding, r2, POOL), ctx,
      { cache: fakeCache(), fetchPost: liveFetchPost, resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })).text()
    await ctx.settle()
    const desc = (html.match(/<meta property="og:description" content="([^"]*)"/) ?? [])[1] ?? ''
    return { html, desc }
  }
  const plays = await run('JARgate0021', { ...REC, jarred: true, formatSelected: true })
  assert.match(plays.html, /<meta property="og:video" content="[^"]*\/_media\/yt%3AJARgate0021\/0/, 'og:video at the mux slot')
  assert.doesNotMatch(plays.desc, /\[sensitive\]/, 'no [sensitive] label on an 18+ rating')
  assert.doesNotMatch(plays.desc, /Sign-in required/)

  const walled = await run('JARgate0022', { ...REC, jarred: true, formatSelected: false })
  assert.doesNotMatch(walled.html, /og:video/, 'the control: a measured wall keeps today\'s head')
  assert.match(walled.desc, /Sign-in required/)
})

test('/_api/v1 AND THE PREVIEW AGREE with the activity document: no note, a video, and still rated adult', async () => {
  /**
   * describeTarget is the converter preview's pipeline and the API's, and it applies withAgeNote from
   * its own read of the record. The preview is the seam nobody re-pastes to heal, so a note it added
   * on its own would be the one wrong card that never corrects itself.
   */
  const run = async (id, record) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [metaCacheKey(ref)]: JSON.stringify(record), [`mux/${refKey(ref)}/0`]: 'MP4' })
    const ctx = collectingCtx()
    const req = new Request(`https://mbedfx.app/_api/v1?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`)
    const j = await (await handle(req, envWith(fakeResolver({}).binding, r2, POOL), ctx,
      { cache: fakeCache(), fetchPost: liveFetchPost, resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })).json()
    await ctx.settle()
    return j.post
  }
  const plays = await run('JARgate0019', { ...REC, jarred: true, formatSelected: true })
  assert.doesNotMatch(plays.text, /Sign-in required/)
  assert.equal(plays.media[0].kind, 'video')
  assert.equal(plays.adult, true, 'the API publishes the rating')
  assert.equal(plays.sensitive, true, 'and folds it into `sensitive` (worker.ts contentFlags)')
  const walled = await run('JARgate0020', { ...REC, jarred: true, formatSelected: false })
  assert.match(walled.text, /Sign-in required/)
  assert.equal(walled.media[0].kind, 'image')
})

// ── Getting the verdict into R2: the container's field, the race, and the two gates in front of it.

test('THE CONTAINER\'S format_selected IS STORED AS BOTH VALUES, and an old image\'s silence as silence', async () => {
  const write = async (id, meta) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
    const res = fakeResolver(meta)
    const ctx = collectingCtx()
    const doc = await (await handle(activity(ref), envWith(res.binding, r2, POOL), ctx,
      { cache: fakeCache(), fetchPost: async () => fetched(ref), resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })).json()
    await ctx.settle()
    assert.equal(res.metaCalls()[0]?.cookies, COOKIE, `${id}: the extract went out with the jar`)
    return { ...r2.stored(metaCacheKey(ref)), content: doc.content }
  }
  const base = { title: 't', timestamp: TS, age_limit: 18, duration: 177 }
  const yes = await write('JARgate0007', { ...base, format_selected: true })
  assert.equal(yes.jarred, true)
  assert.equal(yes.formatSelected, true)
  // THE ACTIVITY OVERLAY reads the same verdict off the fresh record: the post was built before the
  // extract answered, and withAgeNote must not add the note to a video the jar has just played.
  assert.doesNotMatch(yes.content, /Sign-in required/, 'the overlay on the first paste leaves the note off')
  const no = await write('JARgate0008', { ...base, format_selected: false })
  assert.equal(no.formatSelected, false, 'false is STORED, so a walled video is believed rather than re-asked forever')
  assert.match(no.content, /Sign-in required/, 'and a walled one gets the note from the overlay, as before')
  const old = await write('JARgate0009', base)
  assert.equal('formatSelected' in old, false, 'an image without the field writes no field, which the read refuses')
  const junk = await write('JARgate0010', { ...base, format_selected: 'yes' })
  assert.equal('formatSelected' in junk, false, 'and a non-boolean is not an answer')
})

test('A COOKIE-FREE AGE WALL DOES NOT WIN THE RACE against the jarred extract while a jar is configured', async () => {
  /**
   * resolveYouTubeMeta races Innertube (~0.2 s) against the container (seconds). A walled Innertube
   * answer is one ytMetaUsable refuses with a jar configured, so if it wins it is written, refused on
   * the next read, raced again, and the jarred answer is discarded every time. The container here
   * answers 300 ms late on purpose: that is the race Innertube used to win.
   */
  const run = async (id, secrets) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
    const res = fakeResolver({ title: 't', timestamp: TS, age_limit: 18, format_selected: true }, 300)
    const ctx = collectingCtx()
    innertube = WALLED_INNERTUBE
    try {
      await handle(activity(ref), envWith(res.binding, r2, secrets), ctx,
        { cache: fakeCache(), fetchPost: async () => fetched(ref), resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })
      await ctx.settle()
    } finally { innertube = null }
    return r2.stored(metaCacheKey(ref))
  }
  const jar = await run('JARgate0011', POOL)
  assert.equal(jar.jarred, true, 'the jarred record is the one written')
  assert.equal(jar.formatSelected, true)

  // THE CONTROL: with no pool nothing is refused, so Innertube wins exactly as it did before.
  const none = await run('JARgate0012', {})
  assert.equal(none.jarred, undefined, 'no pool: the fast cookie-free answer still wins')
  assert.equal(none.ageLimit, 18)
})

test('A DATED, WALLED POST STILL ASKS THE JAR, once, and only on a deployment that has one', async () => {
  /**
   * youtubeMeta returns early for a post that already has a date, and Innertube dates most posts.
   * For a walled post with a jar that early return left the one question that matters unasked.
   */
  const run = async (id, secrets, seed = {}) => {
    const ref = { p: 'yt', id }
    const post = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, ageLimit: 18 }, ref)
    assert.equal(post.media[0].gated, true, 'precondition: Innertube said age-restricted, nothing measured it')
    const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4', ...seed(ref) })
    const res = fakeResolver({ title: 't', timestamp: TS, age_limit: 18, format_selected: true })
    const ctx = collectingCtx()
    await handle(activity(ref), envWith(res.binding, r2, secrets), ctx,
      { cache: fakeCache(), fetchPost: async () => post, resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })
    await ctx.settle()
    return { calls: res.metaCalls().length, stored: r2.stored(metaCacheKey(ref)) }
  }
  const noSeed = () => ({})
  const asked = await run('JARgate0013', POOL, noSeed)
  assert.equal(asked.calls, 1, 'dated and walled with a jar: the jarred extract runs')
  assert.equal(asked.stored?.formatSelected, true, 'and its verdict lands in R2 for the next build')
  assert.equal((await run('JARgate0014', {}, noSeed)).calls, 0, 'no pool: the early return is exactly what it was')
  const measured = ref => ({ [metaCacheKey(ref)]: JSON.stringify({ ...REC, jarred: true, formatSelected: false }) })
  assert.equal((await run('JARgate0015', POOL, measured)).calls, 0, 'already measured: one R2 read, no container call')
})

test('THE RENDER PATH DOES NOT PERSIST A COOKIE-FREE AGE WALL that the read would refuse', async () => {
  /**
   * `!warm` is also true while a jarred extract is in flight, so a write here could land after that
   * one and replace the record that measured the gate. With no pool the write is today's, unchanged.
   */
  const run = async (id, secrets) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2()
    const ctx = collectingCtx()
    innertube = WALLED_INNERTUBE
    try {
      await liveFetchPost(ref, envWith(undefined, r2, secrets), 'discord', undefined, ctx)
      await ctx.settle()
    } finally { innertube = null }
    return r2.stored(metaCacheKey(ref))
  }
  assert.equal(await run('JARgate0016', POOL), undefined, 'with a jar: nothing written')
  const none = await run('JARgate0017', {})
  assert.equal(none?.ageLimit, 18, 'no pool: Innertube\'s answer is persisted as before')
  assert.equal(none.timestamp, TS)
})

test('A COOKIE-FREE SELECTION IS NOT THE JAR PLAYING, even on a deployment that has a jar', async () => {
  /**
   * A MIXED POOL (one jar, one Twitter-style session pair) picks per call, so a container extract on a
   * deployment with a jar can still go out cookie-free. If that extract selects a format, the video
   * is one the web_embedded bypass reaches without a login, and the rule is the self-host one: walled,
   * because only a jarred selection lifts the gate. The record reaches the activity overlay straight
   * from the container here, past ytMetaUsable, so this is the case the `jarred` term in ytJarPlays
   * exists for. Math.random is pinned so the pick lands on the entry with no jar.
   */
  const ref = { p: 'yt', id: 'JARgate0018' }
  const mixed = { YT_ACCOUNTS: JSON.stringify([{ label: 'jar', cookies: COOKIE }, { label: 'pair', auth_token: 'AUTH-FIXTURE', ct0: 'CT0-FIXTURE' }]) }
  const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
  const res = fakeResolver({ title: 't', timestamp: TS, age_limit: 18, format_selected: true })
  const ctx = collectingCtx()
  const realRandom = Math.random
  Math.random = () => 0.99
  let j
  try {
    j = await (await handle(activity(ref), envWith(res.binding, r2, mixed), ctx,
      { cache: fakeCache(), fetchPost: async () => fetched(ref), resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })).json()
    await ctx.settle()
  } finally { Math.random = realRandom }
  assert.equal('cookies' in res.metaCalls()[0], false, 'precondition: this extract carried no jar')
  assert.match(j.content, /Sign-in required/, 'an unjarred selection does not take the note off')
  // REWRITTEN 2026-11-29 (review): this asserted a stored record with no `jarred`. That record's gate
  // is still open while a jar is configured, so it is no longer written at all (ytPersistable), and
  // the next view asks again, likely with the jar.
  assert.equal(r2.stored(metaCacheKey(ref)), undefined, 'an open-gate answer is not stored')
})

// ── Review of 2026-11-29: a pending jar verdict must not cost the card what it already knows, and a
// wall nobody has measured is provisional. Each reproduced offline against the real handle().

/** A resolver whose meta calls wait until the test releases them, so a "slow" container is exact. */
function heldResolver(meta) {
  const held = []
  const bodies = []
  return {
    bodies,
    metaCalls: () => bodies.filter(b => b.meta === true),
    release: () => { for (const r of held.splice(0)) r(Response.json(meta)) },
    binding: {
      getByName: () => ({
        async fetch(_url, init) {
          const body = JSON.parse(init.body)
          bodies.push(body)
          if (body.meta === true) return new Promise(r => held.push(r))
          return new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
        },
      }),
    },
  }
}
const apiFor = id => new Request(`https://mbedfx.app/_api/v1?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`)
const depsWith = (cache, fetchPost) =>
  ({ cache, fetchPost, resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null })

test('A SLOW JARRED EXTRACT COSTS THE CARD NOTHING IT ALREADY KNEW: the overlay is Innertube\'s, the record is the jar\'s', async () => {
  /**
   * THE BLOCKER the review measured with a 5 s container: the activity document took 4040 ms and came
   * back with no date, no 🔞 note and no [sensitive] marker, and /_api/v1 cached `sensitive: false,
   * createdAt: null` for 900 s, where main answered in under 40 ms with all three. A cold g18 instance
   * and a ~5.7 s extraction make that the normal case at deploy. The container here does not answer at
   * all until released, which is the same race with no clock to tune.
   */
  const ref = { p: 'yt', id: 'JARslow0001' }
  const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
  const res = heldResolver({ title: 't', timestamp: TS, age_limit: 18, duration: 177, format_selected: true })
  const env = envWith(res.binding, r2, POOL)
  const ctx = collectingCtx()
  innertube = WALLED_INNERTUBE
  try {
    // The render's own Innertube call is not what this is about, so the post is built bare, as when
    // that call was refused, and only youtubeMeta's leg answers.
    const t0 = Date.now()
    const j = await (await handle(activity(ref), env, ctx, depsWith(fakeCache(), async () => fetched(ref)))).json()
    const activityMs = Date.now() - t0
    assert.ok(activityMs < 2000, `the activity document does not wait for the jar (${activityMs} ms)`)
    assert.match(j.content, /Sign-in required/, 'the note, from the cookie-free label')
    assert.doesNotMatch(j.content, /\[sensitive\]/, 'no label on the 18+ rating (that changed the same day)')
    assert.ok(j.created_at, 'and the date')
    assert.equal(res.metaCalls().length, 1, 'the jarred extract is running behind it')

    // A SECOND RENDER JOINS THE SAME EXTRACT (metaOnce) and gets the same overlay, not the deadline.
    const t1 = Date.now()
    const api = await handle(apiFor(ref.id), env, ctx, depsWith(fakeCache(), async () => fetched(ref)))
    const aj = await api.json()
    const apiMs = Date.now() - t1
    assert.ok(apiMs < 2000, `a joining render takes the overlay too (${apiMs} ms)`)
    assert.equal(aj.post.adult, true, 'the rating, known from the cookie-free label')
    assert.equal(aj.post.sensitive, true)
    assert.ok(aj.post.createdAt, 'createdAt is known, not null')
    assert.match(aj.post.text, /Sign-in required/)
    assert.equal(aj.pending, true, 'and the answer says it is provisional')
    assert.equal(api.headers.get('cache-control'), 'no-store', 'so nothing caches the provisional wall')
    assert.equal(res.metaCalls().length, 1, 'joined, not dispatched again')
    assert.equal(r2.stored(metaCacheKey(ref)), undefined, 'nothing is stored before the jar answers')
  } finally { innertube = null }

  res.release()
  await ctx.settle()
  const rec = r2.stored(metaCacheKey(ref))
  assert.equal(rec.jarred, true, 'the jar\'s answer is the record that is kept')
  assert.equal(rec.formatSelected, true)
})

test('A STORED RECORD WITH AN OPEN GATE IS OVERLAID AT ONCE, and the jar is asked behind the response', async () => {
  /**
   * Finding 4 of the review, on the activity seam: the record's date, description and label were good
   * and only its gate was in doubt, so the render overlays them now instead of waiting on the jar.
   */
  const ref = { p: 'yt', id: 'JARslow0002' }
  const r2 = fakeR2({ [metaCacheKey(ref)]: JSON.stringify({ ...REC, jarred: true }), [`mux/${refKey(ref)}/0`]: 'MP4' })
  const res = heldResolver({ title: 't', timestamp: TS, age_limit: 18, duration: 177, format_selected: true })
  const ctx = collectingCtx()
  const t0 = Date.now()
  const j = await (await handle(activity(ref), envWith(res.binding, r2, POOL), ctx, depsWith(fakeCache(), async () => fetched(ref)))).json()
  assert.ok(Date.now() - t0 < 2000, 'no wait on the held container')
  assert.ok(j.created_at, 'the record\'s date')
  assert.match(j.content, /Sign-in required/, 'and its label, still walled: the gate is unmeasured')
  assert.equal(res.metaCalls().length, 1, 'the open gate sent the jar')
  res.release()
  await ctx.settle()
  assert.equal(r2.stored(metaCacheKey(ref)).formatSelected, true, 'and its verdict replaced the record')
})

test('A WALL THE JAR HAS NOT MEASURED IS PROVISIONAL: uncached, so the paste after the verdict plays', async () => {
  /**
   * Finding 2 of the review. The first paste is built before the jarred extract answers, from
   * Innertube's cookie-free label, so it is walled; that much cannot be helped on paste one. What can:
   * the walled Post went into the post cache and its card into the response cache for 900 s each, so
   * paste two showed the note too although the record already said the jar plays. The Post here is
   * built by the real platform arm with Innertube answering the age wall, the case the
   * container-write test above (built bare) does not cover.
   */
  const ref = { p: 'yt', id: 'JARcold0001' }
  const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
  const res = fakeResolver({ title: 't', timestamp: TS, age_limit: 18, duration: 177, format_selected: true })
  const env = envWith(res.binding, r2, POOL)
  const cache = fakeCache()
  innertube = WALLED_INNERTUBE
  try {
    const ctx1 = collectingCtx()
    const j1 = await (await handle(activity(ref), env, ctx1, depsWith(cache, liveFetchPost))).json()
    await ctx1.settle()
    assert.equal(j1.media_attachments[0].type, 'image', 'paste one: walled, the verdict was not in yet')
    assert.match(j1.content, /Sign-in required/)
    assert.equal(await cache.match(cacheUrl(postCacheKey(ref))), undefined, 'and that provisional Post was not cached')
    assert.equal(r2.stored(metaCacheKey(ref))?.formatSelected, true, 'while the jar\'s verdict landed in R2')

    const ctx2 = collectingCtx()
    const j2 = await (await handle(activity(ref), env, ctx2, depsWith(cache, liveFetchPost))).json()
    await ctx2.settle()
    assert.equal(j2.media_attachments[0].type, 'video', 'paste two plays')
    assert.doesNotMatch(j2.content, /Sign-in required/)

    // The head and /_api/v1 on cold ids: neither caches the provisional wall.
    const ref2 = { p: 'yt', id: 'JARcold0002' }
    const env2 = envWith(fakeResolver({ title: 't', timestamp: TS, age_limit: 18, format_selected: true }).binding,
      fakeR2({ [`mux/${refKey(ref2)}/0`]: 'MP4' }), POOL)
    const headCache = fakeCache()
    const ctx3 = collectingCtx()
    const html = await (await handle(new Request(`https://mbedfx.app/watch?v=${ref2.id}`, { headers: { 'user-agent': DISCORD } }),
      env2, ctx3, depsWith(headCache, liveFetchPost))).text()
    await ctx3.settle()
    assert.match(html, /Sign-in required/)
    assert.equal(headCache.size(), 0, 'the head caches neither the Post nor the response')
    const ref3 = { p: 'yt', id: 'JARcold0003' }
    const api = await handle(apiFor(ref3.id), envWith(fakeResolver({ title: 't', timestamp: TS, age_limit: 18, format_selected: true }).binding,
      fakeR2({ [`mux/${refKey(ref3)}/0`]: 'MP4' }), POOL), collectingCtx(), depsWith(fakeCache(), liveFetchPost))
    assert.equal(api.headers.get('cache-control'), 'no-store', '/_api/v1 does not cache it either')
    assert.equal((await api.json()).pending, true)
  } finally { innertube = null }

  // THE CONTROL: a MEASURED wall is a final answer and caches exactly as before.
  const ref4 = { p: 'yt', id: 'JARcold0004' }
  const api4 = await handle(apiFor(ref4.id), envWith(fakeResolver({}).binding,
    fakeR2({ [metaCacheKey(ref4)]: JSON.stringify({ ...REC, jarred: true, formatSelected: false }), [`mux/${refKey(ref4)}/0`]: 'MP4' }), POOL),
    collectingCtx(), depsWith(fakeCache(), liveFetchPost))
  assert.match(api4.headers.get('cache-control'), /max-age=/, 'a measured wall caches')
  assert.equal((await api4.json()).pending, false)
})

test('A COOKIE-FREE ANSWER THE CONTAINER COULD NOT BEAT IS RETURNED BUT NOT STORED while a jar is configured', async () => {
  /**
   * Finding 5 of the review: metaWork stored resolveYouTubeMeta's fallback, an Innertube wall the next
   * read would reopen anyway, and that write could land after another isolate's jarred one and replace
   * it. The container here fails outright, so the fallback is the result.
   */
  const run = async (id, secrets) => {
    const ref = { p: 'yt', id }
    const r2 = fakeR2({ [`mux/${refKey(ref)}/0`]: 'MP4' })
    const binding = { getByName: () => ({ async fetch(_u, init) {
      if (JSON.parse(init.body).meta === true) return new Response('{"error":"meta failed"}', { status: 502 })
      return new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
    } }) }
    const ctx = collectingCtx()
    innertube = WALLED_INNERTUBE
    let j
    try {
      j = await (await handle(activity(ref), envWith(binding, r2, secrets), ctx, depsWith(fakeCache(), async () => fetched(ref)))).json()
      await ctx.settle()
    } finally { innertube = null }
    return { j, rec: r2.stored(metaCacheKey(ref)) }
  }
  const jar = await run('JARfall0001', POOL)
  assert.match(jar.j.content, /Sign-in required/, 'the render still gets the cookie-free facts')
  assert.equal(jar.rec, undefined, 'but they are not written while a jar could still answer')
  const none = await run('JARfall0002', {})
  assert.equal(none.rec?.ageLimit, 18, 'the control: with no pool the answer is stored, as before')
})

test('A JAR-PLAYABLE 18+ VIDEO IS UNLABELLED ON BOTH DISCORD DOCUMENTS and rated adult in the API', async () => {
  /**
   * Where this branch meets the no-adult-blur decision (main, 2026-11-29): an 18+ rating labels no card,
   * and the jar only decides whether the video plays. So the head Discord reads and the activity
   * document both carry the video and no [sensitive] label, while /_api/v1 still publishes `adult: true`
   * (and the `sensitive` it folds that into). One record, the three surfaces a reader can see.
   */
  const ref = { p: 'yt', id: 'JARadult001' }
  const seed = () => fakeR2({ [metaCacheKey(ref)]: JSON.stringify({ ...REC, jarred: true, formatSelected: true }), [`mux/${refKey(ref)}/0`]: 'MP4' })
  const env = () => envWith(fakeResolver({}).binding, seed(), POOL)
  const html = await (await handle(new Request(`https://mbedfx.app/watch?v=${ref.id}`, { headers: { 'user-agent': DISCORD } }),
    env(), collectingCtx(), depsWith(fakeCache(), liveFetchPost))).text()
  assert.match(html, /og:video/, 'the head plays')
  assert.doesNotMatch(html, /\[sensitive\]/, 'and labels nothing')
  const j = await (await handle(activity(ref), env(), collectingCtx(), depsWith(fakeCache(), liveFetchPost))).json()
  assert.equal(j.media_attachments[0].type, 'video', 'the activity document plays')
  assert.doesNotMatch(j.content, /\[sensitive\]/, 'and labels nothing')
  assert.notEqual(j.sensitive, true, 'and asks Discord for no blur')
  const api = await (await handle(apiFor(ref.id), env(), collectingCtx(), depsWith(fakeCache(), liveFetchPost))).json()
  assert.equal(api.post.adult, true, 'the API still says what the platform rated it')
})
