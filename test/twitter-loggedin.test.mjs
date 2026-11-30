import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handle, liveFetchPost, resetXLoginForTests } from '../src/worker.ts'
import { twitterSession } from '../src/credentials.ts'
import { canonicalTweetId, resetGuestToken } from '../src/platforms/twitter/fetch.ts'
import { fromGuest, normalizeTwitter, twitterLoggedInRead, twitterSessionDead, xAgeVerdict } from '../src/platforms/twitter/normalize.ts'
import { serializePost } from '../src/cache.ts'

/**
 * X'S LOGGED-IN READ (xLoggedIn in src/worker.ts): a tweet X itself calls age-restricted, read once with a
 * throwaway account from X_ACCOUNTS and drawn as an ordinary card. The owner's decision, 2026-11-29.
 *
 * NOTHING HERE IS A CAPTURE OF A LOGGED-IN ANSWER, and that is the first thing to know about this file.
 * X_ACCOUNTS was not set on production when this was written, and no account was used to write it, so no
 * logged-in answer has been seen anywhere. `answerFor` below is CONSTRUCTED: it takes a real capture of yt-dlp
 * 2026.11.23's query (twitter-ytdlp-qid-video.json: NASA's public video tweet 1491475671058681863, asked
 * with a GUEST token, residentially, 2026-11-29) and renames it to the gated id under test. The shape is the
 * one X gave that query; whether X gives an account the same shape is the unmeasured part. The age verdict
 * is a real capture (twitter-guest-blurred-tombstone.json, the guest qid's answer for a gated tweet,
 * 2026-07-26, and the same text for 1884695849596576004 on 2026-11-29).
 *
 * NOT ONE REAL CREDENTIAL. Every auth_token and ct0 is a shouty canary, asserted on for its presence or
 * absence and never printed. Fetch is stubbed throughout, and every test uses its own tweet ids, because
 * xLoggedIn keeps a memo, an in-flight map, a bench and a ceiling per isolate, and the marker lives in the
 * post cache.
 */

const F = new URL('./fixtures/', import.meta.url)
const load = n => readFileSync(new URL(n, F), 'utf8')
const BLURRED = load('twitter-guest-blurred-tombstone.json')
const YTDLP_QID = JSON.parse(load('twitter-ytdlp-qid-video.json'))
const TEXT_SYND = load('twitter-text.json')
const SYND_TOMB = '{"__typename":"TweetTombstone","tombstone":{}}'
const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'

/** CONSTRUCTED (see the file note): the captured yt-dlp-qid answer, renamed to `id`, then edited. */
const answerFor = (id, edit = () => {}) => {
  const j = structuredClone(YTDLP_QID)
  const r = j.data.tweetResult.result
  r.rest_id = id
  r.legacy.id_str = id
  r.legacy.conversation_id_str = id
  edit(r)
  return JSON.stringify(j)
}
const guestResult = result => JSON.stringify({ data: { tweetResult: { result } } })
const isLogin = url => url.startsWith('https://x.com/i/api/graphql/')
const acct = (k, extra = {}) => ({ label: `alt-${k}`, auth_token: `AUTH-CANARY-${k}`, ct0: `CT0-CANARY-${k}`, ...extra })
const pool = (...accts) => JSON.stringify(accts)

/**
 * X as the Worker meets a tweet. By default the syndication answer is the bare tombstone every gated tweet
 * gets and the guest answer is X's own age verdict. `login(cookie, url, init)` answers the logged-in read.
 * Every request is recorded with its headers.
 */
function stubX({ syndication = SYND_TOMB, guest = BLURRED, activate = { guest_token: 'GT-FIXTURE' }, login = () => new Response('', { status: 404 }) } = {}) {
  resetGuestToken()
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u)
    const headers = new Headers(init.headers ?? {})
    asked.push({ url, headers, init, cookie: headers.get('cookie') })
    if (isLogin(url)) return login(headers.get('cookie') ?? '', url, init)
    if (url.includes('cdn.syndication.twimg.com')) return new Response(syndication, { status: 200 })
    if (url.includes('guest/activate.json')) return Response.json(activate)
    if (url.includes('/TweetResultByRestId')) return new Response(guest, { status: 200 })
    return new Response('', { status: 404 })
  }
  const restore = () => { globalThis.fetch = real }
  restore.asked = asked
  restore.logins = () => asked.filter(a => isLogin(a.url))
  return restore
}

const ok = id => () => new Response(answerFor(id), { status: 200, headers: { 'content-type': 'application/json' } })
const unauthenticated = () => Response.json({ errors: [{ code: 32, message: 'Could not authenticate you.' }] }, { status: 401 })

const envWith = (secrets = {}) => {
  const points = []
  return { points, AE: { writeDataPoint(p) { points.push(p.blobs) } }, ASSETS: { async fetch() { return new Response('a') } }, ...secrets }
}
const xOutcomes = env => env.points.filter(b => b[0] === 'x').map(b => b[1])
const usedAccount = l => /AUTH-CANARY-([^;]+)/.exec(l.cookie ?? '')?.[1]

/** A clock that moves only when told, so the ceiling and the bench are decided by the test, not by speed. */
function frozenClock() {
  const realNow = Date.now
  let t = realNow()
  Date.now = () => t
  return { step(ms) { t += ms }, restore() { Date.now = realNow } }
}

// ── The pure halves.

test('X\'S OWN AGE VERDICT IS THE ONLY GATE THAT SPENDS AN ACCOUNT, and an age DEFAULT is not one', () => {
  /**
   * guestGateReason calls a bare tombstone age, and fetchTwitter calls a guest path that did not answer age,
   * because that is the right card to draw. It is the wrong reason to spend an account: a deleted tweet
   * answers a tombstone too. xAgeVerdict is true only where X names the gate in its own words.
   */
  const captured = JSON.parse(BLURRED).data.tweetResult.result
  assert.equal(xAgeVerdict(captured), true, 'the captured "Age-restricted adult content" tombstone')
  assert.equal(xAgeVerdict({ __typename: 'TweetUnavailable', reason: 'NsfwLoggedOut' }), true, 'yt-dlp\'s NSFW reason')
  const not = [
    { __typename: 'TweetTombstone' },
    { __typename: 'TweetTombstone', tombstone: {} },
    // SYNTHETIC, in the words fetch.ts records for a nonexistent id (measured 2026-08-28).
    { __typename: 'TweetTombstone', tombstone: { text: { text: 'This Post is from an account that no longer exists. Learn more' } } },
    { __typename: 'TweetTombstone', tombstone: { text: { text: 'This Post is from an account you don’t have access to. It is protected.' } } },
    { __typename: 'TweetUnavailable', reason: 'Protected' },
    { __typename: 'TweetUnavailable', reason: 'Suspended' },
    { __typename: 'TweetUnavailable' },
    // A real tweet that SAYS the words. Its text is the author's, never X's verdict.
    { __typename: 'Tweet', legacy: { full_text: 'Age-restricted adult content. To view this media, log in' }, tombstone: { text: { text: 'Age-restricted adult content' } } },
    null, undefined, 42, 'Age-restricted adult content', [], {},
  ]
  for (const r of not) assert.equal(xAgeVerdict(r), false, JSON.stringify(r))
})

test('ONLY AN ID\'S ONE SPELLING IS READ: a padded or out-of-range id would be a fresh memo key and a guaranteed miss', () => {
  for (const good of ['20', '1884695849596576004', '9223372036854775807', '1']) assert.equal(canonicalTweetId(good), true, good)
  for (const bad of ['01884695849596576004', '0', '', '+1884695849596576004', ' 1884695849596576004', '1884695849596576004 ',
    '1884695849596576004a', '9223372036854775808', '18846958495965760041', '1e18', '0x10', null, 20, undefined]) {
    assert.equal(canonicalTweetId(bad), false, String(bad))
  }
})

test('a dead session is read off X\'s error CODE or a login redirect, and a rate limit, a bare 403 or HTML is a miss', () => {
  /**
   * `login_dead` tells the operator to throw an account away, so it needs X to say so. The codes are
   * twscrape's (queue_client.py `_check_rep`): 32 "Could not authenticate you", 64 suspended, 326 locked;
   * gallery-dl v1.32.21 aborts on the first message and calls a locked account "temporarily locked".
   */
  const dead = [
    { errors: [{ code: 32, message: 'Could not authenticate you.' }] },
    { errors: [{ code: 64, message: 'Your account is suspended and is not permitted to access this feature.' }] },
    { errors: [{ code: 326, message: 'Authorization: Denied by access control' }] },
    { errors: [{ message: 'To protect our users from spam and other malicious activity, this account is temporarily locked.' }] },
    { errors: [{ code: 0, message: 'Could not authenticate you' }] },
  ]
  for (const j of dead) assert.equal(twitterSessionDead(j), true, JSON.stringify(j))
  const alive = [
    { errors: [{ code: 88, message: 'Rate limit exceeded.' }] },
    { errors: [{ code: 353, message: 'This request requires a matching csrf cookie and header.' }] },
    { errors: [{ code: 0, message: 'Dependency: Unspecified' }] },
    { errors: [{ message: 'You are not authorized to view this Tweet.' }] },
    { errors: [] }, { errors: 'Could not authenticate you' }, { errors: [null, 32] }, {}, null, 42, [],
  ]
  for (const j of alive) assert.equal(twitterSessionDead(j), false, JSON.stringify(j))

  const ref = { p: 'x', id: '1890000000000000001' }
  const read = a => twitterLoggedInRead(a, ref).kind
  assert.equal(read({ status: 302, redirect: '/i/flow/login', body: '' }), 'dead')
  assert.equal(read({ status: 302, redirect: '/login', body: '' }), 'dead')
  assert.equal(read({ status: 401, redirect: '', body: JSON.stringify(dead[0]) }), 'dead')
  for (const a of [
    { status: 429, redirect: '', body: JSON.stringify(alive[0]) },
    { status: 429, redirect: '', body: '<!DOCTYPE html><html></html>' },
    { status: 403, redirect: '', body: '' },
    { status: 200, redirect: '', body: '<!DOCTYPE html><html class="logged-out"><body>Log in to X</body></html>' },
    { status: 404, redirect: '', body: '' },
    { status: 302, redirect: '/', body: '' },
    { status: 302, redirect: '/home', body: '' },
    { status: 200, redirect: '', body: '{"data":{"tweetResult":{}}}' },
    { status: 200, redirect: '', body: guestResult({ __typename: 'TweetUnavailable', reason: 'Protected' }) },
    { status: 200, redirect: '', body: answerFor('1890000000000000999') },
    null, undefined, {}, 'x', { body: 42 },
  ]) assert.equal(read(a), 'miss', JSON.stringify(a)?.slice(0, 120))
})

test('WITHHELD IS ONLY WHAT IS ABOUT THE ACCOUNT: an Nsfw reason or the age tombstone again; what belongs to one tweet is a card or a miss', () => {
  /**
   * REWRITTEN 2026-11-29 after review. This pinned three more answers as withheld: any tombstone, a tweet
   * with no media of its own, and a video with no mp4. The caller benches an account on withheld, so one
   * ordinary tweet could take a healthy account out of turn for 15 minutes; review's repro benched the
   * only account on a text-only tweet, and the next, ordinary gated video got no read at all. The known
   * gated tweet the post-setup check uses (1884695849596576004) was captured as a quote with no media of
   * its own. Now only the two answers about the ACCOUNT are withheld, a tweet with no media is a card, and
   * a video Discord could not play or a tombstone that is not the age gate is a miss, which benches no one.
   */
  const ref = { p: 'x', id: '1890000000000000002' }
  const read = body => twitterLoggedInRead({ status: 200, redirect: '', body }, ref).kind
  assert.equal(read(guestResult({ __typename: 'TweetUnavailable', reason: 'NsfwViewerHasNoStatedAge' })), 'withheld', 'yt-dlp 2026.11.23 names this one')
  assert.equal(read(guestResult({ __typename: 'TweetUnavailable', reason: 'NsfwLoggedOut' })), 'withheld')
  assert.equal(read(BLURRED), 'withheld', 'the same age tombstone a guest gets, now given to the account')
  assert.equal(read(answerFor(ref.id)), 'card')
  assert.equal(read(answerFor(ref.id, r => { delete r.legacy.extended_entities })), 'card',
    'a gated tweet with no media of its own (text-only, a link card, media removed) is drawn as what X showed')
  const quoteOnly = JSON.parse(load('twitter-guest-visibility.json'))
  quoteOnly.data.tweetResult.result.tweet.quoted_status_result = { result: YTDLP_QID.data.tweetResult.result }
  assert.equal(twitterLoggedInRead({ status: 200, redirect: '', body: JSON.stringify(quoteOnly) }, { p: 'x', id: '1884695849596576004' }).kind, 'card',
    'the post-setup tweet\'s captured shape (a quote with no media of its own), its quoted tweet given a video')
  assert.equal(twitterLoggedInRead({ status: 200, redirect: '', body: load('twitter-guest-visibility.json') }, { p: 'x', id: '1884695849596576004' }).kind, 'card',
    'and as captured, its quoted tweet a tombstone: X showed the text, so the text is drawn')
  assert.equal(read(answerFor(ref.id, r => { r.legacy.extended_entities.media[0].video_info.variants = r.legacy.extended_entities.media[0].video_info.variants.filter(v => v.content_type !== 'video/mp4') })),
    'miss', 'a video with only its HLS playlist is not a card (mediaFrom would quietly make it a still), and it blames no account')
  for (const text of ['This Post is from an account that no longer exists. Learn more', 'This Post is unavailable.', ''])
    assert.equal(read(guestResult({ __typename: 'TweetTombstone', tombstone: { text: { text } } })), 'miss', `a tombstone that is not the age gate: ${text}`)
  assert.equal(read(guestResult({ __typename: 'TweetTombstone' })), 'miss')
  // CONTENT FIRST: yt-dlp ignores "Dependency: Unspecified" beside a good answer, and so does this.
  const withNoise = JSON.parse(answerFor(ref.id))
  withNoise.errors = [{ code: 32, message: 'Dependency: Unspecified' }]
  assert.equal(read(JSON.stringify(withNoise)), 'card', 'a tweet that is this tweet is a card even beside an errors array')
})

test('the logged-in answer\'s author is on user.legacy for yt-dlp\'s qid, and the card reads it there (a real capture)', () => {
  /**
   * Measured residentially with a guest token on 2026-11-29: yt-dlp 2026.11.23's qid answers with
   * screen_name, name and the avatar on `user.legacy` and no `user.core` or `user.avatar`. buildGuest read
   * only `core`, which would have drawn every logged-in card with no author and a /i/status/ link.
   */
  const ref = { p: 'x', id: '1491475671058681863' }
  const post = fromGuest(YTDLP_QID, ref)
  assert.ok(post)
  assert.equal(post.author.handle, 'NASA')
  assert.equal(post.author.name, YTDLP_QID.data.tweetResult.result.core.user_results.result.legacy.name)
  assert.match(post.author.avatar, /^https:\/\/pbs\.twimg\.com\/profile_images\//)
  assert.equal(post.canonical, `https://x.com/NASA/status/${ref.id}`)
  const video = post.media.find(m => m.kind === 'video')
  assert.match(video?.url ?? '', /^https:\/\/video\.twimg\.com\/.+\.mp4/, JSON.stringify(post.media))
  // The guest shape keeps reading `core` first.
  const guest = JSON.parse(load('twitter-guest-tweet.json'))
  guest.data.tweetResult.result.core.user_results.result.legacy.screen_name = 'not_this_one'
  assert.equal(fromGuest(guest, { p: 'x', id: '20' }).author.handle, 'jack')
})

test('THE GUEST PATH GETS THE SAME FALLBACK: a guest answer with its author only on user.legacy is no longer authorless', () => {
  /**
   * buildGuest is shared, so the user.legacy fallback runs on every guest-path tweet too, not only on the
   * logged-in read. Before 2026-11-29 a guest answer in that shape drew a card named by nobody, linked to
   * /i/status/{id}; now it gets its author. Pinned through normalizeTwitter with source `guest`, the entry
   * the worker calls for a guest answer, so the change is visible as a guest-path change. A guest answer
   * that carries `user.core` is unchanged (the test above).
   */
  const guest = JSON.parse(load('twitter-guest-tweet.json'))
  const user = guest.data.tweetResult.result.core.user_results.result
  delete user.core
  delete user.avatar
  user.legacy.screen_name = 'jack'
  user.legacy.name = 'jack (legacy)'
  user.legacy.profile_image_url_https = 'https://pbs.twimg.com/profile_images/1/legacy_normal.jpg'
  const post = normalizeTwitter({ source: 'guest', data: guest }, { p: 'x', id: '20' })
  assert.equal(post.author.handle, 'jack')
  assert.equal(post.author.name, 'jack (legacy)')
  assert.equal(post.author.avatar, 'https://pbs.twimg.com/profile_images/1/legacy_normal.jpg')
  assert.equal(post.canonical, 'https://x.com/jack/status/20')
})

test('twitterSession makes the two header values from an entry, and refuses a value a header could not carry', () => {
  assert.deepEqual(twitterSession(acct('S')), { cookie: 'auth_token=AUTH-CANARY-S; ct0=CT0-CANARY-S', csrf: 'CT0-CANARY-S' })
  for (const bad of [
    { auth_token: 'AUTH-CANARY\nS', ct0: 'CT0-CANARY-S' }, { auth_token: 'AUTH CANARY', ct0: 'CT0' },
    { auth_token: 'AUTH;CANARY', ct0: 'CT0' }, { auth_token: 'AUTH', ct0: 'CT0\u0000' }, { auth_token: 'AUTH' },
    { ct0: 'CT0' }, { auth_token: '', ct0: 'CT0' }, { auth_token: 7, ct0: 'CT0' }, null, undefined, {},
  ]) assert.equal(twitterSession(bad), null, JSON.stringify(bad))
})

// ── The read, through the real dispatcher.

test('THE ACCOUNT IS SPENT ONLY ON X\'S OWN AGE VERDICT: never on an ordinary, deleted, protected, suspended or unreadable tweet', async () => {
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('G')) })
  const cases = [
    ['an ordinary tweet', '1890000000000000101', { syndication: TEXT_SYND }],
    ['a bare tombstone (the age default)', '1890000000000000102', { guest: guestResult({ __typename: 'TweetTombstone' }) }],
    ['a deleted account', '1890000000000000103', { guest: guestResult({ __typename: 'TweetTombstone', tombstone: { text: { text: 'This Post is from an account that no longer exists. Learn more' } } }) }],
    ['a protected account', '1890000000000000104', { guest: guestResult({ __typename: 'TweetUnavailable', reason: 'Protected' }) }],
    ['a suspended account', '1890000000000000105', { guest: guestResult({ __typename: 'TweetUnavailable', reason: 'Suspended' }) }],
    ['no guest answer at all', '1890000000000000106', { activate: {} }],
    ['a tweet that only SAYS the words', '1890000000000000107', { guest: answerFor('1890000000000000107', r => { r.legacy.full_text = 'Age-restricted adult content. To view this media, you’ll need to log in to X.' }) }],
    ['a padded spelling of a gated id', '01890000000000000108', {}],
  ]
  for (const [what, id, shape] of cases) {
    const restore = stubX({ ...shape, login: ok(id) })
    try {
      await liveFetchPost({ p: 'x', id }, env, 'discord')
      assert.equal(restore.logins().length, 0, `${what}: no account`)
    } finally { restore() }
  }
  assert.ok(!xOutcomes(env).some(o => o.startsWith('login_')), `no read was due: ${JSON.stringify(xOutcomes(env))}`)
  assert.ok(!xOutcomes(env).includes('pool_unused'), 'and pool_unused counts none of them: no account could have helped')
  for (const [what, id, guest] of [
    ['X\'s tombstone', '1890000000000000109', BLURRED],
    ['NsfwLoggedOut', '1890000000000000110', guestResult({ __typename: 'TweetUnavailable', reason: 'NsfwLoggedOut' })],
  ]) {
    const restore = stubX({ guest, login: ok(id) })
    try {
      assert.ok(await liveFetchPost({ p: 'x', id }, env, 'discord'), what)
      assert.equal(restore.logins().length, 1, `${what}: exactly one read`)
    } finally { restore() }
  }
})

test('the verdict with an account in the pool: one read in yt-dlp 2026.11.23\'s shape, and an ordinary card rated 18+', async () => {
  resetXLoginForTests()
  const id = '1890000000000000201'
  const env = envWith({ X_ACCOUNTS: pool(acct('M')) })
  const restore = stubX({ login: ok(id) })
  const report = {}
  try {
    const post = await liveFetchPost({ p: 'x', id }, env, 'discord', report)
    assert.ok(post, 'a card, not the 🔞 wall')
    assert.equal(post.adult, true, 'drawn only after X\'s age verdict, so it carries the 18+ rating, which no card labels')
    assert.equal(post.sensitive, false, 'sensitive is what the normalizer set')
    assert.equal(post.author.handle, 'NASA', 'the author read off user.legacy')
    assert.ok(post.media.some(m => m.kind === 'video' && /^https:\/\/video\.twimg\.com\//.test(m.url)), JSON.stringify(post.media))
    assert.equal(report.reason, undefined, 'no gate rides out on the report: the post rendered')
    const [read, ...more] = restore.logins()
    assert.equal(more.length, 0, 'ONE read')
    const u = new URL(read.url)
    // yt-dlp 2026.11.23: _GRAPHQL_API_BASE + TwitterIE._GRAPHQL_ENDPOINT, the query from _build_graphql_query.
    assert.equal(`${u.origin}${u.pathname}`, 'https://x.com/i/api/graphql/2ICDjqPd81tulZcYrtpTuQ/TweetResultByRestId')
    assert.deepEqual(JSON.parse(u.searchParams.get('variables')), { tweetId: id, withCommunity: false, includePromotedContent: false, withVoice: false })
    assert.deepEqual(JSON.parse(u.searchParams.get('features')), {
      creator_subscriptions_tweet_preview_api_enabled: true, tweetypie_unmention_optimization_enabled: true,
      responsive_web_edit_tweet_api_enabled: true, graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true, longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: false, tweet_awards_web_tipping_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true, standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      longform_notetweets_rich_text_read_enabled: true, longform_notetweets_inline_media_enabled: true,
      responsive_web_graphql_exclude_directive_enabled: true, verified_phone_label_enabled: false,
      responsive_web_media_download_video_enabled: false, responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true, responsive_web_enhance_cards_enabled: false,
    })
    assert.deepEqual(JSON.parse(u.searchParams.get('fieldToggles')), { withArticleRichContentState: false })
    assert.equal(read.init.method ?? 'GET', 'GET')
    assert.equal(read.init.redirect, 'manual', 'a login redirect is read, not followed, and the cookie goes nowhere else')
    assert.ok(read.init.signal, 'and it has a deadline')
    // yt-dlp 2026.11.23 _set_base_headers + the logged-in update in _call_api, verbatim.
    assert.match(read.headers.get('authorization'), /^Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAA/)
    assert.equal(read.headers.get('x-csrf-token'), 'CT0-CANARY-M', 'x-csrf-token is the ct0')
    assert.equal(read.headers.get('x-twitter-auth-type'), 'OAuth2Session')
    assert.equal(read.headers.get('x-twitter-client-language'), 'en')
    assert.equal(read.headers.get('x-twitter-active-user'), 'yes')
    assert.equal(read.cookie, 'auth_token=AUTH-CANARY-M; ct0=CT0-CANARY-M')
    assert.equal(read.headers.get('x-guest-token'), null, 'yt-dlp sends no guest token when logged in')
    const got = xOutcomes(env)
    assert.deepEqual(got, ['login_recovered'], 'no gate counter, no pool_unused, for a post that rendered')
  } finally { restore() }
})

test('ROTATION: two gated tweets in a row use two accounts, and an account X calls dead is not shown to X again', async () => {
  resetXLoginForTests()
  {
    const env = envWith({ X_ACCOUNTS: pool(acct('RA'), acct('RB')) })
    const used = []
    for (const id of ['1890000000000000301', '1890000000000000302']) {
      const restore = stubX({ login: ok(id) })
      try {
        await liveFetchPost({ p: 'x', id }, env, 'discord')
        used.push(...restore.logins().map(usedAccount))
      } finally { restore() }
    }
    assert.equal(used.length, 2)
    assert.notEqual(used[0], used[1], `both accounts carry the load: ${used}`)
  }
  resetXLoginForTests()
  {
    const env = envWith({ X_ACCOUNTS: pool(acct('DEAD'), acct('LIVE')) })
    const seen = []
    // A minute apart, so the 3-a-minute ceiling never decides one, and all inside the 15-minute bench.
    // Round-robin with no bench would show the dead account two or three times in five, from either start.
    const clock = frozenClock()
    try {
      for (let i = 0; i < 5; i++) {
        clock.step(61_000)
        const id = `18900000000000003${10 + i}`
        const restore = stubX({ login: cookie => (cookie.includes('AUTH-CANARY-DEAD') ? unauthenticated() : ok(id)()) })
        try {
          const post = await liveFetchPost({ p: 'x', id }, env, 'discord')
          seen.push({ dead: usedAccount(restore.logins()[0] ?? {}) === 'DEAD', card: !!post })
        } finally { restore() }
      }
    } finally { clock.restore() }
    assert.equal(seen.filter(s => s.dead).length, 1, `the dead account is shown to X once, then benched: ${JSON.stringify(seen)}`)
    const deathAt = seen.findIndex(s => s.dead)
    assert.equal(seen[deathAt].card, false, 'the tweet the dead account read falls back to the 🔞 wall')
    assert.ok(seen.slice(deathAt + 1).every(s => s.card), 'every gated tweet after it goes to the live account and renders')
    assert.equal(xOutcomes(env).filter(o => o === 'login_dead').length, 1)
  }
})

test('A DEAD SESSION FALLS BACK TO TODAY\'S 🔞 CARD and counts login_dead beside the gate\'s own counters', async () => {
  resetXLoginForTests()
  const id = '1890000000000000401'
  const env = envWith({ X_ACCOUNTS: pool(acct('X')) })
  const restore = stubX({ login: () => new Response(null, { status: 302, headers: { location: 'https://x.com/i/flow/login?redirect_after_login=%2Fi%2Fapi' } }) })
  const report = {}
  try {
    assert.equal(await liveFetchPost({ p: 'x', id }, env, 'discord', report), null)
    assert.equal(report.reason, 'age_restricted', 'the route renders the 🔞 wall exactly as before')
    assert.deepEqual(xOutcomes(env).sort(), ['age_restricted', 'login_dead', 'pool_unused'])
  } finally { restore() }
})

test('WITHHELD FROM THE ACCOUNT: the 🔞 card, login_withheld (not dead, not a miss), and the account is benched', async () => {
  /**
   * UNMEASURED: X may keep adult media from an account that is logged in and alive (no stated age, the
   * sensitive-media setting off, an unverified age, a country). Whatever the reason it is the account's, so
   * the next gated tweet would be withheld from it too, and benching hands that tweet to the rest of the pool.
   *
   * REWRITTEN 2026-11-29 after review: two of the four variants this ran (the tweet without its media, and a
   * video with no mp4) belong to the tweet, not the account. They moved to the next test, which pins that
   * they bench no one.
   */
  const variants = [
    ['an Nsfw reason', () => new Response(guestResult({ __typename: 'TweetUnavailable', reason: 'NsfwViewerHasNoStatedAge' }), { status: 200 })],
    ['the age tombstone again', () => new Response(BLURRED, { status: 200 })],
  ]
  let n = 0
  for (const [what, answer] of variants) {
    resetXLoginForTests()
    const id = `18900000000000005${String(n++).padStart(2, '0')}`
    const env = envWith({ X_ACCOUNTS: pool(acct('W')) })
    const restore = stubX({ login: () => answer(id) })
    const report = {}
    try {
      assert.equal(await liveFetchPost({ p: 'x', id }, env, 'discord', report), null, what)
      assert.equal(report.reason, 'age_restricted', `${what}: the 🔞 card`)
      assert.deepEqual(xOutcomes(env).sort(), ['age_restricted', 'login_withheld', 'pool_unused'], what)
    } finally { restore() }
  }
  // The bench: W withholds, L draws. Five tweets a minute apart: W is asked once.
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('W'), acct('L')) })
  const clock = frozenClock()
  const seen = []
  try {
    for (let i = 0; i < 5; i++) {
      clock.step(61_000)
      const id = `18900000000000005${50 + i}`
      const restore = stubX({ login: cookie => (cookie.includes('AUTH-CANARY-W') ? new Response(BLURRED, { status: 200 }) : ok(id)()) })
      try {
        await liveFetchPost({ p: 'x', id }, env, 'discord')
        seen.push(usedAccount(restore.logins()[0] ?? {}))
      } finally { restore() }
    }
  } finally { clock.restore() }
  assert.equal(seen.filter(a => a === 'W').length, 1, `the withholding account is asked once, then benched: ${seen}`)
  assert.ok(!xOutcomes(env).includes('login_dead'), 'and never called dead: it works, its settings do not')
})

test('WHAT BELONGS TO ONE TWEET BENCHES NO ONE: a text-only gated tweet is a card, an unplayable video or another tombstone a miss, and the only account reads the next tweet', async () => {
  /**
   * Review's repro (2026-11-29), with one account: a gated tweet whose logged-in answer had no media benched
   * the account, and the next ordinary gated video a minute later got no read and the 🔞 card. Each case
   * here is followed by an ordinary gated video read by the same, only account.
   */
  const cases = [
    ['a text-only tweet', id => answerFor(id, r => { delete r.legacy.extended_entities; r.legacy.entities.media = [] }), true, 'login_recovered'],
    ['a video with no mp4', id => answerFor(id, r => { for (const m of r.legacy.extended_entities.media) m.video_info.variants = [] }), false, 'login_miss'],
    ['a tombstone that is not the age gate', () => guestResult({ __typename: 'TweetTombstone', tombstone: { text: { text: 'This Post is from an account that no longer exists. Learn more' } } }), false, 'login_miss'],
  ]
  let n = 0
  for (const [what, body, drawn, outcome] of cases) {
    resetXLoginForTests()
    const env = envWith({ X_ACCOUNTS: pool(acct('ONE')) })
    const odd = `18900000000000006${String(n++).padStart(2, '0')}`
    const next = `18900000000000006${String(n++).padStart(2, '0')}`
    const clock = frozenClock()
    try {
      const r1 = stubX({ login: () => new Response(body(odd), { status: 200 }) })
      try {
        const post = await liveFetchPost({ p: 'x', id: odd }, env, 'discord')
        assert.equal(!!post, drawn, `${what}: ${drawn ? 'a card' : 'the 🔞 card'}`)
        if (post) {
          assert.equal(post.adult, true, `${what}: rated 18+`)
          assert.equal(post.media.length, 0, `${what}: drawn as X showed it, with no media`)
        }
        assert.equal(r1.logins().length, 1)
      } finally { r1() }
      clock.step(61_000)
      const r2 = stubX({ login: ok(next) })
      try {
        assert.ok(await liveFetchPost({ p: 'x', id: next }, env, 'discord'), `${what}: the next gated tweet still gets the account`)
        assert.equal(r2.logins().length, 1)
      } finally { r2() }
    } finally { clock.restore() }
    const got = xOutcomes(env)
    assert.ok(got.includes(outcome), `${what}: ${JSON.stringify(got)}`)
    assert.ok(!got.includes('login_withheld') && !got.includes('login_benched') && !got.includes('login_dead'), `${what}: ${JSON.stringify(got)}`)
  }
})

test('EVERY ACCOUNT BENCHED OR RESTING IS ITS OWN POINT: login_benched beside pool_unused, and no read', async () => {
  /**
   * Review (2026-11-29): with every account out of turn the read returned with no point at all, so
   * `x`/pool_unused rose alone and nothing said why. Instagram leaves that case to its METRICS.md row;
   * X counts it.
   */
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('B')) })
  const clock = frozenClock()
  try {
    const r1 = stubX({ login: unauthenticated })
    try { await liveFetchPost({ p: 'x', id: '1890000000000000651' }, env, 'discord') } finally { r1() }
    clock.step(61_000)
    const r2 = stubX({ login: ok('1890000000000000652') })
    const report = {}
    try {
      assert.equal(await liveFetchPost({ p: 'x', id: '1890000000000000652' }, env, 'discord', report), null)
      assert.equal(r2.logins().length, 0, 'the only account is benched, so X is not asked')
      assert.equal(report.reason, 'age_restricted')
    } finally { r2() }
  } finally { clock.restore() }
  assert.deepEqual(xOutcomes(env).filter(o => o.startsWith('login_')), ['login_dead', 'login_benched'])
  assert.equal(xOutcomes(env).filter(o => o === 'pool_unused').length, 2, 'both 🔞 cards still count pool_unused')
})

test('A RATE LIMIT IS A REST, NOT A DEATH: a 429 or remaining 0 parks the account until X\'s reset, at most 15 minutes', async () => {
  /**
   * twscrape's rule (queue_client.py `_check_rep`): remaining 0 with a reset, or a 429, locks the account
   * until the reset, or 15 minutes when there is none. gallery-dl waits on the same headers. A rest counts
   * nothing of its own; the 429 itself is login_miss.
   */
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('T')) })
  const clock = frozenClock()
  let reads = 0
  const once = async (id, login) => {
    const restore = stubX({ login })
    try {
      const post = await liveFetchPost({ p: 'x', id }, env, 'discord')
      reads += restore.logins().length
      return post
    } finally { restore() }
  }
  try {
    const resetIn = sec => String(Math.floor(Date.now() / 1000) + sec)
    assert.equal(await once('1890000000000000601', () => new Response('{"errors":[{"code":88,"message":"Rate limit exceeded."}]}', { status: 429, headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': resetIn(300) } })), null)
    assert.equal(reads, 1)
    assert.deepEqual(xOutcomes(env).filter(o => o.startsWith('login_')), ['login_miss'], 'a miss, never a death')
    clock.step(61_000)
    assert.equal(await once('1890000000000000602', ok('1890000000000000602')), null, 'inside the reset: no read')
    assert.equal(reads, 1)
    assert.deepEqual(xOutcomes(env).filter(o => o.startsWith('login_')), ['login_miss', 'login_benched'],
      'and the read that was due says why it was not made')
    clock.step(300_000)
    assert.ok(await once('1890000000000000603', ok('1890000000000000603')), 'after the reset: read again')
    assert.equal(reads, 2)
    // A card whose headers say none are left: the card is kept, and the account rests.
    clock.step(61_000)
    assert.ok(await once('1890000000000000604', () => new Response(answerFor('1890000000000000604'), { status: 200, headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': resetIn(120) } })))
    clock.step(61_000)
    assert.equal(await once('1890000000000000605', ok('1890000000000000605')), null, 'resting')
    assert.equal(reads, 3)
    // A reset ten hours out cannot park the account for ten hours.
    clock.step(120_000)
    assert.equal(await once('1890000000000000606', () => new Response('', { status: 429, headers: { 'x-rate-limit-reset': resetIn(36_000) } })), null)
    clock.step(16 * 60_000)
    assert.ok(await once('1890000000000000607', ok('1890000000000000607')), 'the bench is the ceiling on a rest')
    assert.equal(reads, 5)
    assert.ok(!xOutcomes(env).includes('login_dead'))
  } finally { clock.restore() }
})

test('a pool with no usable session makes no request and counts login_nojar, not login_dead', async () => {
  resetXLoginForTests()
  for (const [what, entries, unused] of [
    ['auth_token alone', [{ label: 'half', auth_token: 'AUTH-CANARY-H' }], false],
    ['a cookie jar where the pair belongs', [{ label: 'jar', cookies: '# Netscape HTTP Cookie File\n.x.com\tTRUE\t/\tTRUE\t0\tauth_token\tAUTH-CANARY-J\n' }], false],
    ['a pasted newline in the token', [acct('N', { auth_token: 'AUTH-CANARY-N\n' })], true],
  ]) {
    const id = `18900000000000007${what.length}`
    const env = envWith({ X_ACCOUNTS: JSON.stringify(entries) })
    const restore = stubX({ login: ok(id) })
    try {
      assert.equal(await liveFetchPost({ p: 'x', id }, env, 'discord'), null, what)
      assert.equal(restore.logins().length, 0, `${what}: X is shown nothing`)
      const got = xOutcomes(env)
      assert.ok(got.includes('login_nojar') && !got.includes('login_dead'), `${what}: ${JSON.stringify(got)}`)
      // pool_unused needs both halves present (twitterAccounts); a header-unsafe pair still has both.
      assert.equal(got.includes('pool_unused'), unused, `${what}: pool_unused`)
    } finally { restore() }
  }
})

test('AT MOST ONCE PER TWEET PER CACHE LIFETIME: a card is served from the post cache, a failure leaves a marker, and two at once share one read', async () => {
  resetXLoginForTests()
  const store = new Map()
  const cache = { async match(k) { const v = store.get(k); return v ? v.clone() : undefined }, async put(k, v) { store.set(k, v.clone()) } }
  const deps = {
    cache, fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const env = envWith({ X_ACCOUNTS: pool(acct('C')) })
  const view = id => handle(new Request(`https://mbedfx.app/i/status/${id}`, { headers: { 'user-agent': DISCORD } }), env, { waitUntil() {} }, deps)
    .then(r => r.text())

  const good = '1890000000000000801'
  const r1 = stubX({ login: ok(good) })
  try {
    await view(good)
    resetXLoginForTests()
    await view(good)
    assert.equal(r1.logins().length, 1, 'the second view is a post-cache hit (POST_TTL) and spends nothing')
  } finally { r1() }

  // The memo is cleared between views, so this is what ANOTHER isolate in the colo sees: the marker.
  const bad = '1890000000000000802'
  const r2 = stubX({ login: () => new Response('', { status: 404 }) })
  try {
    assert.match(await view(bad), /🔞 This post is age-restricted/)
    resetXLoginForTests()
    assert.match(await view(bad), /🔞 This post is age-restricted/)
    assert.equal(r2.logins().length, 1, 'a null is never cached, so the marker is what stops another isolate\'s read')
  } finally { r2() }
  const marker = [...store.keys()].find(k => k.includes('/xlogin/'))
  assert.ok(marker, 'the marker is in the post cache')
  assert.doesNotMatch(marker + await store.get(marker).clone().text(), /CANARY/, 'and it holds nothing about the account')

  const both = '1890000000000000803'
  const r3 = stubX({ login: ok(both) })
  try {
    const [a, b] = await Promise.all([
      liveFetchPost({ p: 'x', id: both }, env, 'discord'),
      liveFetchPost({ p: 'x', id: both }, env, 'discord'),
    ])
    assert.ok(a && b)
    assert.equal(r3.logins().length, 1, 'the head and the activity fetch arriving together make one read')
  } finally { r3() }
})

test('ONE READ PER TWEET WITHOUT THE CACHE API: the memo holds a card and a miss, also after the first read has finished', async () => {
  /**
   * Cloudflare's Cache API does nothing on *.workers.dev, so there the post cache and the marker hold
   * nothing, and every /_media request on a fresh paste re-runs the x arm. Sequential here, never resolved
   * in the same tick, so it is the memo and not the in-flight map that holds.
   */
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('W')) })
  const nothing = { async match() { return undefined }, async put() {} }
  const deps = {
    cache: nothing, fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const good = '1890000000000000901'
  const r1 = stubX({ login: ok(good) })
  try {
    const first = await liveFetchPost({ p: 'x', id: good }, env, 'discord')
    assert.ok(first)
    for (let i = 0; i < 4; i++) {
      const again = await liveFetchPost({ p: 'x', id: good }, env, 'discord', undefined, undefined, undefined, undefined, nothing)
      assert.deepEqual(again?.media, first.media, 'the same card, from memory')
    }
    await handle(new Request(`https://mbedfx.app/i/status/${good}`, { headers: { 'user-agent': DISCORD } }), env, { waitUntil() {} }, deps)
    assert.equal(r1.logins().length, 1, 'six loads of one tweet, one read')
    first.text = 'CHANGED BY A CALLER'
    const later = await liveFetchPost({ p: 'x', id: good }, env, 'discord')
    assert.notEqual(later.text, 'CHANGED BY A CALLER', 'each caller gets its own copy of the remembered card')
  } finally { r1() }
  const bad = '1890000000000000902'
  const r2 = stubX({ login: () => new Response('', { status: 404 }) })
  try {
    for (let i = 0; i < 3; i++) assert.equal(await liveFetchPost({ p: 'x', id: bad }, env, 'discord', undefined, undefined, undefined, undefined, nothing), null)
    assert.equal(r2.logins().length, 1, 'a miss is remembered too')
  } finally { r2() }
})

test('A CEILING ACROSS TWEETS: three reads a minute and twenty an hour per isolate, then the 🔞 card with no read, counted login_capped', async () => {
  /**
   * /_card and /_api/v1 are public, so without a ceiling anyone could spend the account once per distinct
   * gated tweet as fast as they could name one. Production: about 50 gated cards a day across every colo.
   */
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('Q')) })
  let reads = 0
  const run = async id => {
    const restore = stubX({ login: ok(id) })
    const report = {}
    try {
      const post = await liveFetchPost({ p: 'x', id }, env, 'discord', report)
      reads += restore.logins().length
      return { post, report }
    } finally { restore() }
  }
  for (const id of ['1890000000000001001', '1890000000000001002', '1890000000000001003']) assert.ok((await run(id)).post)
  const over = await run('1890000000000001004')
  assert.equal(reads, 3, 'the fourth tweet in a minute is not read')
  assert.equal(over.post, null)
  assert.equal(over.report.reason, 'age_restricted', 'it gets the 🔞 card')
  assert.deepEqual(xOutcomes(env).filter(o => o === 'login_capped'), ['login_capped'])

  resetXLoginForTests()
  const clock = frozenClock()
  reads = 0
  try {
    const got = []
    for (let i = 0; i < 22; i++) {
      clock.step(61_000)
      got.push(!!(await run(`18900000000000011${String(i).padStart(2, '0')}`)).post)
    }
    assert.equal(reads, 20, 'twenty reads in an hour, then none')
    assert.deepEqual(got.slice(20), [false, false])
    clock.step(3_600_000)
    assert.ok((await run('1890000000000001199')).post, 'and the next hour reads again')
  } finally { clock.restore() }
})

test('THE READ TAKES WHAT IS LEFT OF THE WHOLE BUDGET: too little and it is skipped as login_late, some and it is cut to that', async () => {
  /**
   * The bot head awaits getPost with no deadline of its own, and this read follows syndication, a guest
   * activation and the guest query, so a fixed 2.5 s here could push the card past Discord's patience.
   */
  resetXLoginForTests()
  const env = envWith({ X_ACCOUNTS: pool(acct('L')) })
  const late = '1890000000000001201'
  const r1 = stubX({ login: ok(late) })
  try {
    const report = {}
    assert.equal(await liveFetchPost({ p: 'x', id: late }, env, 'discord', report, undefined, 100), null)
    assert.equal(r1.logins().length, 0, '100 ms of budget is less than the read is allowed to start with')
    assert.equal(report.reason, 'age_restricted')
    assert.ok(xOutcomes(env).includes('login_late'))
  } finally { r1() }
  const slow = '1890000000000001202'
  const r2 = stubX({
    login: (_cookie, _url, init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason))),
  })
  // Node's AbortSignal.timeout timer does not hold the event loop open, so this one does until the end.
  const keepAlive = setTimeout(() => {}, 5000)
  try {
    const started = Date.now()
    assert.equal(await liveFetchPost({ p: 'x', id: slow }, env, 'discord', {}, undefined, 1200), null)
    const took = Date.now() - started
    assert.ok(took < 2100, `the read was cut to the ~1200 ms left, not X_LOGIN_MS (2500): took ${took} ms`)
    assert.equal(r2.logins().length, 1)
    assert.ok(xOutcomes(env).includes('login_miss'))
  } finally { clearTimeout(keepAlive); r2() }
})

test('THE VIDEO GOES THROUGH /_media LIKE ANY X VIDEO: a 302 to video.twimg.com, with nothing of the account in it', async () => {
  /**
   * The cookie is scoped to x.com, so even yt-dlp never sends it to twimg.com, and Discord fetches the 302
   * target with none. UNMEASURED for a gated tweet's media: no logged-in answer exists to try. The recon
   * measured video.twimg.com unsigned and cookie-free for public tweets (2026-07-19).
   */
  resetXLoginForTests()
  const id = '1890000000000001301'
  const env = envWith({ X_ACCOUNTS: pool(acct('V')) })
  const store = new Map()
  const deps = {
    cache: { async match(k) { const v = store.get(k); return v ? v.clone() : undefined }, async put(k, v) { store.set(k, v.clone()) } },
    fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const restore = stubX({ login: ok(id) })
  try {
    const res = await handle(new Request(`https://mbedfx.app/_media/x%3A${id}/0`, { headers: { 'user-agent': DISCORD } }), env, { waitUntil() {} }, deps)
    assert.equal(res.status, 302)
    const loc = res.headers.get('location')
    assert.match(loc, /^https:\/\/video\.twimg\.com\/.+\.mp4/)
    assert.doesNotMatch(loc, /CANARY/)
    assert.ok(restore.asked.every(a => !a.url.includes('twimg.com/') || !a.cookie), 'no request with a cookie goes to a twimg host')
    assert.equal(restore.logins().length, 1)
  } finally { restore() }
})

test('NO TOKEN IN ANY OUTPUT OR LOG: not a card, the API, a header, a counter, a console line, a url, the post cache or R2', async () => {
  /**
   * The property that cannot be recovered after it is broken: an auth_token in a log or a cache is a session
   * anyone holding that copy can use, until somebody notices and revokes it. Every surface this request
   * reaches is captured and searched for both canaries.
   */
  resetXLoginForTests()
  const CANARIES = /AUTH-CANARY|CT0-CANARY/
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
  const env = envWith({ X_ACCOUNTS: pool(acct('Z')), MEDIA_CACHE: r2 })
  const said = []
  const real = {}
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    real[k] = console[k]
    console[k] = (...a) => { said.push(a.map(String).join(' ')) }
  }
  const outputs = []
  const allAsked = []
  try {
    for (const [id, login] of [
      ['1890000000000001401', ok('1890000000000001401')],
      // A throw carrying the token in its message, the way undici words a header it refuses.
      ['1890000000000001402', () => { throw new TypeError('Headers.append: "auth_token=AUTH-CANARY-Z; ct0=CT0-CANARY-Z" is an invalid header value.') }],
      ['1890000000000001403', () => new Response(BLURRED, { status: 200 })],
      ['1890000000000001404', unauthenticated],
    ]) {
      resetXLoginForTests()
      const restore = stubX({ login })
      try {
        for (const req of [
          new Request(`https://mbedfx.app/i/status/${id}`, { headers: { 'user-agent': DISCORD } }),
          new Request(`https://mbedfx.app/_api/v1?url=${encodeURIComponent(`https://x.com/i/status/${id}`)}`),
          new Request(`https://mbedfx.app/_media/x%3A${id}/0`, { headers: { 'user-agent': DISCORD } }),
        ]) {
          const res = await handle(req, env, { waitUntil() {} }, deps)
          outputs.push(JSON.stringify([...res.headers]), await res.text())
        }
        allAsked.push(...restore.asked)
      } finally { restore() }
    }
    resetXLoginForTests()
    const restore = stubX({ login: ok('1890000000000001405') })
    try {
      const post = await liveFetchPost({ p: 'x', id: '1890000000000001405' }, env, 'discord')
      assert.ok(post, 'a card to serialize')
      outputs.push(serializePost(post))
      allAsked.push(...restore.asked)
    } finally { restore() }
  } finally {
    for (const k of Object.keys(real)) console[k] = real[k]
  }
  // The read really was made with the pair, or the absence below proves nothing.
  const carried = allAsked.filter(a => CANARIES.test(a.cookie ?? '') || CANARIES.test(a.headers.get('x-csrf-token') ?? ''))
  assert.equal(carried.length, 5, 'the pair went out once per tweet: four through handle(), one direct')
  assert.ok(carried.every(a => isLogin(a.url)), 'and only to x.com/i/api/graphql/, on no other request')
  assert.ok(allAsked.every(a => !CANARIES.test(a.url)), 'never in a url')
  assert.ok(allAsked.filter(a => !isLogin(a.url)).every(a => !CANARIES.test([...a.headers].join('\n'))), 'never in another request\'s headers')
  assert.ok(outputs.join('').includes('NASA'), 'the outputs are real cards')
  assert.doesNotMatch(outputs.join('\n'), CANARIES, 'no card, API answer or response header')
  assert.doesNotMatch(JSON.stringify(env.points), CANARIES, 'no counter')
  assert.doesNotMatch(said.join('\n'), CANARIES, 'no console line')
  assert.doesNotMatch(written.join('\n'), CANARIES, 'no post-cache or R2 write')
})
