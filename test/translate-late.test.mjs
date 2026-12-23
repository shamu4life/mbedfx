import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handle, XLATE_MAX_WAIT_MS } from '../src/worker.ts'
import { DECLINED, detectLanguage, translateBest, translateToEnglish } from '../src/translate.ts'

/**
 * THE FIRST PASTE OF A POST GOOGLE REFUSES TO TRANSLATE.
 *
 * MEASURED ON PRODUCTION, four weeks to 2026-12-23, from Cloudflare's record of the Worker's own calls.
 * Google refused 420 of 1347 first asks with a 302, and the model behind it answered a median of 13 s
 * after the first ask, because it reasoned before it replied. The head and the activity document each gave
 * up after 1500 ms, and each had started the work from zero. So a refused post went out untranslated on the
 * paste that asked for it, and Discord never redraws a message it has already drawn.
 *
 * What these pin: the model is told not to reason; a refusal is taken as one and not asked about again; the
 * document picks up the answer the head started; a model that fails fast does not pin the untranslated
 * card; and the counters can tell those cases apart.
 *
 * Every test has its own post id: the post cache and the in-flight maps are keyed by it.
 */

const JA = '今夜はラテちゃんお昼寝サービス動画 需要があれば今度ノーカット版もどこかで'
const EN = 'Tonight, a Latte-chan nap service video'
const ES = 'Hoy hace muy buen tiempo para pasear por la ciudad'
const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const get = url => new Request(url, { headers: { 'user-agent': DISCORD } })
const head = id => get(`https://mbedfx.app/mission_shige/status/${id}`)

function trackingCtx() {
  const pending = []
  return { ctx: { waitUntil(p) { pending.push(p) } }, settle: () => Promise.allSettled(pending) }
}

/** Keeps the text and builds a Response per read: a stored Response cloned on every read ran out on the third. */
const fakeCache = () => {
  const m = new Map()
  const url = k => (typeof k === 'string' ? k : k.url)
  return {
    async match(k) { const r = m.get(url(k)); return r && new Response(r.body, r.init) },
    async put(k, v) { m.set(url(k), { body: await v.text(), init: { status: v.status, headers: [...v.headers] } }) },
  }
}

function fakeR2() {
  const store = new Map()
  const r2 = {
    store,
    reads: 0,
    async head(k) { const v = store.get(k); return v ? { size: v.length } : null },
    async get(k) {
      if (k.startsWith('xlate/')) r2.reads++
      const v = store.get(k)
      return v ? { body: new Response(v).body, size: v.length, uploaded: new Date(), async json() { return JSON.parse(v) } } : null
    },
    async put(k, body) { store.set(k, typeof body === 'string' ? body : new TextDecoder().decode(body)) },
  }
  return r2
}

/** `rows` are [outcome, blob4] pairs, for the translate outcomes only. */
function setup(run, { text = JA, r2 = fakeR2() } = {}) {
  const points = []
  return {
    r2,
    rows: () => points.map(p => [p.blobs[1], p.blobs[3]]).filter(([o]) => o.startsWith('translate')),
    env: {
      AE: { writeDataPoint(p) { points.push(p) } },
      ASSETS: { async fetch() { return new Response('a') } },
      MEDIA_CACHE: r2,
      AI: { run },
      // Off here so these are about the model, the race and R2. The Google half has fetch stubbed, below.
      TRANSLATE_GOOGLE: 'off',
    },
    deps: {
      cache: fakeCache(),
      fetchPost: async ref => ({
        ref, canonical: `https://twitter.com/mission_shige/status/${ref.id}`,
        author: { name: '出越 茂毅', handle: 'mission_shige', url: 'https://twitter.com/mission_shige' },
        text, createdAt: new Date('2026-07-29T00:00:00Z'), counts: {}, sensitive: false, media: [],
      }),
      resolveShortlink: async () => ({ kind: 'unresolved' }),
      resolveRedditShare: async () => null,
    },
  }
}

const docUrl = html => html.match(/activity\+json" href="([^"]+)"/)[1]

async function keyFor(text, source = 'ja') {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return `xlate/x3/${source}/${[...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')}.json`
}

const never = () => new Promise(() => {})

async function withFetch(impl, fn) {
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return impl(seen.length, String(url), init) }
  try { return await fn(seen) } finally { globalThis.fetch = real }
}
/** What Google sends this Worker instead of a translation: its "unusual traffic" page, by redirect. */
const refusal = () => new Response(null, { status: 302, headers: { location: 'https://www.google.com/sorry/index' } })

/* ---- the model ---- */

test('THE MODEL IS TOLD NOT TO REASON BEFORE IT TRANSLATES', async () => {
  // Gemma 4 reasons by default on Workers AI. At ~20 ms a token that put the answer 13 s out, and one call
  // in five spent its whole token cap reasoning and answered with nothing at all.
  let sent
  await translateToEnglish({ run: async (_m, i) => { sent = i; return { response: EN } } }, JA, 'ja')
  assert.deepEqual(sent.chat_template_kwargs, { enable_thinking: false })
})

test('NOR BEFORE IT NAMES A LANGUAGE', async () => {
  // The same model with its own token cap (300), asked first on every Latin-script post Google refuses, so
  // its time is added in front of the translation's.
  let sent
  await detectLanguage({ run: async (_m, i) => { sent = i; return { response: 'es' } } }, ES)
  assert.deepEqual(sent.chat_template_kwargs, { enable_thinking: false })
})

/* ---- Google's refusal ---- */

test('A REFUSAL IS NOT FOLLOWED — the 302 is the answer, and the page behind it only answers 429', async () => {
  await withFetch(refusal, async seen => {
    const got = await translateBest(JA, 'ja', { ai: { run: async () => ({ response: EN }) }, google: true })
    assert.deepEqual(got, { text: EN, via: 'ai', lang: 'ja' }, 'the model carries a refused post')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].init.redirect, 'manual')
  })
})

test('A 403, A 429 AND A 503 ARE REFUSALS TOO — it is not only the 302', async () => {
  // The redirect is what Google sends today. The rule is "not a 200", so a change of status must not bring
  // the second ask back.
  for (const status of [403, 429, 503]) {
    const answers = ['es', 'The weather is very good today']
    await withFetch(() => new Response('no', { status }), async seen => {
      const got = await translateBest(ES, 'auto', { ai: { run: async () => ({ response: answers.shift() }) }, google: true })
      assert.equal(got.via, 'ai', `${status}`)
      assert.equal(seen.length, 1, `a ${status} is not asked about again`)
    })
  }
})

test('AFTER A REFUSAL GOOGLE IS NOT ASKED AGAIN, even once the language is known', async () => {
  // On production the second ask came back empty too on 37 of 39 posts, and it sits between the language and
  // the translation, so its ~400 ms was added to every one of them.
  const answers = ['es', 'The weather is very good today']
  await withFetch(refusal, async seen => {
    const got = await translateBest(ES, 'auto', { ai: { run: async () => ({ response: answers.shift() }) }, google: true })
    assert.deepEqual(got, { text: 'The weather is very good today', via: 'ai', lang: 'es' })
    assert.equal(seen.length, 1, 'one ask, refused, and that is the end of Google for this post')
  })
})

test('GOOGLE THAT ANSWERED WITH NOTHING USABLE IS STILL ASKED AGAIN WITH THE LANGUAGE', async () => {
  // The control. A 200 is not a refusal: sl=auto returning the text unchanged says nothing about what sl=es
  // returns, and the rule above must not take the better engine away from that post.
  const impl = n => n === 1
    ? new Response(JSON.stringify([[ES, 'es']]), { status: 200 })
    : new Response(JSON.stringify(['The weather is very good today']), { status: 200 })
  await withFetch(impl, async seen => {
    const got = await translateBest(ES, 'auto', { ai: { run: async () => ({ response: 'es' }) }, google: true })
    assert.deepEqual(got, { text: 'The weather is very good today', via: 'google', lang: 'es' })
    assert.equal(new URL(seen[1].url).searchParams.get('sl'), 'es')
  })
})

test('WITH NO MODEL, WHAT GOOGLE ANSWERED IS FINAL AND WHAT IT REFUSED IS NOT', async () => {
  // The Node adapter has no Workers AI. A 200 with no translation in it will be the same next time, so a
  // card waiting on it would be rendered from scratch for ever; a refusal usually is not repeated for good.
  const none = { ai: undefined, google: true }
  await withFetch(() => new Response(JSON.stringify([JA]), { status: 200 }), async () => {
    assert.equal(await translateBest(JA, 'ja', none), DECLINED)
  })
  await withFetch(refusal, async () => { assert.equal(await translateBest(JA, 'ja', none), null) })
  await withFetch(() => { throw new Error('no route') }, async () => { assert.equal(await translateBest(JA, 'ja', none), null) })
})

/* ---- the two renders of one paste ---- */

test('A PASTE GOOGLE REFUSED: the head loses, and the document right behind it carries the head\'s answer', async () => {
  /**
   * The whole paste, in Discord's order. The model takes a little longer than the head may wait, and the
   * document's own ask never comes back, so the only way this document can be translated is by finding what
   * the HEAD started. That is the case the document used to miss: it read R2 once, before its own race.
   */
  let asks = 0
  const run = async () => { if (++asks > 1) return never(); await sleep(XLATE_MAX_WAIT_MS + 500); return { response: EN } }
  const { env, deps } = setup(run)
  delete env.TRANSLATE_GOOGLE
  const { ctx } = trackingCtx()
  await withFetch(refusal, async () => {
    const html = await (await handle(head('2130000000000000001'), env, ctx, deps)).text()
    assert.doesNotMatch(html, /Translated from/, 'the head answered inside its budget, without it')
    const doc = await (await handle(get(docUrl(html)), env, ctx, deps)).json()
    assert.match(doc.content, /Latte-chan nap service video/)
    assert.match(doc.content, /Translated from Japanese/)
    assert.equal(asks, 2, 'the document did start its own, and did not have to wait for it')
  })
})

test('A STORED "IT WAS ENGLISH" THAT LANDS MID-WAIT IS FINAL — the card is cached, not re-rendered for ever', async () => {
  const text = 'Levada de cuica boa demais amigos'
  const { env, deps, r2, rows } = setup(never, { text })
  const { ctx } = trackingCtx()
  setTimeout(async () => r2.store.set(await keyFor(text, 'auto'), JSON.stringify({ t: '', l: 'en' })), 200)
  await handle(head('2130000000000000002'), env, ctx, deps)
  assert.deepEqual(rows(), [], 'nothing was lost, so nothing is counted lost')
  await sleep(50) // the card is stored behind the response
  const before = r2.reads
  await handle(head('2130000000000000002'), env, ctx, deps)
  assert.equal(r2.reads, before, 'and the second paste came out of the response cache')
})

test('THE ANSWER IS USED WHEN IT ARRIVES, not when R2 has finished storing it', async () => {
  // Until 2026-12-23 the render waited for the write as well, so a slow bucket turned an answer that was in
  // hand into a lost race.
  const r2 = fakeR2()
  const put = r2.put
  r2.put = async (k, v) => { if (k.startsWith('xlate/')) await sleep(XLATE_MAX_WAIT_MS + 300); return put(k, v) }
  const { env, deps } = setup(async () => ({ response: EN }), { r2 })
  const { ctx, settle } = trackingCtx()
  const t0 = Date.now()
  const html = await (await handle(head('2130000000000000010'), env, ctx, deps)).text()
  assert.match(html, /Translated from Japanese/)
  assert.ok(Date.now() - t0 < 500, 'the card did not wait for the write')
  await settle()
  assert.ok(r2.store.has(await keyFor(JA)), 'and the write still finished behind it')
})

test('A RENDER WHOSE OWN CALL CAME BACK EMPTY KEEPS LOOKING for the other one\'s answer', async () => {
  // The document's own call can fail in half a second while the head's answer is a moment away.
  const { env, deps, r2, rows } = setup(async () => ({ response: '' }))
  const { ctx } = trackingCtx()
  setTimeout(async () => r2.store.set(await keyFor(JA), JSON.stringify({ t: EN, l: 'ja' })), 700)
  const html = await (await handle(head('2130000000000000011'), env, ctx, deps)).text()
  assert.match(html, /Translated from Japanese/)
  assert.deepEqual(rows(), [['translate_none', 'head']], 'the call failed, and the card did not')
})

test('WITH NO R2 A RENDER WHOSE CALL CAME BACK EMPTY ANSWERS AT ONCE — there is nowhere left to look', async () => {
  const { env, deps } = setup(async () => ({ response: '' }))
  delete env.MEDIA_CACHE
  const { ctx } = trackingCtx()
  const t0 = Date.now()
  await handle(head('2130000000000000012'), env, ctx, deps)
  assert.ok(Date.now() - t0 < 500)
})

test('IT LOOKS ABOUT FOUR TIMES A SECOND — often enough to matter, not enough to notice', async () => {
  // One read before the race, five during it, one just before the end. A longer interval misses answers
  // that landed; a shorter one spends R2 reads on every cold foreign post for nothing.
  const { env, deps, r2 } = setup(never)
  const { ctx } = trackingCtx()
  await handle(head('2130000000000000013'), env, ctx, deps)
  assert.ok(r2.reads >= 6 && r2.reads <= 8, `read R2 ${r2.reads} times in ${XLATE_MAX_WAIT_MS} ms`)
})

test('THE LAST LOOK IS JUST BEFORE THE DEADLINE, so an answer landing late in the wait still counts', async () => {
  // The looks at 250 ms intervals stop at 1250. This lands after that one.
  const { env, deps, r2 } = setup(never)
  const { ctx } = trackingCtx()
  const key = await keyFor(JA)
  const t0 = Date.now()
  setTimeout(() => r2.store.set(key, JSON.stringify({ t: EN, l: 'ja' })), XLATE_MAX_WAIT_MS - 180)
  const html = await (await handle(head('2130000000000000014'), env, ctx, deps)).text()
  assert.match(html, /Translated from Japanese/)
  assert.ok(Date.now() - t0 < XLATE_MAX_WAIT_MS + 400, 'and it is inside the budget, not added to it')
})

test('R2 FAILING MID-WAIT IS A MISSED LOOK, and the next look still finds the answer', async () => {
  const r2 = fakeR2()
  const read = r2.get
  let looks = 0
  r2.get = async k => { if (k.startsWith('xlate/') && [2, 3].includes(++looks)) throw new Error('R2 internal error'); return read(k) }
  const { env, deps } = setup(never, { r2 })
  const { ctx } = trackingCtx()
  setTimeout(async () => r2.store.set(await keyFor(JA), JSON.stringify({ t: EN, l: 'ja' })), 100)
  const res = await handle(head('2130000000000000015'), env, ctx, deps)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /Translated from Japanese/)
})

test('LOOKING AGAIN NEVER OUTLIVES THE BUDGET, and stops with it', async () => {
  const { env, deps, r2 } = setup(never)
  const { ctx } = trackingCtx()
  const t0 = Date.now()
  const res = await handle(head('2130000000000000003'), env, ctx, deps)
  const took = Date.now() - t0
  assert.equal(res.status, 200)
  assert.ok(took < XLATE_MAX_WAIT_MS + 400, `an empty bucket must not lengthen the wait (took ${took} ms)`)
  assert.ok(r2.reads > 1, 'it did look again')
  const atEnd = r2.reads
  await sleep(700)
  assert.equal(r2.reads, atEnd, 'and nothing keeps reading R2 for a response that has gone')
})

/* ---- a model that fails ---- */

test('A MODEL THAT ERRORS INSIDE THE BUDGET DOES NOT PIN THE UNTRANSLATED CARD', async () => {
  /**
   * The counterpart of "A MODEL THAT DECLINES IS FINAL" in translate-deadline.test.mjs, which still holds.
   * An error used to take 10 s or more, so it always lost the race and went uncached by accident. Now that
   * the model answers in about a second it can fail in about a second, and reading that as final would keep
   * the original in the response cache for fifteen minutes.
   */
  let asks = 0
  const run = async () => { if (++asks === 1) throw new Error('5026'); return { response: EN } }
  const { env, deps } = setup(run)
  const { ctx } = trackingCtx()
  const first = await (await handle(head('2130000000000000004'), env, ctx, deps)).text()
  assert.doesNotMatch(first, /Translated from/)
  const second = await (await handle(head('2130000000000000004'), env, ctx, deps)).text()
  assert.match(second, /Translated from Japanese/, 'the next paste asks again and gets it')
})

test('AN EMPTY ANSWER DOES NOT PIN IT EITHER — nothing came back, so the next paste asks again', async () => {
  // This read as "the model declined" and was cached. A decline is the author's own words coming back, and
  // that is still final: translate-deadline.test.mjs.
  const answers = [{ response: '' }, { result: 'a shape nobody documented' }, { response: EN }]
  const { env, deps } = setup(async () => answers.shift())
  const { ctx } = trackingCtx()
  for (const n of ['empty', 'unrecognised']) {
    const html = await (await handle(head('2130000000000000016'), env, ctx, deps)).text()
    assert.doesNotMatch(html, /Translated from/, n)
  }
  const third = await (await handle(head('2130000000000000016'), env, ctx, deps)).text()
  assert.match(third, /Translated from Japanese/)
})

test('AN ERROR WHILE THE LANGUAGE IS BEING NAMED IS AN ERROR TOO', async () => {
  // The Latin-script path asks the model twice, and either question can fail.
  const answers = [() => { throw new Error('5026') }, () => ({ response: 'es' }), () => ({ response: 'The weather is very good today' })]
  const { env, deps } = setup(async () => answers.shift()(), { text: ES })
  const { ctx } = trackingCtx()
  await handle(head('2130000000000000017'), env, ctx, deps)
  const second = await (await handle(head('2130000000000000017'), env, ctx, deps)).text()
  assert.match(second, /Translated from Spanish/)
})

test('AN ERROR ON THE ACTIVITY DOCUMENT IS COUNTED THERE, and the next fetch of it is translated', async () => {
  let fails = true
  const { env, deps, rows } = setup(async () => { if (fails) throw new Error('5026'); return { response: EN } })
  const { ctx } = trackingCtx()
  const url = docUrl(await (await handle(head('2130000000000000018'), env, ctx, deps)).text())
  const first = await (await handle(get(url), env, ctx, deps)).json()
  assert.doesNotMatch(first.content, /Translated from/)
  assert.deepEqual(rows().filter(([, seam]) => seam === 'activity'), [['translate_none', 'activity'], ['translate_pending', 'activity']])
  fails = false
  const again = await (await handle(get(url), env, ctx, deps)).json()
  assert.match(again.content, /Translated from Japanese/)
})

/* ---- what the counters say ---- */

test('A LOST RACE SAYS WHICH RENDER LOST IT — the head\'s loss is not the reader\'s', async () => {
  // One paste of a refused post wrote two identical rows, so the total could not say whether the card
  // Discord drew was translated.
  const { env, deps, rows } = setup(never)
  const { ctx } = trackingCtx()
  const html = await (await handle(head('2130000000000000005'), env, ctx, deps)).text()
  await handle(get(docUrl(html)), env, ctx, deps)
  await handle(new Request('https://mbedfx.app/_card?p=' + encodeURIComponent('/mission_shige/status/2130000000000000005')), env, ctx, deps)
  assert.deepEqual(rows(), [['translate_pending', 'head'], ['translate_pending', 'activity'], ['translate_pending', 'card']])
})

test('AN ENGINE\'S ANSWER SAYS WHICH RENDER ASKED TOO, or the two halves could not be compared', async () => {
  const { env, deps, rows } = setup(async () => ({ response: EN }))
  const { ctx } = trackingCtx()
  await handle(head('2130000000000000006'), env, ctx, deps)
  assert.deepEqual(rows(), [['translate_fallback', 'head']])
})

test('A LOST RACE THAT TURNS OUT TO BE ENGLISH IS TAKEN BACK — that card was missing nothing', async () => {
  // Google refuses English posts too, and the model needed a while to say so. In the four weeks to
  // 2026-12-23, 91 English posts were in `translate_pending` beside 127 foreign ones.
  const run = async () => { await sleep(XLATE_MAX_WAIT_MS + 200); return { response: 'en' } }
  const { env, deps, rows } = setup(run, { text: 'Levada de cuica muito boa galera' })
  const { ctx, settle } = trackingCtx()
  await handle(head('2130000000000000007'), env, ctx, deps)
  assert.deepEqual(rows(), [['translate_pending', 'head']])
  await settle()
  assert.deepEqual(rows(), [['translate_pending', 'head'], ['translate_pending_en', 'head']])
})

test('SO IS ONE WHERE THE MODEL GAVE THE AUTHOR\'S OWN WORDS BACK — there was no translation to miss', async () => {
  const run = async () => { await sleep(XLATE_MAX_WAIT_MS + 200); return { response: JA } }
  const { env, deps, rows } = setup(run)
  const { ctx, settle } = trackingCtx()
  await handle(head('2130000000000000019'), env, ctx, deps)
  await settle()
  assert.deepEqual(rows(), [['translate_pending', 'head'], ['translate_pending_en', 'head']])
})

test('ENGLISH THAT ARRIVED IN TIME IS NOT COUNTED — there is no lost race to take back', async () => {
  const { env, deps, rows } = setup(async () => ({ response: 'en' }), { text: 'Levada de cuica muito legal galera' })
  const { ctx, settle } = trackingCtx()
  await handle(head('2130000000000000008'), env, ctx, deps)
  await settle()
  assert.deepEqual(rows(), [])
})

test('NO ANSWER FROM ANY ENGINE IS COUNTED — nothing is stored, so it is not a late one', async () => {
  // 61 refused posts in four weeks had nothing stored 45 s after the ask, and looked exactly like late ones.
  // Two rows: the engine call that came back with nothing, then the card that went out without it.
  const { env, deps, rows } = setup(async () => ({ response: '' }))
  const { ctx, settle } = trackingCtx()
  await handle(head('2130000000000000009'), env, ctx, deps)
  await settle()
  assert.deepEqual(rows(), [['translate_none', 'head'], ['translate_pending', 'head']])
})
