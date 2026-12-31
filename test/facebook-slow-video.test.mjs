import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { encodeStatusId } from '../src/statusid.ts'
import { FB_DOC_META_MS, FB_DOC_MS, FB_HEAD_META_MS, handle, liveFetchPost, MUX_WAIT_BOT_MS, MUX_WAIT_FLOOR_MS } from '../src/worker.ts'
import {
  asFacebookVideo, facebookPluginCard, facebookPostCard, facebookVideoCard, fbNamesVideo,
} from '../src/platforms/facebook/normalize.ts'

/**
 * A FACEBOOK VIDEO WHOSE DETAILS ARE SLOW.
 *
 * THE REPORT (2026-12-31): a reel pasted in Discord was drawn as a picture. Its yt-dlp extract had taken longer
 * than the head waits for it, and the fall-through written for photo posts read the reel's page, found a cover picture
 * and drew a photo post. That card carried no video entry, so none was ever made, and it was cached as finished.
 * One of four new reels did it the same day.
 *
 * TWO RULES CAME OUT OF IT, and both are here. A link whose page says it is a video is drawn as one, with the
 * picture as its poster, whether yt-dlp was slow or refused. And the page, which answers in under a second, starts
 * the download without waiting for the extract, but only once it has said there is a video.
 *
 * Every route test uses its own id: the in-flight maps are module-level.
 */
const load = n => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8')
const REEL = load('facebook-reel-page.html')
const COUNTS_ONLY = load('facebook-reel-page-counts-only.html')
const POST = load('facebook-post-page.html')
/** What a made-up reel id answers: a big page with no og tags (503,234 bytes measured 2026-12-31). */
const NO_SUCH_REEL = '<!DOCTYPE html><html><head><title>Facebook</title></head><body></body></html>'
const reel = id => ({ p: 'fb', kind: 'reel', id })

test('A REEL PAGE GIVES A VIDEO WITH THE PICTURE AS ITS POSTER, under the key yt-dlp\'s own card uses', () => {
  const card = facebookVideoCard(REEL, reel('1259404112175928'))
  assert.equal(card.media.length, 1, 'one entry, so the mux key is mux/{ref}/0 whoever answered first')
  const [m] = card.media
  assert.equal(m.kind, 'video')
  assert.deepEqual(m.remux, { page: 'https://www.facebook.com/reel/1259404112175928' })
  assert.match(m.poster, /^https:\/\/scontent\.xx\.fbcdn\.net\/v\/t15\.5256-10\//)
  assert.equal(card.author.name, 'NTD Life', 'the creator is the LAST segment of the packed title, not the view count')
  assert.equal(card.author.url, 'https://www.facebook.com/NTDLifeOfficial')
  assert.match(card.text, /^NASA's SpaceX Crew-8 astronauts return to Earth/)
})

test('A TITLE THAT IS ONLY A VIEW COUNT AND A NAME IS NOT PRINTED AS A CAPTION', () => {
  const card = facebookVideoCard(COUNTS_ONLY, { p: 'fb', kind: 'watch', id: '2057711248187094' })
  assert.equal(card.author.name, 'National Geographic')
  assert.equal(card.text, '')
})

test('og:type IS NOT EVIDENCE — Facebook says video.other on posts with no video', () => {
  const page = POST.replace('</head>', '<meta property="og:type" content="video.other" /></head>')
  const ref = { p: 'fb', kind: 'post', id: '1_2' }
  assert.ok(facebookPostCard(page, ref), 'control: the page is a readable post')
  assert.equal(facebookVideoCard(page, ref), null)
  assert.equal(facebookVideoCard(page, { p: 'fb', kind: 'share', id: 'Fixture77X' }), null, 'nor behind a share code')
})

test('A SHARE CODE IS A VIDEO WHEN ITS PAGE GIVES A VIDEO ADDRESS, and only on facebook.com', () => {
  const share = { p: 'fb', kind: 'share', id: 'Fixture78X' }
  const card = facebookVideoCard(REEL, share)
  assert.deepEqual(card.media[0].remux, { page: 'https://www.facebook.com/share/v/Fixture78X' }, 'the card keeps the ref it was asked for')
  assert.equal(fbNamesVideo(share, 'https://www.facebook.com/reel/1/'), true)
  assert.equal(fbNamesVideo(share, 'https://www.facebook.com/watch/?v=1'), true)
  assert.equal(fbNamesVideo(share, 'https://www.facebook.com/NASA/posts/1/'), false)
  assert.equal(fbNamesVideo(share, 'https://example.com/reel/1/'), false)
  assert.equal(fbNamesVideo(share, 'not a url'), false)
})

test('A PAGE WITH NO POST ON IT VOUCHES FOR NOTHING, and a plugin card with no picture stays words', () => {
  assert.equal(facebookVideoCard(NO_SUCH_REEL, reel('1')), null)
  assert.equal(facebookVideoCard('', reel('1')), null)
  assert.equal(facebookVideoCard(null, reel('1')), null)
  const plugin = facebookPluginCard(load('facebook-plugin-post.html'), reel('1'))
  assert.equal(asFacebookVideo({ ...plugin, media: [] }, reel('1')), null)
  const video = asFacebookVideo({ ...plugin, media: [{ kind: 'image', url: 'https://scontent.xx.fbcdn.net/a.jpg', w: 1, h: 1 }] }, reel('1'))
  assert.deepEqual(video.media.map(m => [m.kind, m.poster, m.remux.page]),
    [['video', 'https://scontent.xx.fbcdn.net/a.jpg', 'https://www.facebook.com/reel/1']])
})

/* ---- the route, with the network and the container stubbed ---- */

const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const req = path => new Request(`https://mbedfx.app${path}`, { headers: { 'user-agent': DISCORD } })
const wait = ms => new Promise(r => setTimeout(r, ms))
const META = {
  title: '19K views · 92 reactions | A caption | NTD Life', thumbnail: 'https://scontent.xx.fbcdn.net/t.jpg',
  uploader: 'NTD Life', description: 'A caption', width: 576, height: 1024, duration: 20, timestamp: 1784218446,
}

/** One paste's world. `meta` and `mux` answer the container's two calls, and `pages` Facebook's, by url. */
function world({ meta, mux = async () => new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } }) }) {
  const store = new Map(), ages = new Map(), cached = new Map(), rows = [], t0 = Date.now(), seen = { meta: 0, mux: [], bodies: [] }
  const env = {
    AE: { writeDataPoint(d) { rows.push(d.blobs[1]) } },
    ASSETS: { async fetch() { return new Response('a') } },
    TRANSLATE_GOOGLE: 'off',
    MEDIA_RESOLVER: { getByName: name => ({ async fetch(_u, init) {
      if (JSON.parse(init.body).meta === true) { seen.meta++; return meta() }
      seen.mux.push(Date.now() - t0)
      seen.bodies.push(JSON.parse(init.body))
      return mux(name, JSON.parse(init.body))
    } }) },
    MEDIA_CACHE: {
      async head(k) { const v = store.get(k); return v ? { size: v.length, uploaded: new Date(Date.now() - (ages.get(k) ?? 0)) } : null },
      async get(k) {
        const v = store.get(k)
        return v ? { body: new Response(v).body, size: v.length, uploaded: new Date(), async json() { return JSON.parse(v) } } : null
      },
      async put(k, body) { store.set(k, typeof body === 'string' ? body : await new Response(body).text()) },
    },
  }
  const d = {
    cache: {
      async match(k) { return cached.get(String(k?.url ?? k))?.clone() },
      async put(k, v) { cached.set(String(k?.url ?? k), v.clone()) },
    },
    fetchPost: liveFetchPost,
    resolveShortlink: async () => ({ kind: 'unresolved' }), resolveRedditShare: async () => null, resolveMetaShare: async () => null,
  }
  const kept = []
  return { env, d, ctx: { waitUntil(p) { kept.push(p) } }, seen, rows, cached, store, ages, settled: () => Promise.allSettled(kept) }
}

const PAGES = new Map()
/** What Meta's CDN answers for a file's address. Anything else on that host is refused. */
const FILES = new Map()
const asked = []
globalThis.fetch = async input => {
  const url = typeof input === 'string' ? input : input.url
  asked.push(url)
  if (new URL(url).host === 'video.xx.fbcdn.net') return FILES.get(url)?.() ?? new Response('no', { status: 403 })
  for (const [id, body] of PAGES) if (url.includes(id) && !url.includes('/plugins/')) return new Response(body)
  return new Response('')
}
const activityOf = html => new URL(html.match(/https:\/\/mbedfx\.app\/users\/[^"]+/)[0])
const attachments = async (w, html) =>
  (await (await handle(req(activityOf(html).pathname), w.env, w.ctx, w.d)).json()).media_attachments.map(a => a.type)

test('A SLOW EXTRACT ON A REEL IS A VIDEO STILL BEING MADE — never a photo, never cached, whole a moment later', async () => {
  const id = '900000000000001'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => { await wait(4900); return Response.json(META) } })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()

  assert.ok(w.seen.mux.length === 1 && w.seen.mux[0] < 1000,
    `the download starts from the page, not after the extract: ${w.seen.mux}`)
  assert.ok(w.rows.includes('page_video') && !w.rows.includes('fullpage_recovered'), JSON.stringify(w.rows))
  assert.equal(w.cached.size, 0, 'neither the Post nor the card may be kept: the extract is about to answer')
  assert.match(html, /NTD Life/)
  assert.deepEqual(await attachments(w, html), ['video'], 'the document Discord draws the card from has the player')

  await wait(800)
  const again = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.match(again, /576/, 'and the next paste has the extract\'s own details')
  assert.equal(w.seen.mux.length, 1, 'still one download')
})

test('A REFUSED EXTRACT DOES NOT MAKE A REEL A PHOTO — the download has the last word', async () => {
  // Production's container refused one public reel in 2.2 s on 2026-12-31, and it was drawn as a photo for good. A
  // Preview's container played it three minutes later.
  const id = '900000000000002'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => new Response('no', { status: 502 }) })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.deepEqual(await attachments(w, html), ['video'])
  assert.ok(w.rows.includes('page_video') && !w.rows.includes('fullpage_recovered'), JSON.stringify(w.rows))
  assert.equal(w.seen.meta, 1, 'the Post is kept, so a reel refused for good is not asked about on every request')

  const gone = '900000000000006'
  PAGES.set(gone, REEL)
  const none = world({ meta: async () => new Response('no', { status: 502 }), mux: async () => new Response('no', { status: 502 }) })
  const still = await (await handle(req(`/reel/${gone}`), none.env, none.ctx, none.d)).text()
  assert.deepEqual(await attachments(none, still), ['image'], 'and with no download either, the picture and never a dead player')
})

/** The two places a reel's page names a video's file and its length, trimmed from a real one. */
const listed = (id, { ms = 20000, hd = `"https:\\/\\/video.xx.fbcdn.net\\/${id}-hd.mp4?a=1\\u00252C2"`, sd = `"https:\\/\\/video.xx.fbcdn.net\\/${id}-sd.mp4"` } = {}) =>
  `{"__typename":"Video","id":"${id}","playable_duration_in_ms":${ms}},"videoDeliveryLegacyFields":{"browser_native_sd_url":${sd},"browser_native_hd_url":${hd},"id":"${id}"}`
const page = (...videos) => REEL.replace('</body>', `<script>${videos.join(',')}</script></body>`)
const fileOf = (html, ref) => facebookVideoCard(html, ref).media[0].remux.file

test('THE PAGE NAMES THE FINISHED FILE, and only the one with this video\'s own id is used', () => {
  assert.equal(fileOf(page(listed('111'), listed('222'), listed('333')), reel('222')), 'https://video.xx.fbcdn.net/222-hd.mp4?a=1%2C2')
  assert.equal(fileOf(page(listed('111'), listed('333')), reel('222')), undefined, 'somebody else\'s reel is never a guess at this one')
  assert.equal(fileOf(page(listed('222', { hd: 'null' })), reel('222')), 'https://video.xx.fbcdn.net/222-sd.mp4')
  assert.equal(fileOf(page(listed('222', { hd: 'null', sd: 'null' })), reel('222')), undefined)
  assert.equal(fileOf(page(listed('222', { hd: '"https:\\/\\/example.com\\/x.mp4"' })), reel('222')), undefined, 'and only from Meta\'s CDN')
  // The page's og:url is /reel/1259404112175928, which is what a share code stands for.
  assert.match(fileOf(page(listed('1259404112175928')), { p: 'fb', kind: 'share', id: 'Fixture79X' }), /1259404112175928-hd/)
  const card = facebookVideoCard(page(listed('222')), reel('222'))
  assert.equal(card.media[0].remux.page, 'https://www.facebook.com/reel/222', 'yt-dlp stays behind it')
  assert.equal(card.media[0].duration, 20)
})

test('A WATCH PAGE KEEPS THE LENGTH IN THE MANIFEST BESIDE THE ADDRESS, and another video\'s is not borrowed', () => {
  const watched = (id, manifest) => `{"id":"${id}","width":720,"playable_duration_in_ms":9000},"videoDeliveryLegacyFields":{"dash_manifest_xml_string":${manifest},"dash_manifest_url":null,"browser_native_sd_url":null,"browser_native_hd_url":"https:\\/\\/video.xx.fbcdn.net\\/${id}-hd.mp4","id":"${id}"}`
  const mpd = d => JSON.stringify(`<MPD type="static" mediaPresentationDuration="${d}">`)
  const watch = id => ({ p: 'fb', kind: 'watch', id })
  const media = (html, id) => facebookVideoCard(html, watch(id)).media[0]
  assert.equal(media(page(watched('222', mpd('PT58.5S'))), '222').duration, 58.5)
  assert.match(media(page(watched('222', mpd('PT58.5S'))), '222').remux.file, /222-hd/)
  assert.equal(media(page(watched('222', mpd('PT0H4M12.7S'))), '222').duration, 252.7)
  assert.equal(media(page(watched('222', mpd('PT1H0M0S'))), '222').remux.file, undefined, 'an hour is too long')
  const borrowed = media(page(watched('111', mpd('PT20S')), watched('222', 'null')), '222')
  assert.deepEqual([borrowed.duration, borrowed.remux.file], [undefined, undefined])
  const keyless = page(watched('111', mpd('PT20S')), watched('222', 'null').replace('"videoDeliveryLegacyFields":', '"other":'))
  assert.equal(media(keyless, '222').duration, undefined, 'nor when the object goes by another name')
})

test('A WATCH LINK READS THE /reel/ PAGE, because a /watch/ page can take seven seconds, and yt-dlp still gets /watch/', async () => {
  const id = '900000000000077'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => { await wait(300); return Response.json(META) } })
  const html = await (await handle(req(`/watch/?v=${id}`), w.env, w.ctx, w.d)).text()
  await w.settled()
  assert.deepEqual(asked.filter(u => u.includes(id)), [`https://www.facebook.com/reel/${id}`])
  assert.equal(w.seen.bodies[0].page, `https://www.facebook.com/watch/?v=${id}`)
  assert.match(html, new RegExp(`facebook\\.com/watch/\\?v=${id}`), 'and so does the reader')
})

test('A FILE WITH NO KNOWN LENGTH, OR TOO LONG A ONE, IS LEFT TO yt-dlp, whose route has the ceiling', () => {
  assert.equal(fileOf(page(listed('222', { ms: 0 })), reel('222')), undefined)
  assert.equal(fileOf(page(listed('222', { ms: 1501000 })), reel('222')), undefined)
  assert.ok(fileOf(page(listed('222', { ms: 1500000 })), reel('222')))
})

const MP4 = { 'content-type': 'video/mp4', 'content-length': '3' }

test('THE WORKER COPIES THE FILE ITSELF, and no container is asked for the video', async () => {
  const id = '900000000000011'
  PAGES.set(id, page(listed(id)))
  FILES.set(`https://video.xx.fbcdn.net/${id}-hd.mp4?a=1%2C2`, () => new Response('MP4', { headers: MP4 }))
  const w = world({ meta: async () => { await wait(4900); return Response.json(META) } })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.deepEqual(await attachments(w, html), ['video'])
  assert.deepEqual(w.seen.bodies, [])
  assert.equal(w.store.get(`mux/fb:reel:${id}/0`), 'MP4', 'under the key every later reader looks at')
  assert.ok(w.rows.includes('mux_ok'))
})

test('A FILE THAT IS NOT THE VIDEO IS NOT STORED, and yt-dlp takes over', async () => {
  const answers = {
    refused: () => new Response('no', { status: 403 }),
    'a page with a 200': () => new Response('<html>', { headers: { 'content-type': 'text/html', 'content-length': '6' } }),
    'no length': () => new Response('MP4', { headers: { 'content-type': 'video/mp4' } }),
    'too big': () => new Response('MP4', { headers: { ...MP4, 'content-length': '393216001' } }),
    'a redirect': () => new Response(null, { status: 302, headers: { location: 'https://example.com/x.mp4' } }),
    'a dropped line': () => { throw new TypeError('network') },
  }
  let n = 20
  await Promise.all(Object.entries(answers).map(async ([what, answer]) => {
    const id = `9000000000000${n++}`
    PAGES.set(id, page(listed(id)))
    FILES.set(`https://video.xx.fbcdn.net/${id}-hd.mp4?a=1%2C2`, answer)
    const w = world({ meta: async () => Response.json(META) })
    const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
    assert.deepEqual(await attachments(w, html), ['video'], what)
    assert.deepEqual(w.seen.bodies, [{ page: `https://www.facebook.com/reel/${id}` }], what)
  }))
})

test('A STORED VIDEO IS SERVED WITHOUT WAITING FOR ITS DETAILS, for a day', async () => {
  const id = '900000000000078', key = `mux/fb:reel:${id}/0`
  const w = world({ meta: async () => { await wait(3000); return Response.json(META) } })
  w.store.set(key, 'MP4')
  const t = Date.now()
  const res = await handle(req(`/_media/fb:reel:${id}/0`), w.env, w.ctx, w.d)
  assert.equal(res.headers.get('content-type'), 'video/mp4')
  assert.equal(await res.text(), 'MP4')
  assert.ok(Date.now() - t < 1000, 'Discord has spent most of its ten seconds by now')
  assert.equal(w.seen.meta, 0)
  assert.deepEqual(asked.filter(u => u.includes(id)), [], 'and Facebook is not asked')

  // A video deleted from Facebook must not go on playing here for the bucket's 60 days.
  w.ages.set(key, 25 * 3_600_000)
  await handle(req(`/_media/fb:reel:${id}/0`), w.env, w.ctx, w.d)
  assert.equal(w.seen.meta, 1, 'a day later the video has to exist again')
  await w.settled()
})

test('ONE UNUSABLE PAGE DOES NOT COST THE FIRST PASTE — the document starts the video from its own copy', async () => {
  const id = '900000000000079'
  PAGES.set(id, NO_SUCH_REEL)
  const w = world({ meta: async () => { await wait(8000); return Response.json(META) } })
  await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)
  assert.equal(w.seen.mux.length, 0, 'control: nothing vouched for it yet')
  PAGES.set(id, REEL)
  const t = Date.now()
  const doc = handle(req(`/users/x/statuses/${encodeStatusId(`fb:reel:${id}`)}`), w.env, w.ctx, w.d)
  await wait(600)
  assert.equal(w.seen.mux.length, 1, 'started from the page, not when the wait for the details ends')
  assert.deepEqual((await (await doc).json()).media_attachments.map(a => a.type), ['video'])
  assert.ok(Date.now() - t < FB_DOC_MS + 500)
  await w.settled()
})

test('A REFUSED DOWNLOAD IS ASKED OF THE NEXT CONTAINER, once', async () => {
  // Five refusals in four minutes from one container on 2026-12-31, for a reel another container had made.
  const id = '900000000000008', slots = []
  PAGES.set(id, REEL)
  const w = world({ meta: async () => Response.json(META), mux: async name => {
    slots.push(name)
    return slots.length === 1 ? new Response('no', { status: 502 })
      : new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
  } })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.deepEqual(await attachments(w, html), ['video'])
  assert.equal(slots.length, 2)
  assert.notEqual(slots[0], slots[1], 'the one that refused is not asked twice')
  assert.ok(w.rows.includes('mux_ok') && !w.rows.includes('mux_gate'), 'one dispatch, counted by how it ended')

  // A wall it hit on time is not a refusal, and another container would only spend it again.
  const slow = '900000000000009'
  PAGES.set(slow, REEL)
  let runs = 0
  const t = world({ meta: async () => Response.json(META), mux: async () => { runs++; await wait(2200); return new Response('no', { status: 504 }) } })
  await (await handle(req(`/reel/${slow}`), t.env, t.ctx, t.d)).text()
  await wait(1000)
  assert.equal(runs, 1)
})

test('THE DOCUMENT WAITS FOR A VIDEO FROM A CONTAINER JUST OUT OF SLEEP', async () => {
  // Three reels of 28 finished 0.3 to 1.4 s after a document that waited MUX_WAIT_BOT_MS (2026-12-31).
  const id = '900000000000010'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => Response.json(META), mux: async () => {
    await wait(4000); return new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })
  } })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.deepEqual(await attachments(w, html), ['video'])
})

test('WITH NO CONTAINER A REEL IS ITS PICTURE, cached — nothing could make the video', async () => {
  const id = '900000000000007'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => { throw new Error('unreachable') } })
  delete w.env.MEDIA_RESOLVER
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  assert.deepEqual(await attachments(w, html), ['image'])
  assert.ok(w.rows.includes('fullpage_recovered') && !w.rows.includes('page_video'), JSON.stringify(w.rows))
  assert.ok(w.cached.size > 0)
})

test('THE HEAD AND THE DOCUMENT TOGETHER STAY INSIDE THE 10 s DISCORD GIVES A CARD', () => {
  // 11.7 s on the first paste in a new Preview, with META_TIMEOUT_MS in both. 500 ms each for the page and the routes.
  const head = FB_HEAD_META_MS + MUX_WAIT_FLOOR_MS + 500, doc = Math.max(FB_DOC_MS, FB_DOC_META_MS + MUX_WAIT_BOT_MS) + 500
  assert.ok(head + doc < 10_000, `${head} + ${doc}`)
  assert.ok(head < 5140 && doc < 5140, 'and each inside what one request gets (card-muxing.test.mjs)')
})

test('NO DOWNLOAD FOR A REEL NOBODY VOUCHED FOR — a made-up id costs no more than it did', async () => {
  const id = '900000000000003'
  PAGES.set(id, NO_SUCH_REEL)
  const w = world({ meta: async () => new Response('no', { status: 502 }) })
  const html = await (await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)).text()
  await w.settled()
  assert.deepEqual(w.seen.mux, [])
  assert.match(html, /couldn't load/i)
})

test('A VIDEO WITH A STORED RECORD ASKS FACEBOOK FOR NOTHING, and neither does the page of an ordinary post early', async () => {
  const id = '900000000000004'
  PAGES.set(id, REEL)
  const w = world({ meta: async () => Response.json(META) })
  await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)
  await w.settled()
  assert.equal(asked.filter(u => u.includes(id)).length, 1, 'control: a new one asks for its page once')
  w.cached.clear()
  await handle(req(`/reel/${id}`), w.env, w.ctx, w.d)
  assert.equal(asked.filter(u => u.includes(id)).length, 1, 'the record in R2 answered')

  const photo = '900000000000005'
  let before = -1
  const p = world({ meta: async () => { before = asked.filter(u => u.includes(photo)).length; await wait(50); return new Response('no', { status: 502 }) } })
  await handle(req(`/photo/?fbid=${photo}`), p.env, p.ctx, p.d)
  await wait(0)
  assert.equal(before, 0, 'a photo link waits for the extract\'s answer first, as it always has')
})
