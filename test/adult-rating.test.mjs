import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handle } from '../src/worker.ts'
import { route } from '../src/router.ts'
import { refKey } from '../src/refkey.ts'
import { encodeStatusId } from '../src/statusid.ts'
import { render } from '../src/render/index.ts'
import { toMastodonStatus } from '../src/render/mastodon.ts'
import { galleryCardJson, takesGalleryCard } from '../src/render/componentembed.ts'
import { isAdult, isSensitive } from '../src/render/embed.ts'
import { normalizeYouTube, withAgeNote } from '../src/platforms/youtube/normalize.ts'
import { withNoVideoNote } from '../src/platforms/instagram/normalize.ts'
import { normalizeReddit } from '../src/platforms/reddit/normalize.ts'
import { fromGuest, fromSyndication } from '../src/platforms/twitter/normalize.ts'
import { normalizeBluesky } from '../src/platforms/bluesky/normalize.ts'
import { normalizeLemmy } from '../src/platforms/lemmy/normalize.ts'
import { normalizePeerTube } from '../src/platforms/peertube/normalize.ts'
import { normalizeImgurApi } from '../src/platforms/imgur/normalize.ts'
import { normalizeTwitchClip } from '../src/platforms/twitch/normalize.ts'
import { normalizeMasto } from '../src/platforms/mastoapi/normalize.ts'
import { normalizeMisskey } from '../src/platforms/misskey/normalize.ts'

/**
 * AN ADULT RATING IS NOT A WARNING, AND THE CARDS STOPPED TREATING IT AS ONE ON 2026-11-29.
 *
 * The owner's decision: a post that a PLATFORM rates 18+ unfurls in Discord like any other post, with no
 * blur and no `[sensitive]` label. A content warning the AUTHOR chose (a Mastodon or Misskey content
 * warning, media they marked sensitive, Bluesky's graphic-media label) keeps exactly what it had: the
 * label, and no blur. A Reddit spoiler keeps its blur and its `[spoiler]` body (test/reddit-spoiler.test.mjs),
 * and since the same day a Reddit post tagged both NSFW and spoiler is a spoiler too, where the tag can be
 * read (the last test here).
 *
 * Until then both meanings rode one flag, Post.sensitive, and every renderer labelled it. The ratings now
 * set Post.adult, which no card draws, and Post.sensitive is the author's warning alone (types.ts). So
 * this file asks the same question of both kinds on every surface that can carry the label:
 *
 *   - the activity document's `content` (render/mastodon.ts contentWithMarker), and its `sensitive` key,
 *     which is Discord's blur and must stay absent for both kinds;
 *   - og:description on the Discord, Telegram and other-bot heads (render/embed.ts describe);
 *   - the gallery card's body (render/componentembed.ts sensitiveMarked);
 *   - /_api/v1 and /_card, which publish the flags rather than the label. The API keeps `sensitive` true
 *     for an adult post, the meaning it published before, and adds `adult` beside it (worker.ts
 *     contentFlags). /_card sends `sensitive` the same way and no `adult` key, so its answer stays the
 *     one test/gallery-card.test.mjs holds byte for byte.
 *
 * Every adult post here comes out of the platform's real normalizer, from a captured fixture where one
 * exists, because a hand-built `sensitive: true` standing in for an adult post was exactly the shape that
 * kept passing against the old code. A test that hands a renderer `sensitive: true` now tests a warning.
 */

globalThis.fetch = async u => { throw new Error(`network touched: ${u}`) }

const ORIGIN = 'https://mbedfx.app'
const SITE = 'mbedfx'
const F = new URL('./fixtures/', import.meta.url)
const text = n => readFileSync(new URL(n, F), 'utf8')
const load = n => JSON.parse(text(n))

/* ===================== the posts, from their normalizers ===================== */

const OE = {
  title: 'E-rotic - Help me Dr. Dick (original music video)', author_name: 'E-rotic - official',
  author_url: 'https://www.youtube.com/@e-rotic-official8316', thumbnail_url: 'https://i.ytimg.com/vi/G0sORVBL4kM/hqdefault.jpg',
  type: 'video',
}
const igReel = {
  ref: { p: 'ig', kind: 'p', code: 'DfCz_wfx2zp' }, canonical: 'https://www.instagram.com/reel/DfCz_wfx2zp/',
  author: { name: 'Jake Sing Chan', handle: 'jakesing_', url: 'https://www.instagram.com/jakesing_/' },
  text: 'the caption', createdAt: new Date('2026-10-28T16:00:45Z'), counts: {}, sensitive: false,
  media: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/cover.jpg', w: 0, h: 0 }],
}
const redditListing = over => ({ source: 'json', data: [{ data: { children: [{ data: {
  title: 'a post', author: 'a', created_utc: 1760000000, subreddit: 'pics', permalink: '/r/pics/comments/ad1/a/',
  selftext: 'the body', is_self: true, score: 5, num_comments: 1, ...over,
} }] } }] })
const guest = load('twitter-guest-tweet.json')
const guestRated = structuredClone(guest)
guestRated.data.tweetResult.result.legacy.possibly_sensitive = true
// `src` is the author's own DID for a self-label, and a moderation service's DID otherwise. The split is by
// value whatever the source (bluesky/normalize.ts ADULT_LABELS), so each kind is tried from both.
const SELF = 'did:plc:root'
const LABELER = 'did:plc:ar7c4by46qjdydhdevvrndac'
const bskyLabelled = (vals, src = SELF) => ({
  thread: {
    post: {
      uri: 'at://did:plc:root/app.bsky.feed.post/adultkey',
      author: { handle: 'root.bsky.social' },
      record: { text: 'labelled', createdAt: '2026-07-01T00:00:00Z' },
      labels: [vals].flat().map(val => ({ val, src, uri: 'at://did:plc:root/app.bsky.feed.post/adultkey' })),
      embed: { $type: 'app.bsky.embed.images#view', images: [{ fullsize: 'https://cdn.bsky.app/a.jpg', aspectRatio: { width: 4, height: 3 } }] },
    },
  },
})
const BS_REF = { p: 'bs', handle: 'root.bsky.social', rkey: 'adultkey' }
const LEMMY = load('lemmy-post-federated.json').post_view
const PEERTUBE = load('peertube-video.json')
const clip = load('twitch-clip-maturegame.json').data.clip
const asClip = (d, labels) => ({
  slug: d.slug, title: d.title, createdAt: d.createdAt, durationSeconds: d.durationSeconds, viewCount: d.viewCount,
  thumbnailURL: d.thumbnailURL, labels, broadcaster: d.broadcaster, curator: d.curator, game: d.game,
  videoQualities: d.videoQualities, playbackAccessToken: d.playbackAccessToken,
})
const imgurItems = n => Array.from({ length: n }, (_, i) => ({
  id: `adlt${String(i).padStart(3, '0')}`, url: `https://i.imgur.com/adlt${String(i).padStart(3, '0')}.jpeg`,
  kind: 'image', w: 10, h: 10, animated: false,
}))

/** Each platform's 18+ rating, as its own normalizer reads it. One row per place a normalizer sets it. */
const ADULT = [
  ['YouTube age restriction', () => normalizeYouTube({ ok: true, oembed: OE, ageLimit: 18 }, { p: 'yt', id: 'G0sORVBL4kM' })],
  ['YouTube age restriction, arriving late (withAgeNote)', () => withAgeNote(normalizeYouTube({ ok: true, oembed: OE }, { p: 'yt', id: 'G0sORVBL4kM' }), 18)],
  ['Instagram age gate', () => withNoVideoNote(igReel, 'age_restricted')],
  ['Reddit NSFW, the embed page', () => normalizeReddit({ source: 'embed', html: text('reddit-embed-nsfw-video.html') }, { p: 'rd', sub: 'HonkaiStarRail', id: '1x2fqyu' })],
  ['Reddit NSFW, the feed', () => normalizeReddit(redditListing({ over_18: true }), { p: 'rd', sub: 'pics', id: 'ad1' })],
  ['X possibly_sensitive, syndication', () => fromSyndication({ ...load('twitter-text.json'), possibly_sensitive: true }, { p: 'x', id: '20' })],
  ['X possibly_sensitive, GraphQL', () => fromGuest(guestRated, { p: 'x', id: '20' })],
  ['Bluesky porn self-label', () => normalizeBluesky(bskyLabelled('porn'), BS_REF)],
  ['Bluesky nudity label from a moderation service', () => normalizeBluesky(bskyLabelled('nudity', LABELER), BS_REF)],
  ['Lemmy NSFW', () => normalizeLemmy({ ...LEMMY, post: { ...LEMMY.post, nsfw: true } }, { p: 'lm', host: 'sopuli.xyz', kind: 'post', id: '49387259' })],
  ['PeerTube NSFW', () => normalizePeerTube({ ...PEERTUBE, nsfw: true }, { p: 'pt', host: 'framatube.org', id: 'vZNcho9kCoVzc8wZwacPtc' })],
  ['Imgur mature', () => normalizeImgurApi({ id: 'adltalb', mature: true, total: 6, items: imgurItems(6) }, { p: 'im', kind: 'album', id: 'adltalb' })],
  ['Twitch SexualThemes', () => normalizeTwitchClip(asClip(clip, ['SexualThemes']), { p: 'tw', kind: 'clip', slug: clip.slug })],
  ['Twitch DrugsIntoxication', () => normalizeTwitchClip(asClip(clip, ['DrugsIntoxication']), { p: 'tw', kind: 'clip', slug: clip.slug })],
]

const MASTO_TEXT = load('masto-status-text.json')
const MASTO_IMAGES = load('masto-status-images.json')
const MK_IMAGES = load('misskey-note-images.json')
const mkFiles = n => Array.from({ length: n }, (_, i) => ({ type: 'image/png', url: `https://x.tld/${i}.png`, isSensitive: true, properties: { width: 10, height: 10 } }))
const MS_REF = { p: 'ms', host: 'mstdn.social', id: '116995943988954963' }
const MK_REF = { p: 'mk', host: 'misskey.io', id: 'ap7sliijot1f03nr' }

/** The warnings an author chooses, each the only kind its platform offers. */
const WARNED = [
  ['Mastodon content warning', () => normalizeMasto({ ...MASTO_TEXT, spoiler_text: 'food, veg, tofu day!', sensitive: true }, MS_REF)],
  ['Mastodon media marked sensitive, no warning text', () => normalizeMasto({ ...MASTO_IMAGES, spoiler_text: '', sensitive: true }, MS_REF)],
  ['Misskey content warning', () => normalizeMisskey(load('misskey-note-cw.json'), MK_REF)],
  ['Misskey file marked sensitive', () => normalizeMisskey({ ...MK_IMAGES, cw: null, files: mkFiles(1) }, MK_REF)],
  ['Bluesky graphic-media self-label', () => normalizeBluesky(bskyLabelled('graphic-media'), BS_REF)],
  ['Bluesky graphic-media label from a moderation service', () => normalizeBluesky(bskyLabelled('graphic-media', LABELER), BS_REF)],
]

/* ===================== the surfaces ===================== */

const tagsOf = (html, prop) =>
  [...html.matchAll(new RegExp(`<meta property="${prop}" content="([^"]*)"`, 'g'))].map(m => m[1])

/** Every surface that can carry the label, for one post: what each one says. */
async function surfaces(post) {
  const status = toMastodonStatus(post, ORIGIN, 'stills', SITE)
  const heads = {}
  for (const client of ['discord', 'telegram', 'other-bot']) {
    const html = await render({ kind: 'post', post }, client, ORIGIN, undefined, SITE).text()
    heads[client] = tagsOf(html, 'og:description')
  }
  return { status, heads, gallery: galleryCardJson(post, ORIGIN, SITE, false) }
}

/* ===================== the flags ===================== */

test('EVERY PLATFORM\'S ADULT RATING SETS adult, AND LEAVES sensitive FALSE', () => {
  for (const [name, make] of ADULT) {
    const post = make()
    assert.ok(post, `${name}: the normalizer built a post`)
    assert.equal(post.adult, true, `${name}: the rating is recorded`)
    assert.equal(post.sensitive, false, `${name}: and it is not the author's warning`)
    assert.equal(isAdult(post), true, name)
    assert.equal(isSensitive(post), false, `${name}: so the label predicate says no`)
  }
})

test('EVERY AUTHOR\'S WARNING SETS sensitive, AND NEVER adult', () => {
  for (const [name, make] of WARNED) {
    const post = make()
    assert.ok(post, `${name}: the normalizer built a post`)
    assert.equal(post.sensitive, true, `${name}: the author's warning is recorded`)
    assert.equal(post.adult, undefined, `${name}: and it is not a rating`)
    assert.equal(isSensitive(post), true, name)
  }
})

/* ===================== the cards ===================== */

test('NO SURFACE LABELS OR BLURS AN ADULT-RATED POST', async () => {
  for (const [name, make] of ADULT) {
    const { status, heads, gallery } = await surfaces(make())
    assert.ok(!String(status.content).includes('[sensitive]'), `${name}: activity content: ${status.content}`)
    assert.equal('sensitive' in status, false, `${name}: the activity document asks for no blur`)
    assert.equal(status.spoiler_text, '', name)
    for (const [client, desc] of Object.entries(heads)) {
      assert.equal(desc.length, 1, `${name}: ${client} has one og:description`)
      assert.ok(!desc[0].includes('[sensitive]'), `${name}: ${client} og:description: ${desc[0]}`)
    }
    // 'sensitive' rather than '[sensitive]': the card escapes the brackets for Discord markdown (md()).
    if (gallery) assert.ok(!gallery.includes('sensitive'), `${name}: the gallery card body`)
  }
})

test('AN ADULT-RATED GALLERY TAKES THE GALLERY CARD, UNLABELLED', () => {
  // Not vacuous: the surface the loop above can only check when a post has five pictures. Imgur is the
  // adult platform here whose albums run past four; a spoiler is the only flag that keeps a post off it.
  const post = ADULT.find(([n]) => n === 'Imgur mature')[1]()
  const card = galleryCardJson(post, ORIGIN, SITE, false)
  assert.ok(card, 'six pictures, no video: the gallery card')
  assert.ok(!card.includes('sensitive'), card)
})

test('EVERY SURFACE STILL LABELS AN AUTHOR\'S WARNING, AND NONE BLURS IT', async () => {
  for (const [name, make] of WARNED) {
    const { status, heads } = await surfaces(make())
    assert.ok(String(status.content).startsWith('[sensitive]'), `${name}: activity content: ${status.content}`)
    assert.equal('sensitive' in status, false, `${name}: a label without the blur, as before 2026-11-29`)
    for (const [client, desc] of Object.entries(heads)) {
      assert.match(desc[0], /^\[sensitive\]/, `${name}: ${client} og:description`)
    }
  }
  // The gallery card, on a Misskey note of six pictures its author marked.
  const many = normalizeMisskey({ ...MK_IMAGES, cw: null, files: mkFiles(6) }, MK_REF)
  const card = galleryCardJson(many, ORIGIN, SITE, false)
  assert.ok(card, 'precondition: six marked pictures take the gallery card')
  const content = JSON.parse(card).component.components.find(c => c.type === 10 && c.content.includes('sensitive')).content
  assert.ok(content.startsWith('\\[sensitive\\]'), content)
})

test('A POST BOTH RATED AND WARNED IS LABELLED: the warning decides, not the rating', async () => {
  // Bluesky is the platform that can set both: one post can carry `porn` and `graphic-media`. "No label
  // when adult" is the obvious wrong spelling of the rule, and this is the post it would get wrong.
  const post = normalizeBluesky(bskyLabelled(['porn', 'graphic-media']), BS_REF)
  assert.deepEqual([post.adult, post.sensitive], [true, true], 'precondition: rated and warned')
  const { status, heads } = await surfaces(post)
  assert.ok(String(status.content).startsWith('[sensitive]'), status.content)
  assert.match(heads.discord[0], /^\[sensitive\]/)
})

/* ===================== through handle(): the API, the preview, the document ===================== */

const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const bot = url => new Request(url, { headers: { 'user-agent': DISCORD } })
const human = url => new Request(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605' } })
const ctx = () => ({ waitUntil() {} })
const fakeCache = () => {
  const m = new Map()
  return { async match(k) { const v = m.get(k); return v ? v.clone() : undefined }, async put(k, v) { m.set(k, v.clone()) } }
}
const env = () => ({ AE: { writeDataPoint() {} }, ASSETS: { async fetch() { return new Response('a') } }, TRANSLATE_GOOGLE: 'off' })
const depsOf = post => ({
  cache: fakeCache(),
  fetchPost: async ref => (refKey(ref) === refKey(post.ref) ? post : null),
  resolveShortlink: async () => ({ kind: 'unresolved' }),
  resolveRedditShare: async () => null,
})

/** A post from `make`, given the ref the router mints for `path`, so every seam finds it. */
const at = (path, make) => {
  const ref = route(new URL(ORIGIN + path)).ref
  assert.ok(ref, `precondition: ${path} routes`)
  return { path, post: make(ref) }
}
const apiOf = async ({ path, post }) =>
  (await (await handle(human(`${ORIGIN}/_api/v1?url=${encodeURIComponent(path)}`), env(), ctx(), depsOf(post))).json()).post
const cardOf = async ({ path, post }) =>
  (await handle(human(`${ORIGIN}/_card?p=${encodeURIComponent(path)}`), env(), ctx(), depsOf(post))).json()
const documentOf = async ({ post }) =>
  (await handle(bot(`${ORIGIN}/users/x/statuses/${encodeStatusId(refKey(post.ref))}`), env(), ctx(), depsOf(post))).json()

// Each its own id, so no module-level in-flight map can hand one case's answer to another.
const xRated = () => at('/adultx/status/2000000000000001101', ref => fromSyndication({ ...load('twitter-photo.json'), possibly_sensitive: true }, ref))
const bsRated = () => at('/profile/root.bsky.social/post/adultbs1', ref => normalizeBluesky(bskyLabelled('sexual'), ref))
const rdBoth = () => at('/r/OnePiece/comments/adbth1/t/', ref => normalizeReddit(redditListing({
  subreddit: 'OnePiece', permalink: '/r/OnePiece/comments/adbth1/t/', selftext: 'the reveal', over_18: true, spoiler: true,
}), ref))
const xPlain = () => at('/adultx/status/2000000000000001102', ref => fromSyndication(load('twitter-photo.json'), ref))
const msWarned = () => at('/mstdn.social/@stux/116995943988954901', ref => normalizeMasto({ ...MASTO_IMAGES, spoiler_text: 'eye contact', sensitive: true }, ref))

test('/_api/v1 STILL CALLS AN ADULT POST sensitive, AND NOW SAYS adult BESIDE IT', async () => {
  // The published contract (docs/API.md): `sensitive` keeps its meaning, so a consumer that filters on it
  // is not handed every adult post as safe. `adult` is the new field that tells the two kinds apart.
  for (const c of [xRated(), bsRated()]) {
    assert.equal(c.post.adult, true, `precondition: ${c.path} is rated`)
    const a = await apiOf(c)
    assert.equal(a.sensitive, true, `${c.path}: sensitive, as it always was`)
    assert.equal(a.adult, true, `${c.path}: and adult, which says why`)
    assert.equal(a.spoiler, false, c.path)
    assert.ok(!a.text.includes('[sensitive]'), 'the label was never in `text`, and is not now')
  }
  const w = await apiOf(msWarned())
  assert.deepEqual([w.sensitive, w.adult, w.spoiler], [true, false, false], 'an author\'s warning: sensitive, not adult')
  const p = await apiOf(xPlain())
  assert.deepEqual([p.sensitive, p.adult, p.spoiler], [false, false, false], 'an ordinary post: none of the three')
})

test('/_card SAYS WHAT THE API SAYS ABOUT sensitive, AND CARRIES NO adult KEY', async () => {
  for (const make of [xRated, bsRated, msWarned, xPlain]) {
    const c = make()
    const [a, card] = [await apiOf(c), await cardOf(c)]
    assert.equal(card.ok, true, c.path)
    assert.equal(card.sensitive, a.sensitive, `${c.path}: the same fact on both`)
    assert.equal('adult' in card, false, `${c.path}: the page reads no such key, and its answer stays as approved`)
    assert.ok(!String(card.text).includes('[sensitive]'), c.path)
  }
})

test('THE ACTIVITY DOCUMENT, SERVED: an adult post unlabelled, a warned one labelled, neither blurred', async () => {
  for (const make of [xRated, bsRated]) {
    const j = await documentOf(make())
    assert.ok(j.media_attachments.length > 0, 'precondition: the picture is sent')
    assert.ok(!j.content.includes('[sensitive]'), j.content)
    assert.equal('sensitive' in j, false)
  }
  const w = await documentOf(msWarned())
  assert.ok(w.content.startsWith('[sensitive]'), w.content)
  assert.equal('sensitive' in w, false, 'labelled, never blurred: only a spoiler is')
})

test('THE DISCORD HEAD, SERVED: og:description carries no label for an adult post', async () => {
  for (const make of [xRated, bsRated]) {
    const { path, post } = make()
    const html = await (await handle(bot(ORIGIN + path), env(), ctx(), depsOf(post))).text()
    const desc = tagsOf(html, 'og:description')
    assert.equal(desc.length, 1, path)
    assert.ok(!desc[0].includes('[sensitive]'), `${path}: ${desc[0]}`)
  }
  const { path, post } = msWarned()
  const html = await (await handle(bot(ORIGIN + path), env(), ctx(), depsOf(post))).text()
  assert.match(tagsOf(html, 'og:description')[0], /^\[sensitive\]/, 'an author\'s warning keeps it')
})

/**
 * A REDDIT POST TAGGED BOTH NSFW AND SPOILER IS A SPOILER, AND ADULT, where the tag can be read (2026-11-29).
 * Until then NSFW won on every path, because the embed page cannot see the tag on an NSFW post and the NSFW
 * label warned for both. Once NSFW drew nothing, the author's spoiler tag was the only mark left, so the OAuth
 * listing and the archive, which name it, keep it. The embed page still reads NSFW only (reddit-spoiler.test.mjs).
 * It gets the whole spoiler treatment and no adult label: the activity document's blur, the `[spoiler]` body,
 * a head with no media of its own, and no gallery card.
 */
test('A REDDIT POST TAGGED NSFW AND SPOILER GETS THE SPOILER TREATMENT, and the API says both', async () => {
  const c = rdBoth()
  assert.deepEqual([c.post.spoiler, c.post.adult, c.post.text], [true, true, '[spoiler]'], 'precondition: the OAuth listing reads both')
  const j = await documentOf(c)
  assert.equal(j.sensitive, true, 'Discord is asked to blur it, as for any spoiler')
  assert.match(j.content, /\[spoiler\]/)
  assert.doesNotMatch(j.content, /\[sensitive\]|the reveal/, 'no adult label, and none of the body')
  const a = await apiOf(c)
  assert.deepEqual([a.spoiler, a.adult, a.sensitive, a.text], [true, true, true, '[spoiler]'])
  const pictures = Array.from({ length: 6 }, (_, i) => ({ kind: 'image', url: `https://i.redd.it/adbth${i}.jpeg`, w: 10, h: 10 }))
  assert.equal(takesGalleryCard({ ...c.post, media: pictures }, false), false, 'a spoiler never takes the gallery card')
  assert.equal(takesGalleryCard({ ...c.post, spoiler: undefined, media: pictures }, false), true, 'not vacuous: the same post untagged does')
  const shown = { ...c.post, media: pictures }
  const html = await (await handle(bot(ORIGIN + c.path), env(), ctx(), depsOf(shown))).text()
  assert.doesNotMatch(html, /og:image|og:video|_media\//, 'the head names no picture it could show unblurred')
})
