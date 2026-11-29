import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, liveFetchPost, metaCacheKey } from '../src/worker.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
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
  return { async match(k) { const v = m.get(k); return v ? v.clone() : undefined }, async put(k, v) { m.set(k, v.clone()) } }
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

test('A VIDEO THE JAR PLAYS IS NOT WALLED: no gated entry, no note, and still sensitive', () => {
  const ref = { p: 'yt', id: 'G0sORVBL4kM' }
  const plays = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, ageLimit: 18, jarPlays: true, description: 'the description' }, ref)
  assert.equal(plays.media[0].gated, undefined, 'the entry muxes and is served like any other video')
  assert.equal(plays.media[0].kind, 'video')
  assert.doesNotMatch(plays.text, /Sign-in required/, '"Sign-in required, so no preview here" would be false')
  assert.equal(plays.text, 'the description', 'the body is the description, as on an ordinary video')
  assert.equal(plays.sensitive, true, 'sensitive is the platform\'s label and a jar does not change it')

  // THE CONTROLS: the same fetch with any other verdict is today's card, note and gate together.
  for (const jarPlays of [undefined, false, 'true', 1, null]) {
    const walled = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, ageLimit: 18, jarPlays }, ref)
    assert.equal(walled.media[0].gated, true, `jarPlays=${String(jarPlays)}: walled`)
    assert.equal(walled.text, AGE_NOTE, `jarPlays=${String(jarPlays)}: the note`)
    assert.equal(walled.sensitive, true)
  }
  // And a verdict with no age restriction is nothing at all.
  const plain = normalizeYouTube({ ok: true, oembed: OEMBED, uploadedAt: TS, jarPlays: true }, ref)
  assert.equal(plain.media[0].gated, undefined)
  assert.equal(plain.sensitive, false)
  assert.equal(ytWalled({ ok: true, oembed: {}, ageLimit: 18, jarPlays: true }), false)
  assert.equal(ytWalled({ ok: true, oembed: {}, ageLimit: 18 }), true)
})

test('withAgeNote with jarPlays sets sensitive and adds no note, at the late seams too', () => {
  const base = { text: 'a caption', sensitive: false }
  const plays = withAgeNote(base, 18, true)
  assert.equal(plays.text, 'a caption', 'no note on a video the jar plays')
  assert.equal(plays.sensitive, true, 'but the overlay still marks it, exactly as before')
  const already = { text: 'x', sensitive: true }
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
  assert.equal(plays.sensitive, true)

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
  assert.match(plays.j.content, /\[sensitive\]/, 'the [sensitive] marker is untouched')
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
  assert.match(plays.desc, /\[sensitive\]/, 'the marker is untouched')
  assert.doesNotMatch(plays.desc, /Sign-in required/)

  const walled = await run('JARgate0022', { ...REC, jarred: true, formatSelected: false })
  assert.doesNotMatch(walled.html, /og:video/, 'the control: a measured wall keeps today\'s head')
  assert.match(walled.desc, /Sign-in required/)
})

test('/_api/v1 AND THE PREVIEW AGREE with the activity document: no note, a video, and still sensitive', async () => {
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
  assert.equal(plays.sensitive, true)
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
  assert.equal(r2.stored(metaCacheKey(ref)).jarred, undefined)
})
