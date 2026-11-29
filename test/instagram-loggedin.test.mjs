import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handle, liveFetchPost, resetIgLoginForTests } from '../src/worker.ts'
import { cookieHeaderFor } from '../src/credentials.ts'
import { shortcodeToPk } from '../src/platforms/instagram/fetch.ts'
import { serializePost } from '../src/cache.ts'
import {
  IG_AGE_NOTE, instagramLoggedInCard, instagramSessionDead,
} from '../src/platforms/instagram/normalize.ts'

/**
 * INSTAGRAM'S LOGGED-IN READ (igLoggedIn in src/worker.ts): an age-gated post, read once with a throwaway
 * account from IG_ACCOUNTS, drawn as an ordinary card. The owner's decision, 2026-11-29.
 *
 * NOTHING HERE IS A CAPTURE OF THE LOGGED-IN ANSWER, and that is the first thing to know about this file.
 * IG_ACCOUNTS was not set on production when this was written, so no logged-in answer has been seen from a
 * Worker. `infoAnswer` below is CONSTRUCTED: it takes the item of a real capture
 * (instagram-graphql-reel.json, the shortcode query's answer for National Geographic's reel, 2026-10-14) and
 * puts it in the `{items:[item], num_results, status}` envelope yt-dlp 2026.11.23 reads `items[0]` out of
 * (InstagramIE._real_extract, then _extract_product, the same function its logged-out branch reads this item
 * shape with). The gate pages are real captures: instagram-fullpage-agegated.html (the 25+ account's MA page,
 * 2026-07-28), instagram-graphql-agegated.json, instagram-gql-refused.json and instagram-oembed-gates.json.
 *
 * NOT ONE REAL CREDENTIAL. Every cookie value is a shouty canary, asserted on for its presence or absence and
 * never printed. Fetch is stubbed throughout, and every test uses its own shortcode, because igLoggedIn keeps
 * an in-flight map and a bench per isolate and the marker lives in the post cache.
 */

const F = new URL('./fixtures/', import.meta.url)
const load = n => readFileSync(new URL(n, F), 'utf8')
const AGE_PAGE = load('instagram-fullpage-agegated.html')
const AGE_GQL = load('instagram-graphql-agegated.json')
const REFUSED = load('instagram-gql-refused.json')
const GATES = JSON.parse(load('instagram-oembed-gates.json'))
const REEL_ITEM = JSON.parse(load('instagram-graphql-reel.json')).data.xdt_api__v1__media__shortcode__web_info.items[0]
const brokenEmbed = '<html><body><div class="EmbedBrokenMedia"></div></body></html>'

/** A Netscape jar the way a browser export writes it: sessionid on a #HttpOnly_ line, a comment, a foreign cookie. */
const jar = sid => [
  '# Netscape HTTP Cookie File',
  '# This is a generated file! Do not edit.',
  `#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\t${sid}`,
  `.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tCSRF-CANARY-${sid}`,
  `.instagram.com\tTRUE\t/\tTRUE\t0\tds_user_id\tUID-CANARY-${sid}`,
  `.example.com\tTRUE\t/\tTRUE\t0\tforeign\tFOREIGN-CANARY-${sid}`,
  '',
].join('\n')
const pool = (...sids) => JSON.stringify(sids.map((s, i) => ({ label: `alt${i + 1}`, cookies: jar(s) })))

/** CONSTRUCTED (see the file note): the captured v1 item under the media-info envelope, renamed to `code`. */
const infoAnswer = (code, item = {}) => JSON.stringify({
  items: [{ ...REEL_ITEM, code, ...item }], num_results: 1, more_available: false, status: 'ok',
})

const isLogin = url => url.startsWith('https://www.instagram.com/api/v1/media/') && url.endsWith('/info/')

/**
 * Instagram as the Worker meets an age-gated post. `wall: 'ma'` is the 25+ account path (the full page says
 * failure_reason MA); `wall: 'reel'` is the reel path (og: page, no video anywhere, oEmbed's gate-3 answer).
 * `login(cookie)` answers the logged-in read. Every request is recorded with its cookie header.
 */
function stubInstagram({ code, wall, login, gate = GATES.reported }) {
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u)
    const headers = new Headers(init.headers ?? {})
    asked.push({ url, cookie: headers.get('cookie'), headers, init })
    if (isLogin(url)) return login(headers.get('cookie') ?? '', url)
    if (url.includes('/embed/captioned/')) return new Response(brokenEmbed, { status: 200 })
    if (url.includes('/graphql/query/')) return new Response(wall === 'ma' ? AGE_GQL : REFUSED, { status: 200 })
    if (url === 'https://www.instagram.com/') return new Response('', { status: 404 })
    if (url.includes('/api/v1/oembed/')) return new Response(gate.body, { status: gate.status })
    if (url.includes('/api/v1/feed/user/')) return new Response('<!DOCTYPE html><html></html>', { status: 404 })
    if (url === `https://www.instagram.com/p/${code}/`) {
      if (wall === 'ma') return new Response(AGE_PAGE, { status: 200 })
      return new Response(`<html><head>
<meta property="og:url" content="https://www.instagram.com/someone/reel/${code}/" />
<meta property="og:title" content="Someone on Instagram: &quot;a gated reel&quot;" />
<meta property="og:image" content="https://scontent.cdninstagram.com/${code}_cover.jpg" />
</head><body></body></html>`, { status: 200 })
    }
    return new Response('', { status: 404 })
  }
  const restore = () => { globalThis.fetch = real }
  restore.asked = asked
  restore.logins = () => asked.filter(a => isLogin(a.url))
  return restore
}

const ok = code => () => new Response(infoAnswer(code), { status: 200, headers: { 'content-type': 'application/json' } })
const checkpoint = () => Response.json({ message: 'checkpoint_required', checkpoint_url: 'https://www.instagram.com/challenge/CANARY/', lock: true, status: 'fail' }, { status: 400 })

const envWith = (secrets = {}) => {
  const points = []
  return { points, AE: { writeDataPoint(p) { points.push(p.blobs) } }, ASSETS: { async fetch() { return new Response('a') } }, ...secrets }
}
const igOutcomes = env => env.points.filter(b => b[0] === 'ig').map(b => b[1])

// ── The pure halves.

test('cookieHeaderFor reads a jar the way yt-dlp does: the #HttpOnly_ line is a cookie, comments and foreign domains are not', () => {
  /**
   * THE DEFECT THIS PREVENTS IS A POOL THAT LOOKS FILLED AND LOGS NOTHING IN. Instagram's `sessionid` is
   * HttpOnly, and every browser export writes it as `#HttpOnly_.instagram.com…`. A reader that skips every line
   * starting with `#` drops exactly that cookie and keeps csrftoken, so every read goes out logged out and the
   * accounts look dead. yt-dlp 2026.11.23 strips the prefix (YoutubeDLCookieJar.load, _HTTPONLY_PREFIX).
   */
  const url = 'https://www.instagram.com/api/v1/media/1/info/'
  const header = cookieHeaderFor(jar('SESSION-CANARY-A'), url, 1_800_000_000)
  assert.match(header, /(?:^|; )sessionid=SESSION-CANARY-A(?:;|$)/, 'the HttpOnly session cookie is sent')
  assert.match(header, /csrftoken=CSRF-CANARY-SESSION-CANARY-A/)
  assert.doesNotMatch(header, /FOREIGN-CANARY/, 'a cookie for another site never goes to instagram.com')
  assert.doesNotMatch(header, /Netscape|generated/, 'comments are not cookies')
})

test('cookieHeaderFor drops what a browser would not send, and never throws', () => {
  const url = 'https://www.instagram.com/api/v1/media/1/info/'
  const now = 1_800_000_000
  const line = (domain, name, value, { exp = '0', sub = 'TRUE', path = '/', secure = 'TRUE' } = {}) =>
    [domain, sub, path, secure, exp, name, value].join('\t')
  const one = l => cookieHeaderFor(l, url, now)
  assert.equal(one(line('.instagram.com', 'old', 'x', { exp: String(now - 1) })), '', 'an expired cookie is not sent')
  assert.equal(one(line('.instagram.com', 'later', 'x', { exp: String(now + 60) })), 'later=x', 'an unexpired one is')
  assert.equal(one(line('.instagram.com', 'sess', 'x', { exp: '0' })), 'sess=x', 'expiry 0 is a session cookie, sent')
  assert.equal(one(line('i.instagram.com', 'other', 'x', { sub: 'FALSE' })), '', 'another host of instagram.com does not get it')
  assert.equal(one(line('instagram.com', 'hostonly', 'x', { sub: 'FALSE' })), '', 'a host-only parent cookie is not a subdomain cookie')
  assert.equal(one(line('.instagram.com', 'deep', 'x', { path: '/accounts/' })), '', 'a cookie for another path is not sent')
  assert.equal(one(line('.instagram.com', 'bad', 'a\u0001b')), '', 'a control character drops the cookie rather than reaching Headers')
  assert.equal(one(line('.instagram.com', 'semi', 'a;b')), '', 'a `;` would end the cookie early, so it is dropped')
  assert.equal(one(line('.instagram.com', 'rur', '"CLN\\0541234"')), 'rur="CLN\\0541234"', 'quotes and backslashes stay: Instagram sends them')
  assert.equal(one(`${line('.instagram.com', 'a', '1')}\r\n${line('.instagram.com', 'b', '2')}\r\n`), 'a=1; b=2', 'a Windows export reads the same')
  assert.equal(one(`${line('.instagram.com', 'csrftoken', 'WIDE')}\n${line('www.instagram.com', 'csrftoken', 'NARROW')}`), 'csrftoken=NARROW',
    'one cookie per name, the most specific domain winning, rather than both for Instagram to choose between')
  assert.equal(one('.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid'), '', 'six fields is not an entry')
  for (const junk of [undefined, null, '', 42, {}, [], '{"cookies":"x"}']) {
    assert.doesNotThrow(() => cookieHeaderFor(junk, url, now))
    assert.equal(cookieHeaderFor(junk, url, now), '', String(junk))
  }
  assert.equal(cookieHeaderFor(jar('X'), 'not a url', now), '')
})

test('a dead session is read off the CONTENT of the answer, and anything that names no sign of it is a miss', () => {
  /**
   * `login_dead` tells the operator to throw an account away, so it needs Instagram to say so. Each sign is
   * sourced in instagramSessionDead's note (yt-dlp's _is_login_redirect, instagrapi's LoginRequired and
   * ChallengeRequired, this egress's own logged-out answers). Nothing here was seen with a real account.
   */
  const dead = [
    { status: 302, redirect: '/accounts/login/', body: '' },
    { status: 302, redirect: '/', body: '' },
    { status: 302, redirect: '/challenge/CANARY/', body: '' },
    { status: 302, redirect: '/accounts/suspended/', body: '' },
    { status: 403, redirect: '', body: '{"message":"login_required","status":"fail"}' },
    { status: 200, redirect: '', body: '{"message":"login_required","logout_reason":2,"status":"fail"}' },
    { status: 400, redirect: '', body: '{"message":"challenge_required","challenge":{"url":"https://i.instagram.com/challenge/x/"},"status":"fail"}' },
    { status: 400, redirect: '', body: '{"message":"checkpoint_required","checkpoint_url":"https://www.instagram.com/challenge/x/","lock":true,"status":"fail"}' },
    { status: 401, redirect: '', body: '{"message":"Please wait a few minutes before you try again.","require_login":true,"status":"fail"}' },
    { status: 200, redirect: '', body: '<!DOCTYPE html><html lang="en" class="no-js not-logged-in"><head></head></html>' },
    { status: 200, redirect: '', body: '\n  <html><body>Log in</body></html>' },
  ]
  for (const a of dead) assert.equal(instagramSessionDead(a), true, JSON.stringify(a))
  const miss = [
    null, undefined, 'x', {},
    { status: 200, redirect: '', body: 'SecFetch Policy violation.' },
    { status: 429, redirect: '', body: '{"message":"Please wait a few minutes before you try again.","status":"fail"}' },
    { status: 400, redirect: '', body: '{"message":"Media not found or unavailable","status":"fail"}' },
    { status: 403, redirect: '', body: '' },
    { status: 500, redirect: '', body: '<!DOCTYPE html><html><body>Sorry, something went wrong.</body></html>' },
    { status: 429, redirect: '', body: '<!DOCTYPE html><html></html>' },
    { status: 302, redirect: '/p/SOMECODE/', body: '' },
    { status: 200, redirect: '', body: '{"items":[],"status":"ok"}' },
    { status: 200, redirect: '', body: '[{"message":"login_required"}]' },
  ]
  for (const a of miss) assert.equal(instagramSessionDead(a), false, JSON.stringify(a))
})

test('the logged-in card is the existing v1 reader\'s card, unblurred, and only for this post and only with its video', () => {
  const ref = { p: 'ig', kind: 'p', code: 'DLgdCardAAA' }
  const card = instagramLoggedInCard({ status: 200, redirect: '', body: infoAnswer(ref.code) }, ref)
  assert.ok(card, 'the media-info envelope reads through v1Item unchanged')
  assert.ok(card.media.some(m => m.kind === 'video'), JSON.stringify(card.media))
  assert.equal(card.sensitive, false, 'the owner chose no blur for an 18+ rating')
  assert.equal(card.author.handle, 'natgeo')
  assert.equal(card.canonical, `https://www.instagram.com/reel/${ref.code}/`)
  assert.equal(instagramLoggedInCard({ body: infoAnswer('DLgdOTHERxx') }, ref), null, 'an answer about another post is never a card')
  assert.equal(instagramLoggedInCard({ body: infoAnswer(ref.code, { video_versions: [] }) }, ref), null,
    'a reel the account could not get the video of did not beat the gate')
  for (const junk of [null, {}, { body: '' }, { body: '<html></html>' }, { body: '{"message":"login_required"}' }]) {
    assert.equal(instagramLoggedInCard(junk, ref), null)
  }
})

// ── The read, through the real dispatcher.

test('THE ACCOUNT IS SPENT ONLY ON AN AGE GATE: never on a post a cookie-free read drew, nor on a reel Instagram gave no reason for', async () => {
  resetIgLoginForTests()
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-G') })
  // 1. A post the shortcode query draws whole (the commonest recovery): no gate was ever seen.
  const drawn = 'DLgdGateOne'
  const r1 = stubInstagram({ code: drawn, wall: 'reel', login: ok(drawn) })
  globalThis.fetch = (inner => async (u, init) => String(u).includes('/graphql/query/')
    ? new Response(JSON.stringify({ data: { xdt_api__v1__media__shortcode__web_info: { items: [{ ...REEL_ITEM, code: drawn }] } } }), { status: 200 })
    : inner(u, init))(globalThis.fetch)
  try {
    const post = await liveFetchPost({ p: 'ig', kind: 'p', code: drawn }, env, 'discord')
    assert.ok(post?.media.some(m => m.kind === 'video'))
    assert.equal(r1.logins().length, 0, 'an ordinary post never reaches the account')
  } finally { r1() }
  // 2. A reel with no video that Instagram gives no reason for (oEmbed's 403 for a public reel).
  const unexplained = 'DLgdGateTwo'
  const r2 = stubInstagram({ code: unexplained, wall: 'reel', login: ok(unexplained), gate: GATES.publicControl })
  try {
    await liveFetchPost({ p: 'ig', kind: 'p', code: unexplained }, env, 'discord')
    assert.equal(r2.logins().length, 0, 'no age verdict, no account')
  } finally { r2() }
  // 3. The MA wall: exactly one read.
  const gated = 'DLgdGateThr'
  const r3 = stubInstagram({ code: gated, wall: 'ma', login: ok(gated) })
  try {
    await liveFetchPost({ p: 'ig', kind: 'p', code: gated }, env, 'discord')
    assert.equal(r3.logins().length, 1, 'the gate spends exactly one read')
  } finally { r3() }
  assert.ok(!igOutcomes(env).includes('login_miss') && !igOutcomes(env).includes('login_dead'))
})

test('the MA wall with an account in the pool: one logged-in read in yt-dlp\'s shape, and an ordinary card with its video', async () => {
  resetIgLoginForTests()
  const code = 'DLgdMAokAAA'
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-M') })
  const restore = stubInstagram({ code, wall: 'ma', login: ok(code) })
  const report = {}
  try {
    const post = await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord', report)
    assert.ok(post, 'a card, not the 🔞 wall')
    assert.ok(post.media.some(m => m.kind === 'video' && m.url.startsWith('https://')), JSON.stringify(post.media))
    assert.equal(post.sensitive, false)
    assert.equal(report.reason, undefined, 'no gate rides out on the report: the post rendered')
    const [read, ...more] = restore.logins()
    assert.equal(more.length, 0, 'ONE read')
    // yt-dlp 2026.11.23 InstagramIE._real_extract, logged-in branch: GET {www}/api/v1/media/{pk}/info/ + _api_headers.
    assert.equal(read.url, `https://www.instagram.com/api/v1/media/${shortcodeToPk(code)}/info/`)
    assert.equal(read.init.method ?? 'GET', 'GET')
    assert.equal(read.init.redirect, 'manual', 'a login redirect is read, not followed, and the cookie goes nowhere else')
    for (const [k, v] of [['x-ig-app-id', '936619743392459'], ['x-asbd-id', '359341'], ['x-ig-www-claim', '0'],
      ['origin', 'https://www.instagram.com'], ['accept', '*/*'], ['sec-fetch-site', 'same-origin']]) {
      assert.equal(read.headers.get(k), v, k)
    }
    assert.match(read.cookie, /(?:^|; )sessionid=SESSION-CANARY-M(?:;|$)/)
    assert.doesNotMatch(read.cookie, /FOREIGN-CANARY/)
    const got = igOutcomes(env)
    assert.ok(got.includes('login_recovered'), JSON.stringify(got))
    for (const absent of ['age_restricted', 'pool_unused', 'login_dead', 'login_miss']) {
      assert.ok(!got.includes(absent), `${absent} must not count for a post that rendered: ${JSON.stringify(got)}`)
    }
  } finally { restore() }
})

test('the reel wall with an account in the pool: the cover-with-🔞-note becomes the reel itself, unblurred', async () => {
  resetIgLoginForTests()
  const code = 'DLgdREELokA'
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-R') })
  const restore = stubInstagram({ code, wall: 'reel', login: ok(code) })
  try {
    const post = await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord')
    assert.ok(post.media.some(m => m.kind === 'video'), JSON.stringify(post.media))
    assert.ok(!post.text.includes(IG_AGE_NOTE), 'the note says sign-in is required; it was supplied')
    assert.equal(post.sensitive, false)
    assert.equal(restore.logins().length, 1)
    const got = igOutcomes(env)
    assert.ok(got.includes('login_recovered') && got.includes('fullpage_recovered'), JSON.stringify(got))
    assert.ok(!got.includes('reel_age_gated') && !got.includes('pool_unused'), JSON.stringify(got))
  } finally { restore() }
})

test('ROTATION: two gated posts in a row use two accounts, and an account found dead is not used again', async () => {
  /**
   * Round-robin within the isolate from a random start, so which account goes first is not knowable here,
   * and the assertions are written to hold for either start.
   */
  resetIgLoginForTests()
  {
    const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-RA', 'SESSION-CANARY-RB') })
    const used = []
    for (const code of ['DLgdRotOneA', 'DLgdRotTwoA']) {
      const restore = stubInstagram({ code, wall: 'ma', login: ok(code) })
      try {
        await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord')
        used.push(...restore.logins().map(l => /sessionid=([^;]+)/.exec(l.cookie)[1]))
      } finally { restore() }
    }
    assert.equal(used.length, 2)
    assert.notEqual(used[0], used[1], `both accounts carry the load: ${used}`)
  }
  resetIgLoginForTests()
  {
    // A is locked (a checkpoint), B is alive.
    const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-DEAD', 'SESSION-CANARY-LIVE') })
    const answer = code => cookie => cookie.includes('SESSION-CANARY-DEAD') ? checkpoint() : ok(code)()
    const seen = []
    for (const code of ['DLgdRotOneB', 'DLgdRotTwoB', 'DLgdRotThrB', 'DLgdRotFouB']) {
      const restore = stubInstagram({ code, wall: 'ma', login: answer(code) })
      try {
        const post = await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord')
        const cookie = restore.logins()[0]?.cookie ?? ''
        seen.push({ dead: cookie.includes('SESSION-CANARY-DEAD'), card: !!post })
      } finally { restore() }
    }
    assert.equal(seen.filter(s => s.dead).length, 1, `the dead account is shown to Instagram once, then benched: ${JSON.stringify(seen)}`)
    const deathAt = seen.findIndex(s => s.dead)
    assert.ok(seen.slice(deathAt + 1).every(s => s.card), 'every gated post after it goes to the live account and renders')
    assert.equal(seen[deathAt].card, false, 'the post the dead account read falls back to the 🔞 wall')
    assert.equal(igOutcomes(env).filter(o => o === 'login_dead').length, 1)
  }
})

test('A DEAD SESSION FALLS BACK TO TODAY\'S 🔞 CARD and counts login_dead beside the gate\'s own counters', async () => {
  resetIgLoginForTests()
  const code = 'DLgdDeadMAA'
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-X') })
  const restore = stubInstagram({ code, wall: 'ma', login: () => new Response(null, { status: 302, headers: { location: 'https://www.instagram.com/accounts/login/?next=%2Fapi%2Fv1%2Fmedia%2F' } }) })
  const report = {}
  try {
    const post = await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord', report)
    assert.equal(post, null)
    assert.equal(report.reason, 'age_restricted', 'the route renders the 🔞 wall exactly as before')
    const got = igOutcomes(env)
    for (const o of ['age_restricted', 'pool_unused', 'login_dead']) assert.ok(got.includes(o), `${o}: ${JSON.stringify(got)}`)
    assert.ok(!got.includes('login_miss') && !got.includes('login_recovered'))
  } finally { restore() }
})

test('a read that draws no card for any other reason is login_miss, and the reel keeps its 🔞 note and its sensitive flag', async () => {
  resetIgLoginForTests()
  const code = 'DLgdMissRLA'
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-Y') })
  // An alive account that is walled too: the item comes back, without its video.
  const restore = stubInstagram({ code, wall: 'reel', login: () => new Response(infoAnswer(code, { video_versions: [] }), { status: 200 }) })
  try {
    const post = await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord')
    assert.ok(post.text.startsWith(IG_AGE_NOTE), 'today\'s cover card, unchanged')
    assert.equal(post.sensitive, true, 'withNoVideoNote\'s semantics are left as they are (feat/no-adult-blur owns that)')
    const got = igOutcomes(env)
    for (const o of ['reel_age_gated', 'pool_unused', 'login_miss']) assert.ok(got.includes(o), `${o}: ${JSON.stringify(got)}`)
    assert.ok(!got.includes('login_dead'), 'nothing in the answer blames the account')
  } finally { restore() }
})

test('a pool whose jars carry no Instagram sessionid makes no request and says the account needs replacing', async () => {
  resetIgLoginForTests()
  const code = 'DLgdNoSessA'
  const env = envWith({ IG_ACCOUNTS: JSON.stringify([{ label: 'alt1', cookies: '# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tCSRF-ONLY\n' }]) })
  const restore = stubInstagram({ code, wall: 'ma', login: ok(code) })
  try {
    assert.equal(await liveFetchPost({ p: 'ig', kind: 'p', code }, env, 'discord'), null)
    assert.equal(restore.logins().length, 0, 'a jar that is not logged in is not shown to Instagram')
    assert.ok(igOutcomes(env).includes('login_dead'))
  } finally { restore() }
})

test('AT MOST ONCE PER POST PER CACHE LIFETIME: a card is served from the post cache, a failure leaves a marker, and two at once share one read', async () => {
  resetIgLoginForTests()
  const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
  const store = new Map()
  const cache = { async match(k) { const v = store.get(k); return v ? v.clone() : undefined }, async put(k, v) { store.set(k, v.clone()) } }
  const deps = {
    cache, fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-C') })
  const view = code => handle(new Request(`https://mbedfx.app/reel/${code}/`, { headers: { 'user-agent': DISCORD } }), env, { waitUntil() {} }, deps)
    .then(r => r.text())

  const good = 'DLgdOnceOKA'
  const r1 = stubInstagram({ code: good, wall: 'ma', login: ok(good) })
  try {
    await view(good)
    await view(good)
    assert.equal(r1.logins().length, 1, 'the second view is a post-cache hit (POST_TTL) and spends nothing')
  } finally { r1() }

  const bad = 'DLgdOnceBDA'
  const r2 = stubInstagram({ code: bad, wall: 'ma', login: () => new Response('{"message":"Media not found or unavailable","status":"fail"}', { status: 400 }) })
  try {
    assert.match(await view(bad), /🔞 This post is age-restricted/)
    assert.match(await view(bad), /🔞 This post is age-restricted/)
    assert.equal(r2.logins().length, 1, 'a null is never cached, so the marker is what stops the second read')
  } finally { r2() }
  const marker = [...store.keys()].find(k => k.includes('/iglogin/'))
  assert.ok(marker, 'the marker is in the post cache')
  assert.doesNotMatch(marker + await store.get(marker).clone().text(), /CANARY/, 'and it holds nothing about the account')

  const both = 'DLgdOnceTWA'
  const r3 = stubInstagram({ code: both, wall: 'ma', login: ok(both) })
  try {
    const [a, b] = await Promise.all([
      liveFetchPost({ p: 'ig', kind: 'p', code: both }, env, 'discord'),
      liveFetchPost({ p: 'ig', kind: 'p', code: both }, env, 'discord'),
    ])
    assert.ok(a && b)
    assert.equal(r3.logins().length, 1, 'the head and the activity fetch arriving together make one read')
  } finally { r3() }
})

test('NO COOKIE VALUE IN ANY OUTPUT OR LOG: not a card, the API, a counter, a console line, the post cache or R2', async () => {
  /**
   * The property that cannot be recovered after it is broken: a session in a log or a cache is a session
   * anyone holding that copy can use, until somebody notices and revokes it. Every surface this request
   * reaches is captured, and searched for every canary in the jar.
   */
  resetIgLoginForTests()
  const CANARIES = /SESSION-CANARY|CSRF-CANARY|UID-CANARY|FOREIGN-CANARY/
  const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
  const written = []
  const store = new Map()
  const cache = {
    async match(k) { const v = store.get(k); return v ? v.clone() : undefined },
    async put(k, v) { written.push(k, await v.clone().text()); store.set(k, v.clone()) },
  }
  const r2 = {
    async head() { return null }, async get() { return null }, async delete() {},
    async put(k, body) { written.push(k, typeof body === 'string' ? body : JSON.stringify(body ?? null)) },
  }
  const deps = {
    cache, fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const env = envWith({ IG_ACCOUNTS: pool('SESSION-CANARY-Z'), MEDIA_CACHE: r2 })
  const said = []
  const real = {}
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    real[k] = console[k]
    console[k] = (...a) => { said.push(a.map(String).join(' ')) }
  }
  const outputs = []
  const allAsked = []
  try {
    for (const [code, wall, login] of [
      ['DLgdLeakOKA', 'ma', ok('DLgdLeakOKA')],
      ['DLgdLeakRLA', 'reel', ok('DLgdLeakRLA')],
      // A throw carrying the cookie in its message, the way undici words a header it refuses. Before the
      // checkpoint, which benches the pool's one account and would leave this case with no read to make.
      ['DLgdLeakTHA', 'ma', () => { throw new TypeError('Headers.append: "sessionid=SESSION-CANARY-Z" is an invalid header value.') }],
      ['DLgdLeakDDA', 'ma', checkpoint],
    ]) {
      const restore = stubInstagram({ code, wall, login })
      try {
        for (const req of [
          new Request(`https://mbedfx.app/reel/${code}/`, { headers: { 'user-agent': DISCORD } }),
          new Request(`https://mbedfx.app/_api/v1?url=${encodeURIComponent(`https://www.instagram.com/reel/${code}/`)}`),
        ]) {
          const res = await handle(req, env, { waitUntil() {} }, deps)
          outputs.push(JSON.stringify([...res.headers]), await res.text())
        }
        allAsked.push(...restore.asked)
      } finally { restore() }
    }
    // The Post itself, serialized the way loadPost writes it to the post cache. The checkpoint above benched
    // the pool's one account in this isolate, so the bench is cleared first.
    resetIgLoginForTests()
    const restore = stubInstagram({ code: 'DLgdLeakSPA', wall: 'ma', login: ok('DLgdLeakSPA') })
    try {
      const post = await liveFetchPost({ p: 'ig', kind: 'p', code: 'DLgdLeakSPA' }, env, 'discord')
      assert.ok(post, 'a card to serialize')
      outputs.push(serializePost(post))
      allAsked.push(...restore.asked)
    } finally { restore() }
  } finally {
    for (const k of Object.keys(real)) console[k] = real[k]
  }
  // The read really was made with the jar, or the absence below proves nothing.
  const carried = allAsked.filter(a => a.cookie && CANARIES.test(a.cookie))
  assert.equal(carried.length, 5, 'the jar went out once per post: four through handle(), one direct')
  assert.ok(carried.every(a => isLogin(a.url)), 'and only to www.instagram.com/api/v1/media/…/info/, on no other request')
  assert.ok(allAsked.every(a => !CANARIES.test(a.url)), 'never in a url')
  assert.ok(outputs.join('').includes('National Geographic') || outputs.join('').includes('natgeo'), 'the outputs are real cards')
  assert.doesNotMatch(outputs.join('\n'), CANARIES, 'no card or API answer')
  assert.doesNotMatch(JSON.stringify(env.points), CANARIES, 'no counter')
  assert.doesNotMatch(said.join('\n'), CANARIES, 'no console line')
  assert.doesNotMatch(written.join('\n'), CANARIES, 'no post-cache or R2 write')
})
