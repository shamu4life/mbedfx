import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import worker, {
  handle, liveFetchPost, probePools, resetIgLoginForTests, resetXLoginForTests, scheduledSmoke,
} from '../src/worker.ts'
import { foldSmoke, healthSummary, lastProbes, recordSmoke, HEALTH_KEY } from '../src/health.ts'
import {
  conclusive, loginVerdict, poolsDue, poolsSet, ytVerdict,
  POOL_PROBE_EVERY_MS, POOL_PROBE_MARK, POOL_PROBES,
} from '../src/poolprobe.ts'
import { SMOKE_CHECKS } from '../src/smoke.ts'
import { route } from '../src/router.ts'
import { canonicalTweetId, resetGuestToken } from '../src/platforms/twitter/fetch.ts'
import { readableByPk } from '../src/platforms/instagram/fetch.ts'
import { evaluate, judged, planIssues, POOL_BLIND, POOL_STREAK } from '../.github/scripts/health-lib.mjs'

/**
 * THE ACCOUNT-POOL PROBE (src/poolprobe.ts): one forced logged-in read of a fixed age-gated item per pool,
 * from the scheduled run, at most every six hours, kept in the week's record and published as a `/_health`
 * row that the twice-weekly report turns into an issue. The owner asked for it on 2026-12-05, when the
 * Instagram account had been checkpointed for days and the only trace was a counter nobody reads.
 *
 * NOTHING HERE IS A CAPTURE OF A LOGGED-IN ANSWER, for the reasons test/twitter-loggedin.test.mjs and
 * test/instagram-loggedin.test.mjs give: the answers are those files' constructed ones (a real guest or
 * logged-out capture renamed to the probe item), and the YouTube answer is the container's dict shape.
 *
 * NOT ONE REAL CREDENTIAL. Every cookie, token and session value contains CANARY, and the last test
 * asserts that the word never leaves the Worker. Fetch and the container are stubbed in every test, and the
 * read's module state (bench, ceiling, memo) is reset before each, because the probe item is one fixed id.
 */

const F = new URL('./fixtures/', import.meta.url)
const load = n => readFileSync(new URL(n, F), 'utf8')
const YTDLP_QID = JSON.parse(load('twitter-ytdlp-qid-video.json'))
const BLURRED = load('twitter-guest-blurred-tombstone.json')
const REEL_ITEM = JSON.parse(load('instagram-graphql-reel.json')).data.xdt_api__v1__media__shortcode__web_info.items[0]

const X = POOL_PROBES.find(p => p.name === 'x-pool')
const IG = POOL_PROBES.find(p => p.name === 'ig-pool')
const YT = POOL_PROBES.find(p => p.name === 'yt-pool')
const X_ID = X.ref.id
const IG_CODE = IG.ref.code

// ── The credentials, all canaries.
const X_POOL = JSON.stringify([{ label: 'x-CANARY-label', auth_token: 'AUTH-CANARY-1', ct0: 'CT0-CANARY-1' }])
const igJar = sid => [
  '# Netscape HTTP Cookie File',
  `#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\t${sid}`,
  `.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tCSRF-CANARY`,
  '',
].join('\n')
const IG_POOL = JSON.stringify([{ label: 'ig-CANARY-label', cookies: igJar('SID-CANARY-1') }])
const YT_POOL = JSON.stringify([{ label: 'yt-CANARY-label', cookies: '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tYT-CANARY-1\n' }])

// ── The answers.
/** CONSTRUCTED (test/twitter-loggedin.test.mjs): the captured yt-dlp-qid video answer, renamed to the probe tweet. */
const xCard = (edit = () => {}) => {
  const j = structuredClone(YTDLP_QID)
  const r = j.data.tweetResult.result
  r.rest_id = X_ID
  r.legacy.id_str = X_ID
  r.legacy.conversation_id_str = X_ID
  edit(r)
  return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } })
}
const xDead = () => Response.json({ errors: [{ code: 32, message: 'Could not authenticate you.' }] }, { status: 401 })
const xWithheld = () => Response.json({ data: { tweetResult: { result: { __typename: 'TweetUnavailable', reason: 'NsfwViewerHasNoStatedAge' } } } })
/** CONSTRUCTED (test/instagram-loggedin.test.mjs): the captured v1 reel item under the media-info envelope. */
const igCard = (item = {}) => Response.json({ items: [{ ...REEL_ITEM, code: IG_CODE, ...item }], num_results: 1, status: 'ok' })
const igCheckpoint = () => Response.json({ message: 'checkpoint_required', checkpoint_url: 'https://www.instagram.com/challenge/CANARY/', status: 'fail' }, { status: 400 })
const html = () => new Response('<!DOCTYPE html><html><body>Something went wrong</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
const tooMany = () => new Response('{"errors":[{"code":88,"message":"Rate limit exceeded"}]}', { status: 429 })
const ytMeta = extra => ({ _type: 'video', title: 'probe', timestamp: 1605871096, duration: 177, age_limit: 18, ...extra })

const isXLogin = u => u.startsWith('https://x.com/i/api/graphql/')
const isIgLogin = u => u.startsWith('https://www.instagram.com/api/v1/media/') && u.endsWith('/info/')

/**
 * The network, stubbed. `x` and `ig` answer the logged-in reads; X's guest path answers the probe tweet with
 * its own age verdict, so an organic read reaches the logged-in read too. Anything else is a 404, and every
 * request is kept with its cookie so a test can count reads.
 */
function stubNet({ x = xCard, ig = () => igCard() } = {}) {
  resetGuestToken()
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u)
    const headers = new Headers(init.headers ?? {})
    asked.push({ url, cookie: headers.get('cookie') })
    if (isXLogin(url)) return x()
    if (isIgLogin(url)) return ig()
    if (url.includes('cdn.syndication.twimg.com')) return new Response('{"__typename":"TweetTombstone","tombstone":{}}', { status: 200 })
    if (url.includes('guest/activate.json')) return Response.json({ guest_token: 'GT-FIXTURE' })
    if (url.includes('/TweetResultByRestId')) return new Response(BLURRED, { status: 200 })
    if (url.endsWith('/cdn-cgi/trace')) return new Response('colo=IAD\n')
    return new Response('', { status: 404 })
  }
  const restore = () => { globalThis.fetch = real }
  restore.asked = asked
  restore.xReads = () => asked.filter(a => isXLogin(a.url)).length
  restore.igReads = () => asked.filter(a => isIgLogin(a.url)).length
  return restore
}

/** The container: records each body, answers a meta call with `meta` (or a status), mux calls with three bytes. */
function fakeResolver(meta, { status = 200, hang = false } = {}) {
  const bodies = []
  let release
  const held = new Promise(r => { release = r })
  return {
    bodies,
    release: () => release(),
    binding: {
      getByName: () => ({
        async fetch(_u, init) {
          const body = JSON.parse(init.body)
          bodies.push(body)
          if (hang) await held
          if (body.meta === true) return status === 200 ? Response.json(meta) : new Response('{"error":"meta failed"}', { status })
          return new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
        },
      }),
    },
  }
}

/** An R2 stand-in that records every key read and written. */
function fakeR2(seed = {}) {
  const store = new Map(Object.entries(seed))
  const gets = []
  const puts = []
  return {
    store, gets, puts,
    async get(k) {
      gets.push(k)
      const v = store.get(k)
      return v === undefined ? null : { uploaded: new Date(), async text() { return v }, async json() { return JSON.parse(v) } }
    },
    async head(k) { return store.has(k) ? { size: store.get(k).length } : null },
    async put(k, v) { puts.push(k); store.set(k, typeof v === 'string' ? v : String(v)) },
  }
}
const failingReads = () => ({ ...fakeR2(), async get() { throw new Error('R2 read failed') } })

const envWith = (extra = {}) => {
  const points = []
  return { points, AE: { writeDataPoint(p) { points.push(p.blobs) } }, ASSETS: { async fetch() { return new Response('a') } }, ...extra }
}
const deps = {
  cache: { async match() {}, async put() {} }, fetchPost: async () => null, fetchProfile: async () => null,
  resolveShortlink: async () => ({}), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
}
const ctx = { waitUntil() {}, passThroughOnException() {} }
const probe = async (env, p) => (await probePools(env, [p]))[0].verdict
const fresh = () => { resetXLoginForTests(); resetIgLoginForTests() }

// ── The items.

test('EACH PROBE ITEM ROUTES TO THE REF IT READS, and passes the read\'s own spelling check', () => {
  // A path that routes elsewhere would publish one item in /_health and probe another; a ref the read refuses
  // (a padded tweet id, a code that is not its pk's spelling) would be a probe that can never pass.
  for (const p of POOL_PROBES) {
    const r = route(new URL(p.path, 'https://mbedfx.app'))
    assert.equal(r.kind, 'post', p.path)
    assert.deepEqual(r.ref, p.ref, p.path)
  }
  assert.equal(canonicalTweetId(X_ID), true)
  assert.equal(readableByPk(IG_CODE), true)
  assert.deepEqual(POOL_PROBES.map(p => p.name).filter(n => SMOKE_CHECKS.some(c => c.name === n)), [], 'no row name is shared with a smoke check')
})

// ── Absent without a secret.

test('NO SECRET, NO ROW AND NO PROBE: a deployment without pools publishes the /_health it always did', async () => {
  // A self-hoster with no accounts must see no change and no alarm about accounts they never had. A junk
  // secret is an empty pool (parseAccounts), so it gets no row either.
  const rec = foldSmoke(null, [{ name: 'x', platform: 'x', verdict: 'ok', ms: 1 }], new Date(), 'IAD')
  const now = new Date()
  for (const env of [{}, { X_ACCOUNTS: 'not json' }, { IG_ACCOUNTS: '[]' }, { YT_ACCOUNTS: '{"cookies":"bare object"}' }]) {
    assert.deepEqual(poolsSet(env), [], JSON.stringify(env))
    assert.deepEqual(healthSummary(rec, now, poolsSet(env)), healthSummary(rec, now), JSON.stringify(env))
  }
  const r2 = fakeR2({ [HEALTH_KEY]: JSON.stringify(rec) })
  const j = await (await handle(new Request('https://mbedfx.app/_health'), envWith({ MEDIA_CACHE: r2 }), ctx, deps)).json()
  assert.deepEqual(j.checks.map(c => c.name), SMOKE_CHECKS.map(c => c.name))
  assert.ok(j.checks.every(c => !('kind' in c)), 'the smoke rows are unchanged')
  // One pool set: one row, after the smoke rows.
  const one = await (await handle(new Request('https://mbedfx.app/_health'), envWith({ MEDIA_CACHE: r2, X_ACCOUNTS: X_POOL }), ctx, deps)).json()
  assert.deepEqual(one.checks.map(c => c.name), [...SMOKE_CHECKS.map(c => c.name), 'x-pool'])
  assert.equal(one.checks.at(-1).kind, 'pool')
})

test('NO SECRET, NO PROBE: the scheduled run reads nothing for pools and spends nothing', async () => {
  const net = stubNet()
  try {
    fresh()
    const r2 = fakeR2()
    const ran = await scheduledSmoke(envWith({ MEDIA_CACHE: r2 }), ctx, deps)
    assert.deepEqual(ran.pools, [])
    assert.deepEqual(r2.gets, [], 'no pool set, so the week is not even read')
    assert.equal(net.xReads() + net.igReads(), 0)
  } finally {
    net()
  }
})

// ── Cadence.

test('CADENCE: a pool is due when never probed, then not again until six hours after the tick that probed it', () => {
  const now = Date.parse('2026-12-05T12:00:00Z')
  const iso = ms => new Date(ms).toISOString()
  assert.deepEqual(poolsDue({}, now, POOL_PROBES).map(p => p.name), ['x-pool', 'yt-pool', 'ig-pool'], 'never probed is due')
  assert.deepEqual(poolsDue({ 'x-pool': iso(now - POOL_PROBE_EVERY_MS + 1) }, now, [X]), [], 'one millisecond short of six hours')
  assert.deepEqual(poolsDue({ 'x-pool': iso(now - POOL_PROBE_EVERY_MS) }, now, [X]), [X], 'six hours to the millisecond')
  assert.deepEqual(poolsDue({ 'x-pool': iso(now - 30 * 60_000) }, now, [X, IG]), [IG], 'each pool keeps its own clock')
  assert.deepEqual(poolsDue({ 'x-pool': 'never' }, now, [X]), [X], 'a time that does not parse is corruption, and due')
  assert.deepEqual(poolsDue({ 'x-pool': iso(now + 60_000) }, now, [X]), [X], 'so is one in the future')
  assert.equal(POOL_PROBE_EVERY_MS, 6 * 3_600_000, 'the owner\'s six hours: four reads a day per pool')
})

test('AN INCONCLUSIVE PROBE STILL RESTARTS THE CLOCK, so a platform answering 429 is asked four times a day, not 48', () => {
  // The cadence keys on the attempt. Keyed on a conclusive answer, a pool that keeps answering 429 would be
  // probed on every half-hourly tick, which is the burn rate this check exists to stay far under.
  const at = new Date('2026-12-05T12:00:00Z')
  for (const verdict of ['unknown', 'capped', 'benched', 'dead', 'ok']) {
    const rec = foldSmoke(null, [], at, 'IAD', [{ name: 'x-pool', platform: 'x', verdict, ms: 1 }])
    assert.deepEqual(rec.probed['x-pool'], { at: at.toISOString(), verdict }, verdict)
    const half = at.getTime() + 30 * 60_000
    assert.deepEqual(poolsDue({ 'x-pool': rec.probed['x-pool'].at }, half, [X]), [], `${verdict}: not due on the next tick`)
  }
})

test('THE SCHEDULED RUN PROBES ONLY WHAT IS DUE, from the record, and a record that cannot be read probes nothing', async () => {
  const net = stubNet()
  try {
    fresh()
    const secrets = { X_ACCOUNTS: X_POOL, IG_ACCOUNTS: IG_POOL }
    // Probed by the tick three hours ago: neither is due.
    const recent = foldSmoke(null, [], new Date(Date.now() - 3 * 3_600_000), 'IAD',
      [{ name: 'x-pool', platform: 'x', verdict: 'ok', ms: 1 }, { name: 'ig-pool', platform: 'ig', verdict: 'dead', ms: 1 }])
    let ran = await scheduledSmoke(envWith({ ...secrets, MEDIA_CACHE: fakeR2({ [HEALTH_KEY]: JSON.stringify(recent) }) }), ctx, deps)
    assert.deepEqual(ran.pools, [])
    assert.equal(net.xReads() + net.igReads(), 0, 'nothing spent between probes')
    // A read that fails is not "never probed": a persistent R2 fault must not spend every account every tick.
    assert.equal(await lastProbes(failingReads()), null)
    ran = await scheduledSmoke(envWith({ ...secrets, MEDIA_CACHE: failingReads() }), ctx, deps)
    assert.deepEqual(ran.pools, [])
    assert.equal(net.xReads() + net.igReads(), 0, 'fail closed')
    // An absent record is the first run ever: every set pool is due, and only those.
    assert.deepEqual(await lastProbes(fakeR2()), {})
    ran = await scheduledSmoke(envWith({ ...secrets, MEDIA_CACHE: fakeR2() }), ctx, deps)
    assert.deepEqual(ran.pools.map(p => [p.name, p.verdict]), [['x-pool', 'ok'], ['ig-pool', 'ok']])
    assert.equal(net.xReads(), 1, 'one read per pool per probe')
    assert.equal(net.igReads(), 1)
  } finally {
    net()
  }
})

// ── Verdicts, per pool.

test('X: the account drawing the gated tweet with its video is ok, and each failure says what it is', async () => {
  const cases = [
    ['ok', xCard],
    ['dead', xDead],
    ['withheld', xWithheld],
    // Not the account's fault, or not provably: neither fails nor passes the row.
    ['unknown', html],
    ['unknown', tooMany],
    ['unknown', () => xCard(r => { delete r.legacy.extended_entities; delete r.legacy.entities.media })],
    ['unknown', () => { throw new TypeError('reset') }],
  ]
  for (const [want, x] of cases) {
    const net = stubNet({ x })
    try {
      fresh()
      assert.equal(await probe(envWith({ X_ACCOUNTS: X_POOL }), X), want, `${want} from ${x.name || 'a stub'}`)
      assert.equal(net.xReads(), 1, 'exactly one read')
    } finally {
      net()
    }
  }
})

test('X: an entry X cannot be shown is nojar, a fix to the secret, and nothing is sent', async () => {
  const net = stubNet()
  try {
    fresh()
    // A pool that holds an account (a cookies field) and no session pair: the row exists and says so.
    const env = envWith({ X_ACCOUNTS: JSON.stringify([{ cookies: 'COOKIE-CANARY' }, { auth_token: 'AUTH-CANARY', ct0: 'bad value; with space' }]) })
    assert.deepEqual(poolsSet(env).map(p => p.name), ['x-pool'])
    assert.equal(await probe(env, X), 'nojar')
    assert.equal(net.xReads(), 0)
  } finally {
    net()
  }
})

test('INSTAGRAM: the reel with its video is ok, a checkpoint is dead, the reel without its video is withheld', async () => {
  const cases = [
    ['ok', () => igCard()],
    ['dead', igCheckpoint],
    ['dead', () => new Response('', { status: 302, headers: { location: 'https://www.instagram.com/accounts/login/?next=x' } })],
    // The item is the reel's and its video came back without a rendition: the account's age, most likely.
    ['withheld', () => igCard({ video_versions: undefined })],
    ['unknown', html],
    ['unknown', () => Response.json({ message: 'Please wait a few minutes before you try again.', require_login: true, status: 'fail' }, { status: 429 })],
    ['unknown', () => Response.json({ message: 'Media not found or unavailable', status: 'fail' }, { status: 400 })],
  ]
  for (const [want, ig] of cases) {
    const net = stubNet({ ig })
    try {
      fresh()
      assert.equal(await probe(envWith({ IG_ACCOUNTS: IG_POOL }), IG), want, want)
      assert.equal(net.igReads(), 1)
    } finally {
      net()
    }
  }
})

test('INSTAGRAM: a jar with no sessionid is nojar, and nothing is sent', async () => {
  const net = stubNet()
  try {
    fresh()
    const env = envWith({ IG_ACCOUNTS: JSON.stringify([{ cookies: '# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tCSRF-CANARY\n' }]) })
    assert.equal(await probe(env, IG), 'nojar')
    assert.equal(net.igReads(), 0)
  } finally {
    net()
  }
})

test('YOUTUBE: a jarred extract that selected a format is ok, one that selected nothing is walled', async () => {
  const cases = [
    ['ok', fakeResolver(ytMeta({ format_selected: true }))],
    ['walled', fakeResolver(ytMeta({ format_selected: false }))],
    // An image older than the field cannot say; the container failing says nothing about the account.
    ['unknown', fakeResolver(ytMeta({}))],
    ['unknown', fakeResolver(null, { status: 502 })],
    ['unknown', fakeResolver(ytMeta({ timestamp: null, upload_date: null, format_selected: true }))],
  ]
  for (const [want, resolver] of cases) {
    fresh()
    assert.equal(await probe(envWith({ YT_ACCOUNTS: YT_POOL, MEDIA_RESOLVER: resolver.binding }), YT), want, want)
    assert.equal(resolver.bodies.length, 1)
    assert.equal(resolver.bodies[0].meta, true, 'a -J, never a mux')
    assert.equal(typeof resolver.bodies[0].cookies, 'string', 'the jar went out')
  }
  assert.equal(await probe(envWith({ YT_ACCOUNTS: YT_POOL }), YT), 'unknown', 'no container binding')
  const noJar = fakeResolver(ytMeta({ format_selected: false }))
  assert.equal(await probe(envWith({ YT_ACCOUNTS: JSON.stringify([{ auth_token: 'AUTH-CANARY' }]), MEDIA_RESOLVER: noJar.binding }), YT), 'nojar',
    'an entry with no cookies went out without a jar')
  assert.equal('cookies' in noJar.bodies[0], false)
})

test('THE YOUTUBE PROBE NEITHER READS NOR WRITES THE 30-DAY RECORD, and dispatches no mux', async () => {
  // The record decides the card for 30 days. A walled probe written there would keep the 🔞 card on the video
  // after the account was fixed, and a probe answered from it would report what the account did last month.
  const { metaCacheKey } = await import('../src/worker.ts')
  const key = metaCacheKey(YT.ref)
  const r2 = fakeR2({ [key]: JSON.stringify({ timestamp: 1605871096, ageLimit: 18, jarred: true, formatSelected: true }) })
  const resolver = fakeResolver(ytMeta({ format_selected: false }))
  assert.equal(await probe(envWith({ YT_ACCOUNTS: YT_POOL, MEDIA_RESOLVER: resolver.binding, MEDIA_CACHE: r2 }), YT), 'walled',
    'the container was asked, whatever the record says')
  assert.deepEqual(r2.gets, [], 'the record was not read')
  assert.deepEqual(r2.puts, [], 'nor written')
  assert.deepEqual(resolver.bodies.map(b => b.meta), [true], 'one -J and no mux')
})

test('A PROBE THAT HANGS IS BOUNDED, and is unknown rather than a dead account', async () => {
  const resolver = fakeResolver(ytMeta({ format_selected: true }), { hang: true })
  try {
    const started = Date.now()
    const [r] = await probePools(envWith({ YT_ACCOUNTS: YT_POOL, MEDIA_RESOLVER: resolver.binding }), [YT], 50)
    assert.equal(r.verdict, 'unknown')
    assert.ok(Date.now() - started < 2000)
  } finally {
    resolver.release()
  }
  // That the budget fits the cron's wall beside the checks is asserted with the checks' own ceiling, in
  // test/outage-smoke.test.mjs.
})

test('THE YOUTUBE PROBE MEETS THE CONTAINER\'S SHARED CAP: with it full the probe is capped, and nothing is sent', async () => {
  // SPECULATIVE_META_CAP is the limit every meta consumer meets, because four container slots are shared by
  // ten platforms. Two Dailymotion extracts held open by the container fill it; a probe that ignored it
  // would take a slot a reader's card was waiting for.
  const resolver = fakeResolver(ytMeta({ format_selected: true }), { hang: true })
  const pending = []
  const holdCtx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => null)) }, passThroughOnException() {} }
  const net = stubNet()
  try {
    const env = envWith({ YT_ACCOUNTS: YT_POOL, MEDIA_RESOLVER: resolver.binding, MEDIA_CACHE: fakeR2() })
    for (const id of ['xpoolcap1', 'xpoolcap2']) assert.equal(await liveFetchPost({ p: 'dm', id }, env, 'discord', undefined, holdCtx, 20), null)
    assert.equal(resolver.bodies.length, 2, 'precondition: two extracts are in flight')
    assert.equal(await probe(env, YT), 'capped')
    assert.equal(resolver.bodies.some(b => /G0sORVBL4kM/.test(b.page ?? '')), false, 'the container was not asked')
  } finally {
    resolver.release()
    await Promise.all(pending)
    net()
  }
})

// ── The bench, the ceiling, and what the probe skips.

test('THE PROBE OBEYS THE BENCH: an account a reader\'s read found dead is reported benched, not shown to X again', async () => {
  const net = stubNet({ x: xDead })
  try {
    fresh()
    const env = envWith({ X_ACCOUNTS: X_POOL })
    // A READER's paste of a gated tweet finds the session dead and benches it in this isolate.
    assert.equal(await liveFetchPost({ p: 'x', id: '1884695849596576004' }, env, 'discord'), null)
    assert.equal(net.xReads(), 1)
    assert.equal(await probe(env, X), 'benched')
    assert.equal(net.xReads(), 1, 'the benched account was not spent')
  } finally {
    net()
  }
  const ig = stubNet({ ig: igCheckpoint })
  try {
    fresh()
    const env = envWith({ IG_ACCOUNTS: IG_POOL })
    assert.equal(await probe(env, IG), 'dead')
    assert.equal(await probe(env, IG), 'benched', 'Instagram benches the same way')
    assert.equal(ig.igReads(), 1)
  } finally {
    ig()
  }
})

test('THE PROBE OBEYS THE CEILING: with three reads in the last minute it is capped, and nothing is sent', async () => {
  for (const [p, secrets, reads] of [[X, { X_ACCOUNTS: X_POOL }, 'xReads'], [IG, { IG_ACCOUNTS: IG_POOL }, 'igReads']]) {
    const net = stubNet()
    try {
      fresh()
      const env = envWith(secrets)
      for (let i = 0; i < 3; i++) assert.equal(await probe(env, p), 'ok', `${p.name} read ${i + 1}`)
      assert.equal(await probe(env, p), 'capped', p.name)
      assert.equal(net[reads](), 3, `${p.name}: the fourth was not made`)
    } finally {
      net()
    }
  }
})

test('FRESH SKIPS THE MEMO AND LEAVES NONE: two probes read twice, and a reader after a probe reads for itself', async () => {
  // The memo would answer a second ask from the first read for 15 minutes. A probe must ask, and must not
  // plant an answer (or a marker) that keeps a reader's paste of the same tweet from asking.
  const net = stubNet()
  try {
    fresh()
    const env = envWith({ X_ACCOUNTS: X_POOL })
    assert.equal(await probe(env, X), 'ok')
    assert.equal(await probe(env, X), 'ok')
    assert.equal(net.xReads(), 2, 'the second probe read again')
    const post = await liveFetchPost(X.ref, env, 'discord')
    assert.ok(post?.media?.some(m => m.kind === 'video'), 'the reader got the card')
    assert.equal(net.xReads(), 3, 'from a read of its own, not from a probe\'s memo')
  } finally {
    net()
  }
})

test('ANALYTICS: the probe\'s reads count under their usual outcomes, marked pool_probe in blob4, and a reader\'s are not', async () => {
  const net = stubNet()
  try {
    fresh()
    const env = envWith({ X_ACCOUNTS: X_POOL })
    await probe(env, X)
    await liveFetchPost({ p: 'x', id: '1884695849596576004' }, env, 'discord')
    const logins = env.points.filter(b => b[1].startsWith('login_'))
    assert.deepEqual(logins[0], ['x', 'login_recovered', 'other-bot', POOL_PROBE_MARK])
    assert.equal(POOL_PROBE_MARK, 'pool_probe')
    assert.ok(logins.slice(1).every(b => b.length === 3), 'a reader\'s read has no fourth blob')
  } finally {
    net()
  }
})

// ── The week's record: inconclusive neither fails nor passes.

test('AN INCONCLUSIVE PROBE NEITHER FAILS NOR PASSES: the streak and the last conclusive verdict survive it', () => {
  // Counted as a failure, a week of 429s would report a dead account. Counted as a pass, one 429 between two
  // dead probes would reset the streak and close the issue on an account that is still dead.
  const pool = verdict => [{ name: 'ig-pool', platform: 'ig', verdict, ms: 1 }]
  const t = h => new Date(Date.parse('2026-12-05T00:00:00Z') + h * 3_600_000)
  let rec = foldSmoke(null, [], t(0), 'IAD', pool('dead'))
  rec = foldSmoke(rec, [], t(6), 'IAD', pool('unknown'))
  rec = foldSmoke(rec, [], t(12), 'IAD', pool('capped'))
  // Through JSON, as R2 hands it back: a pool verdict missing from health.ts's allowlist would drop `last`.
  rec = foldSmoke(JSON.parse(JSON.stringify(rec)), [], t(18), 'IAD', pool('dead'))
  const day = rec.days['2026-12-05']['ig-pool']
  assert.deepEqual({ ok: day.ok, fail: day.fail }, { ok: 0, fail: 2 })
  assert.deepEqual(day.verdicts, { dead: 2, unknown: 1, capped: 1 })
  assert.deepEqual(day.colos, { IAD: { ok: 0, fail: 2 } }, 'only conclusive probes are placed')
  assert.equal(rec.last['ig-pool'].streak, 2)
  assert.equal(rec.last['ig-pool'].verdict, 'dead')
  assert.equal(rec.last['ig-pool'].at, t(18).toISOString())
  const s = healthSummary(rec, t(19), [IG]).checks.at(-1)
  assert.deepEqual({ name: s.name, kind: s.kind, runs: s.runs, fail: s.fail, inconclusive: s.inconclusive, streak: s.streak, lastVerdict: s.lastVerdict },
    { name: 'ig-pool', kind: 'pool', runs: 2, fail: 2, inconclusive: 2, streak: 2, lastVerdict: 'dead' })
  assert.equal(s.probedVerdict, 'dead')
  // A conclusive pass resets it; an inconclusive probe after that leaves it at zero.
  rec = foldSmoke(rec, [], t(24), 'IAD', pool('ok'))
  rec = foldSmoke(rec, [], t(30), 'IAD', pool('benched'))
  assert.equal(rec.last['ig-pool'].streak, 0)
  assert.equal(rec.last['ig-pool'].verdict, 'ok')
  assert.equal(rec.probed['ig-pool'].verdict, 'benched')
  // Only inconclusive probes ever: no conclusive verdict to show, and no streak.
  const blind = foldSmoke(null, [], t(0), 'IAD', pool('unknown'))
  assert.equal(blind.last['ig-pool'], undefined)
  assert.deepEqual(['ok', 'dead', 'withheld', 'walled', 'nojar'].filter(v => !conclusive(v)), [])
  assert.deepEqual(['unknown', 'capped', 'benched'].filter(conclusive), [])
})

test('THE PURE VERDICTS: ok needs the video, and a YouTube extract is judged on the jar and the selection', () => {
  const video = { media: [{ kind: 'video', url: 'u', w: 1, h: 1 }] }
  assert.equal(loginVerdict({ kind: 'card', post: video }), 'ok')
  assert.equal(loginVerdict({ kind: 'card', post: { media: [{ kind: 'image', url: 'u', w: 1, h: 1 }] } }), 'unknown')
  assert.equal(loginVerdict({ kind: 'card', post: { media: [] } }), 'unknown')
  for (const kind of ['miss', 'late', 'marker']) assert.equal(loginVerdict({ kind, post: null }), 'unknown', kind)
  for (const kind of ['dead', 'withheld', 'nojar', 'capped', 'benched']) assert.equal(loginVerdict({ kind, post: null }), kind)
  assert.equal(ytVerdict({ jarred: true, formatSelected: true }), 'ok')
  assert.equal(ytVerdict({ jarred: true, formatSelected: false }), 'walled')
  assert.equal(ytVerdict({ jarred: true }), 'unknown')
  assert.equal(ytVerdict({ formatSelected: true }), 'nojar')
  assert.equal(ytVerdict(null), 'unknown')
})

// ── The report.

const poolRow = (name, platform, extra = {}) => ({
  name, platform, path: POOL_PROBES.find(p => p.name === name).path, kind: 'pool',
  runs: 0, ok: 0, fail: 0, failRate: null, streak: 0, lastVerdict: null, lastAt: null, lastColo: null,
  inconclusive: 0, probedAt: null, probedVerdict: null, verdicts: {}, colos: {}, perDay: [], ...extra,
})
const days = (...pairs) => pairs.map(([ok, fail], i) => ({ day: `2026-12-0${i + 1}`, ok, fail }))
const week = (checks, ageMinutes = 10) => ({ ok: true, status: 200, json: { updated: '2026-12-05T12:00:00.000Z', ageMinutes, colo: 'IAD', days: [], checks: [{ name: 'x', platform: 'x', path: '/x', runs: 300, ok: 300, fail: 0, failRate: 0, streak: 0, lastVerdict: 'ok', verdicts: {}, colos: {}, perDay: [] }, ...checks] } })
const quiet = { live: { ran: true, failed: new Map() }, clients: { ok: true, status: 200, json: { ok: true, serving: ['mweb'] } }, guests: [] }

test('THE ISSUE SAYS WHAT TO DO: two dead probes in a row name the secret to reload, and one does not open anything', () => {
  const dead = (name, platform, verdict, streak) => poolRow(name, platform, {
    runs: 4 + streak, ok: 4, fail: streak, failRate: streak / (4 + streak), streak, lastVerdict: verdict, lastAt: '2026-12-05T12:00:00.000Z',
    perDay: days([4, 0], [0, streak]),
  })
  const [x] = evaluate({ health: week([dead('x-pool', 'x', 'dead', POOL_STREAK)]), ...quiet })
  assert.equal(x.key, 'pool:x-pool')
  assert.equal(x.title, 'The Twitter account in X_ACCOUNTS is dead')
  assert.match(x.body, /session is dead/)
  assert.match(x.body, /reload `X_ACCOUNTS`/)
  assert.match(x.body, /docs\/CREDENTIALS\.md/)
  assert.doesNotMatch(x.body, /From GitHub's network:/, 'no live vantage point is claimed for a probe GitHub never runs')
  const [ig] = evaluate({ health: week([dead('ig-pool', 'ig', 'dead', 2)]), ...quiet })
  assert.match(ig.body, /Instagram account's cookies are dead/)
  assert.match(ig.body, /reload `IG_ACCOUNTS`/)
  const [yt] = evaluate({ health: week([dead('yt-pool', 'yt', 'walled', 2)]), ...quiet })
  assert.equal(yt.title, 'The YouTube account in YT_ACCOUNTS can\'t play 18+ videos')
  assert.match(yt.body, /reload `YT_ACCOUNTS`/)
  assert.match(yt.body, /META_GENERATION/)
  const [wh] = evaluate({ health: week([dead('x-pool', 'x', 'withheld', 2)]), ...quiet })
  assert.match(wh.body, /birth date/)
  const [nj] = evaluate({ health: week([dead('ig-pool', 'ig', 'nojar', 2)]), ...quiet })
  assert.match(nj.body, /sessionid/)
  // ONE is not enough, as a number and not relative to the constant: YouTube's `walled` cannot tell a dead jar
  // from one refused extract, and twelve hours is still well inside the twice-weekly report's cadence.
  assert.equal(POOL_STREAK, 2)
  assert.deepEqual(evaluate({ health: week([dead('x-pool', 'x', 'dead', 1)]), ...quiet }), [], 'one dead probe is not yet a pattern')
})

test('INCONCLUSIVE PROBES OPEN NOTHING about the account, and a whole blind week opens an issue that says it cannot tell', () => {
  const flaky = poolRow('x-pool', 'x', { runs: 3, ok: 3, failRate: 0, lastVerdict: 'ok', inconclusive: 20, verdicts: { ok: 3, unknown: 20 }, perDay: days([1, 0], [2, 0]) })
  assert.deepEqual(evaluate({ health: week([flaky]), ...quiet }), [], 'twenty 429s and three passes is a healthy account')
  const blind = poolRow('ig-pool', 'ig', { inconclusive: POOL_BLIND, verdicts: { unknown: POOL_BLIND } })
  const [p] = evaluate({ health: week([blind]), ...quiet })
  assert.equal(p.key, 'pool:ig-pool')
  assert.match(p.title, /^Can't tell whether the Instagram account/)
  assert.match(p.body, /not a verdict on the account/)
  assert.deepEqual(evaluate({ health: week([poolRow('ig-pool', 'ig', { inconclusive: POOL_BLIND - 1 })]), ...quiet }), [])
})

test('A POOL OF TWO WITH ONE DEAD ACCOUNT IS CAUGHT by the last two days\' rate, though its streak never builds', () => {
  // One read per probe takes the accounts in turn, so the failures alternate with passes.
  const mixed = poolRow('yt-pool', 'yt', { runs: 8, ok: 4, fail: 4, failRate: 0.5, streak: 1, lastVerdict: 'walled', perDay: days([2, 2], [2, 2]) })
  const [p] = evaluate({ health: week([mixed]), ...quiet })
  assert.equal(p.key, 'pool:yt-pool')
  const passedLast = { ...mixed, streak: 0, lastVerdict: 'ok' }
  const [q] = evaluate({ health: week([passedLast]), ...quiet })
  assert.match(q.title, /^Some YouTube account probes are failing/, 'and it stays open when the last probe happened to pass')
  assert.match(q.body, /more than one account/)
})

test('A POOL ISSUE CLOSES ON A RECENT CONCLUSIVE PASS, without the live run, and never on a week it could not judge', () => {
  const fixedRow = poolRow('ig-pool', 'ig', { runs: 6, ok: 4, fail: 2, failRate: 0.333, lastVerdict: 'ok', perDay: days([0, 2], [0, 0], [4, 0]) })
  const health = week([fixedRow])
  assert.deepEqual(evaluate({ health, ...quiet }), [])
  // The live run from GitHub never probes a pool, so whether it ran is no part of judging one.
  assert.equal(judged('pool:ig-pool', { health, live: { ran: false, failed: new Map() } }), true)
  const open = [{ number: 7, body: '<!-- health-check:pool:ig-pool -->\nold' }]
  assert.deepEqual(planIssues([], open, null, k => judged(k, { health })).map(a => a.type), ['resolve'])
  // Inconclusive for two days: no evidence either way, so the issue is left open.
  const blindRecent = poolRow('ig-pool', 'ig', { runs: 2, ok: 0, fail: 2, failRate: 1, lastVerdict: 'dead', streak: 1, inconclusive: 8, perDay: days([0, 2], [0, 0], [0, 0]) })
  assert.equal(judged('pool:ig-pool', { health: week([blindRecent]) }), false)
  assert.equal(judged('pool:ig-pool', { health: week([fixedRow], 500) }), false, 'a stale week')
  assert.equal(judged('pool:ig-pool', { health: week([]) }), false, 'a pool whose row is gone is not judged passed')
})

test('POOL ROWS ARE NEVER RE-RUN FROM GITHUB: /_smoke probes no pool, and the report fetches nothing that would', async () => {
  // A live probe from GitHub would spend the account from a third network, and could not be judged: the
  // secret lives only in the Worker. /_smoke runs SMOKE_CHECKS and nothing else.
  const net = stubNet()
  try {
    fresh()
    const env = envWith({ X_ACCOUNTS: X_POOL, IG_ACCOUNTS: IG_POOL, YT_ACCOUNTS: YT_POOL, MEDIA_CACHE: fakeR2() })
    const j = await (await handle(new Request('https://mbedfx.app/_smoke'), env, ctx, deps)).json()
    assert.deepEqual(j.results.map(r => r.name), SMOKE_CHECKS.map(c => c.name))
    assert.equal(net.xReads() + net.igReads(), 0)
  } finally {
    net()
  }
  const script = readFileSync(new URL('../.github/scripts/health-check.mjs', import.meta.url), 'utf8')
  assert.deepEqual([...new Set(script.match(/\$\{BASE\}\/_\w+/g))].sort(), ['${BASE}/_clients', '${BASE}/_health', '${BASE}/_smoke'])
})

// ── End to end, and the cookie never leaves.

test('END TO END: a tick probes all three pools from the runner, /_health shows each, and no credential leaves the Worker', async () => {
  // The state production should show after the deploy: X and YouTube working, Instagram checkpointed.
  const net = stubNet({ x: xCard, ig: igCheckpoint })
  const resolver = fakeResolver(ytMeta({ format_selected: true }))
  const errors = []
  const error = console.error
  console.error = (...a) => { errors.push(a.join(' ')) }
  try {
    fresh()
    const r2 = fakeR2()
    const pending = []
    const tickCtx = { waitUntil(p) { pending.push(p) }, passThroughOnException() {} }
    const env = envWith({
      MEDIA_CACHE: r2, MEDIA_RESOLVER: resolver.binding, X_ACCOUNTS: X_POOL, IG_ACCOUNTS: IG_POOL, YT_ACCOUNTS: YT_POOL,
    })
    env.SMOKE_RUNNER = { idFromName: n => n, get: () => ({ run: () => scheduledSmoke(env, tickCtx, deps) }) }
    await worker.scheduled({ scheduledTime: Date.now() }, env, tickCtx)
    await Promise.all(pending)
    const res = await handle(new Request('https://mbedfx.app/_health'), env, ctx, deps)
    const text = await res.text()
    const rows = JSON.parse(text).checks.filter(c => c.kind === 'pool')
    assert.deepEqual(rows.map(c => [c.name, c.lastVerdict, c.probedVerdict, c.runs]),
      [['x-pool', 'ok', 'ok', 1], ['yt-pool', 'ok', 'ok', 1], ['ig-pool', 'dead', 'dead', 1]])
    assert.ok(errors.includes('pool ig-pool dead'), 'the cron\'s log line names the row and the verdict')
    // Nothing that carries a credential, or a label (an operator's nickname may name the account).
    const out = [text, r2.store.get(HEALTH_KEY), JSON.stringify(env.points), errors.join('\n')]
    for (const [i, s] of out.entries()) {
      assert.ok(s && !/CANARY/.test(s), `output ${i} carries a credential or a label`)
    }
    // And only the reads the probe was meant to make.
    assert.equal(net.xReads(), 1)
    assert.equal(net.igReads(), 1)
    assert.deepEqual(resolver.bodies.filter(b => /G0sORVBL4kM/.test(b.page ?? '')).map(b => b.meta), [true])
  } finally {
    console.error = error
    net()
  }
})

test('RECORDING KEEPS THE PROBES, and a run without them stores the record it always stored', async () => {
  const r2 = fakeR2()
  await recordSmoke(r2, [{ name: 'x', platform: 'x', verdict: 'ok', ms: 1 }], new Date(), 'IAD')
  assert.equal('probed' in JSON.parse(r2.store.get(HEALTH_KEY)), false, 'no pools, no new field')
  await recordSmoke(r2, [], new Date(), 'IAD', [{ name: 'yt-pool', platform: 'yt', verdict: 'walled', ms: 1 }])
  const rec = JSON.parse(r2.store.get(HEALTH_KEY))
  assert.equal(rec.probed['yt-pool'].verdict, 'walled')
  assert.equal(rec.last['yt-pool'].verdict, 'walled')
  // A stored `probed` entry for a name or verdict no probe gives is dropped on read, not trusted.
  const junk = { ...rec, probed: { ...rec.probed, 'evil-pool': { at: 'x', verdict: 'ok' }, 'x-pool': { at: 'x', verdict: 'nope' } } }
  assert.deepEqual(Object.keys(foldSmoke(junk, [], new Date(), 'IAD').probed), ['yt-pool'])
})
