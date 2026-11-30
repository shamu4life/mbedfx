import type { PostRef } from '../../types.ts'
import { hasEmbedPost } from './normalize.ts'
import { askTwice } from '../../fetchretry.ts'

/**
 * I/O ONLY. This file fetches an Instagram embed page and decides one question — "did a real post
 * page arrive" — and nothing else. Finding the payload, walking it and deciding whether there is a
 * POST in it all live in normalize.ts, which is pure and tested against real captured bytes.
 *
 * WHICH MARKER TASK 1 SETTLED ON, and it is neither of the two candidates the plan offered.
 * Task 1's decision tree asked whether the GraphQL object arrives under `TimeSliceImpl` /
 * `shortcode_media` or under `contextJSON`, and the answer measured from the fixtures is that the
 * question was malformed: `contextJSON` is the CONTAINER (the object is a JSON string inside it,
 * hence normalize.ts's parse-twice), and BOTH `contextJSON` and `TimeSliceImpl` are present on the
 * 80,319-byte "post unavailable" page too — so neither is a liveness marker. See hasEmbedPayload
 * for what is asserted instead.
 *
 * CAVEAT ON PROVENANCE, stated because the next reader will otherwise assume it was settled.
 * The four-UA table below was measured from a RESIDENTIAL IP on 2026-07-19 (the fixtures in
 * test/fixtures/, captured with facebookexternalhit/1.1). The plan's fact 11 is explicit that
 * Instagram's behaviour toward Cloudflare is PATH-DEPENDENT, so a residential result does not
 * transfer to Workers egress by itself, and if this platform ever fails only in production the
 * egress measurement is the first thing to go and get.
 *
 * WHAT IS ACTUALLY EVIDENCED FROM WORKERS EGRESS, and it is narrower than the table: the ONE row
 * this fetcher depends on. Staging renders a real post end-to-end and its /_media/ 302 resolves to
 * live CDN bytes (`ftypisom`), which is only reachable if this fetch — from Workers egress, with
 * the crawler UA pinned below — got the real payload rather than the decoy. The other three rows
 * have never been measured from Workers. See
 * docs/research/2026-07-19-instagram-workers-egress-probe.md, which records exactly that split.
 *
 * THE PROBE THAT WOULD MEASURE THE REST NO LONGER EXISTS — it was removed in 0a32bbc, before the
 * deploy this phase is judged on, because it fetched a caller-supplied shortcode from our egress
 * on a public origin. Two tests in test/pipeline.test.mjs now make its reintroduction fail the
 * suite, including under a different filename. If you genuinely need the full table, re-add a
 * probe DELIBERATELY and temporarily, and heed the trap that made the old one dangerous: it
 * asserted on `shortcode_media`, the marker this task disproved, and a single-image post carries
 * none — so pointed at a single image it reported a false "blocked from Workers egress", the most
 * damaging wrong answer available here. Probe a REEL or a CAROUSEL.
 */

/**
 * INSTAGRAM'S UA GATE IS INVERTED FROM TIKTOK'S. Measured 2026-07-19 over four UAs:
 *
 *   facebookexternalhit/1.1  -> real, server-rendered payload
 *   Discordbot/2.0           -> real, server-rendered payload
 *   curl/8.4.0               -> real, server-rendered payload
 *   Chrome/122               -> ~598KB empty JS shell, NO payload, at HTTP 200   DECOY
 *
 * Claim to be a browser and Instagram assumes you have JavaScript and serves a large empty shell;
 * claim to be a crawler and it server-renders the content. OGInstagram documents it outright
 * (config.go:62). curl/8.4.0 succeeding is the decisive row — the least browser-like fingerprint
 * available gets the real content, which disproves the widely-repeated TLS/JA3 theory. The gate is
 * the UA, which is why InstaFix died: its curl_cffi sidecar impersonates Chrome, i.e. the exact UA
 * class that is served the decoy.
 *
 * This repo holds BOTH SIDES of the inversion as captured bytes rather than as a claim in a
 * comment: test/fixtures/instagram-single.html is the facebookexternalhit capture of
 * C79gQqLpkul (payload present) and instagram-decoy.html is the Chrome capture (no payload,
 * 597,851 bytes). The decoy carries no shortcode anywhere in it — it is a genuinely contentless
 * shell — so "the same post" is NOT checkable from the fixtures and is recorded here as capture
 * provenance instead: both were taken 2026-07-19, minutes apart, against that same URL.
 *
 * SENDING NO UA AT ALL IS NOT A WORKING BRANCH, and an earlier version of this file said it was.
 * Measured live 2026-07-20 against the exact URL this fetcher builds: an empty User-Agent gets
 * HTTP 302 to https://www.facebook.com/unsupportedbrowser, whose body carries zero
 * `data-media-type`. So an absent UA fails the content assertion immediately and loudly — the
 * SAME failure mode as TikTok, not the opposite one. (The crawler UA was re-measured in the same
 * run and still works: HTTP 200, 100,183 bytes, marker present.)
 *
 * TIKTOK IS THE EXACT OPPOSITE — there a crawler UA gets a ~7KB decoy and a plain Chrome UA gets
 * the real page — and src/platforms/tiktok/fetch.ts says so in language that reads almost
 * identically to this paragraph. DO NOT "FIX" THIS FILE TO MATCH IT. Tests assert mechanically
 * that this UA IS crawler-shaped and that TIKTOK_UA is NOT, so the conflation cannot be made
 * silently in either direction.
 *
 * NO CREDENTIALS OF ANY KIND. No cookie, no x-ig-app-id, no CSRF token, no session. There is
 * nothing to rotate and no device identity to generate — unlike TikTok, where upstream's
 * device-id machinery had to be reasoned about before being ruled moot.
 */
export const INSTAGRAM_UA = 'facebookexternalhit/1.1'

/**
 * "A REAL POST PAGE ARRIVED." The one content assertion, and it is `hasEmbedPost`, NOT
 * `shortcode_media`.
 *
 * THE PLAN NAMED shortcode_media FOR THIS FUNCTION AND IT IS WRONG ON THE COMMONEST POST ON THE
 * PLATFORM. Task 3 measured eleven live posts across three accounts: a SINGLE IMAGE ships
 * `"contextJSON":null` and is server-rendered into the markup, so its document contains no
 * `shortcode_media` anywhere. Asserting on the object would count every single-image post as
 * assert_fail — the counter that means "Instagram changed and we are blind" — while a reel and a
 * carousel looked perfectly healthy. A false alarm that fires on most of the platform is worse
 * than no alarm, because the real one is then unreadable.
 *
 * TWO CONJUNCTS, AND THEY ANSWER DIFFERENT QUESTIONS. `hasEmbedPost` is liveness — "is there a
 * real post in these bytes" — and is DELEGATED whole. `bodyIsComplete` is arrival — "did the bytes
 * stop early" — and belongs here rather than in the normalizer, because a truncated response is a
 * property of the FETCH, not of the page. Adding it is not a second spelling of the liveness
 * marker and does not weaken the delegation below; see bodyIsComplete for what it caught.
 *
 * It DELEGATES rather than re-implementing: normalize.ts is where finding the payload lives, and
 * that is where a platform change breaks us first. Two spellings of "did the page arrive" is two
 * things to keep in step when Instagram renames something, and the drift would be silent. Same
 * rule videoDetailScope states for TikTok.
 *
 * NOT "there is a usable post in it" — a page can arrive and still yield no Post. Deciding that is
 * the normalizer's job, one layer down, and two places answering it is two places that can
 * disagree. hasEmbedPost's own docstring records the resulting asymmetry and its direction: a
 * video page that lost only its blob is ok here and null there, so the drift surfaces as a loud
 * fetch_fail rather than as a reel served with no player.
 */
/**
 * "The body did not STOP EARLY." Orthogonal to liveness, and it is the second half of the page
 * assertion for the reason src/platforms/tiktok/fetch.ts already carries in writing: a
 * marker-only substring test lets a TRUNCATED response through as "the page arrived".
 *
 * INSTAGRAM'S MARKUP MARKER IS EXACTLY THE VULNERABLE SHAPE. `data-media-type` sits ~27% into the
 * document (measured: 27.0% single, 12.7% carousel, 21.2% reel), so it survives almost any cut.
 * Of the 99 truncations of each real fixture, the number that classified as "a real post page
 * arrived" before this function existed: single 72, reel 78, carousel 87.
 *
 * AND THE SINGLE-IMAGE CASE DID NOT MERELY MISCOUNT — IT MINTED A POST. A single-image page cut to
 * 30% normalized to a complete-looking Post with one media entry, a real author and an EMPTY
 * caption; worker.ts caches any truthy Post for POST_TTL, so that caption-less post would be
 * served to every client for the full TTL. Cut to 29% it yielded a Post with `media: []` — an
 * author, no image, no caption. The markup path has no "a post must have media" guard, so the
 * fetcher is the layer that has to refuse the body.
 *
 * WHY A STRUCTURAL TEST AND NOT A MARKER. The obvious alternative is the trailing
 * `s.cleanup(TimeSlice)` call, which sits at 100% of every real embed document and catches 237 of
 * 237 truncations to this test's 236. It was rejected on FAILURE DIRECTION: that string is
 * minified Facebook JS, so a variable rename — the single likeliest cosmetic change upstream can
 * make — would take every Instagram post to assert_fail and kill the platform outright. "The
 * document ends in a complete tag" cannot be broken by a minifier, a CSS class rename or a markup
 * restructure, because it is a property of HTML rather than of Instagram's build.
 *
 * NOT `</html>`, WHICH IS THE TRAP: the real embed pages do NOT close their document. All four
 * live captures end on `</script>` and carry no `</body>` and no `</html>` at all — the DECOY is
 * the one that ends `</body></html>`. So the intuitive completeness check is precisely backwards
 * here and would fail every healthy page.
 *
 * THE ONE THAT SLIPS THROUGH, stated rather than hidden: a cut landing exactly on a tag boundary
 * passes (1 of 297 measured). This is a cheap completeness test, not a proof of completeness.
 *
 * Read off the LAST 64 BYTES rather than by anchoring a regex on the whole body, so the cost is
 * O(1) on a 598KB decoy instead of a scan, and no hostile body can make it quadratic.
 */
export function bodyIsComplete(body: unknown): boolean {
  if (typeof body !== 'string') return false
  return /(<\/[a-z][a-z0-9]{0,14}>|\/>)\s*$/i.test(body.slice(-64))
}

export function hasEmbedPayload(body: unknown): boolean {
  return hasEmbedPost(body) && bodyIsComplete(body)
}

/**
 * "The PAGE did not answer" vs "the POST was rejected" — two different failures that would
 * otherwise share one counter, so a renamed marker, a 429, an edge block and a wave of genuinely
 * deleted links would all be indistinguishable, and they call for opposite responses.
 *
 * assert_fail means WE are broken: the decoy, a block page, a rate limit, or Instagram renaming
 * what the extractor looks for. THE DECOY IS WHY THIS SPLIT EARNS ITS KEEP ON THIS PLATFORM
 * SPECIFICALLY. A silently-flipped UA gate returns HTTP 200 with valid, plentiful HTML — the
 * single most likely way Instagram dies for us — so folded into fetch_fail it would be
 * indistinguishable from a page that simply failed to arrive, and the spec's alert (assert_fail >
 * 10% of a platform's requests over 15 minutes) would never fire.
 *
 * A DELETED OR PRIVATE POST IS ALSO assert_fail HERE, AND WHOEVER READS THAT ALERT MUST KNOW IT.
 * This is the one place the "WE are broken" reading above is not the whole truth. The 80,319-byte
 * "post unavailable" page carries neither marker — no data-media-type, no parseable blob — so it
 * cannot be told apart from a shell, and it lands in assert_fail. TikTok is the opposite (its
 * deleted page keeps the video-detail scope and stays ok:true, which an existing test pins by
 * name), so do not reason across the two platforms here.
 *
 * IT IS DELIBERATE AND IT IS THE PLAN'S CALL, not drift: Task 8 pins gone -> assert_fail with the
 * rationale "Instagram does not distinguish 'gone' from 'shell' on this endpoint, so we do not
 * invent a distinction we cannot observe", and re-measurement confirms there is no observable
 * distinguisher (`Sorry, this page`, `isn't available` and `PolarisErrorRoot` are all absent from
 * the capture). The plan's OWN counter table at Task 4 says fetch_fail instead — the plan
 * contradicts itself here, and this file follows the tested half.
 *
 * THE OPERATIONAL CONSEQUENCE: ordinary dead-link and private-account traffic feeds the 10%
 * alert, so the threshold is noisier on Instagram than on TikTok and a firing alert is NOT by
 * itself proof the gate flipped. Check the decoy's signature before concluding that: about half a
 * megabyte with no post in it (597,851 bytes on 2026-07-19; 538,096 to 538,111 bytes for five
 * posts on 2026-11-26, residential). The figure drifts between captures, so it is a hint for a
 * human reading an alert and never a check. If dead links ever swamp it in practice, the fix is a
 * positive "post unavailable" detector, not lowering the bar on the page assertion.
 *
 * The counters STACK, they do not replace: an assert_fail is also counted as a fetch_fail by the
 * worker's existing null path, which is this file's established pattern (worker.ts's
 * activity/oembed case already layers fetch_fail on top of api_miss). So assert_fail / fetch_fail
 * reads as "of the failures, this fraction were the page assertion".
 */
export type InstagramFetch =
  | { ok: true; html: string }
  | { ok: false; reason: 'assert_fail' }

/** PURE, so the classification is testable with no network and no stubbed globals. */
export function pageOutcome(body: unknown): InstagramFetch {
  return hasEmbedPayload(body)
    ? { ok: true, html: body as string }
    : { ok: false, reason: 'assert_fail' }
}

/**
 * WHAT AN INSTAGRAM SHORTCODE CAN BE — base64url and nothing else. The three live captures are
 * C79gQqLpkul, DaQ5CPTki4E and Da5ynsiuAZ_; `-` and `_` are legal and must not be rejected, and
 * the {1,64} bound is slack over the historical 11 characters rather than a measured maximum.
 *
 * THIS EXISTS BECAUSE encodeURIComponent IS NOT SUFFICIENT ON ITS OWN, which the comment below it
 * used to imply and a reviewer disproved. encodeURIComponent escapes `/` but NOT `.`, so the two
 * shortest traversal codes there are walked straight out of the pinned path during URL parsing:
 *
 *   '..' -> https://www.instagram.com/p/../embed/captioned/  => the wire path is /embed/captioned/
 *   '.'  -> https://www.instagram.com/p/./embed/captioned/   => the wire path is /p/embed/captioned/
 *
 * REACHABLE FROM A PUBLIC URL, not just from a stale cache. The permalink route cannot deliver it
 * (WHATWG URL normalises `%2e%2e` before route() sees it, and /p/%2e%2e lands on kind 'site'), but
 * the Mastodon-spoof route can: encodeStatusId is a numeric encoding of an ARBITRARY key and
 * parseRefKey percent-decodes each component, so `ig:p:%2e%2e` round-trips to code '..' through
 * /api/v1/statuses/{digits}, /users/{h}/statuses/{id} and /_oembed/{id} alike.
 *
 * The blast radius was bounded — both escaped paths answer HTTP 200 with markerless shell, so no
 * wrong body ever reached a client — but the cost was a fabricated ~600-700KB upstream request per
 * hit, made with OUR egress, on a path we never meant to request. Refusing before the fetch is
 * strictly cheaper than discovering it upstream.
 *
 * THE SAME SHAPE EXISTS IN fetchTikTok and is fixed there in the same commit, for the same reason
 * and with the same argument: `..` collapses https://www.tiktok.com/@i/video/.. to /@i/.
 */
const SHORTCODE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * ASSERT ON CONTENT, NEVER ON STATUS, NEVER ON CONTENT-TYPE, AND NEVER ON SIZE. All three lie
 * here: the decoy is HTTP 200 with an ordinary text/html, and it is LARGER than the real payload
 * — so every instinct that reaches for a size or status check is not merely uninformative but
 * actively backwards. A nonexistent shortcode is also HTTP 200.
 *
 * HOW MUCH LARGER MOVES, which is a second reason no size rule belongs here. On 2026-07-19 it was
 * six times larger (597,851 bytes against 100,183). On 2026-11-26 it was two to three times larger:
 * 538 KB against 202 to 259 KB for four real posts (two images, a carousel, a video) and 182 KB for
 * a post whose embed Instagram renders broken, all fetched minutes apart from a residential host,
 * not a Worker. A threshold tuned to either capture would be wrong on the other.
 *
 * ONE SPELLING OF THE URL, FOR EVERY SURFACE. `/reel/{code}/embed/captioned/` and
 * `/p/{code}/embed/captioned/` return byte-identical payloads (verified 2026-07-19), so this
 * fetcher never has to know which surface the link came from — and Task 2's router, which
 * collapses /p, /reel, /reels and /tv onto one `kind:'p'` ref, is what makes that sound. The `kind`
 * is deliberately not consulted below except to refuse a story.
 *
 * THE URL IS PINNED BY THE SHORTCODE CHECK ABOVE, NOT BY `encodeURIComponent`, and an earlier
 * version of this comment had that backwards. router.ts's instagram() requires only that the code
 * segment be TRUTHY (there is no shape check there) and route() safeDecodes segments first, so a
 * hostile code genuinely does reach this function — but encodeURIComponent alone does not stop it,
 * because it escapes `/` and not `.`. SHORTCODE is what makes the invariant true.
 *
 * encodeURIComponent STAYS ANYWAY, as the second layer, and it is now redundant BY CONSTRUCTION:
 * SHORTCODE admits only [A-Za-z0-9_-], on which encodeURIComponent is a no-op. That means no test
 * driving fetchInstagram can observe its removal — stated plainly rather than left for the next
 * reader to discover, because the honest status of a guard matters more than the appearance of
 * coverage. It is here so that LOOSENING the shape check (a plausible future edit — Instagram
 * could mint a code shape this rejects) cannot silently reopen the traversal at the same time.
 * Delete it only together with SHORTCODE, never on its own.
 *
 * A THROWN fetch is deliberately NOT caught here: worker.ts's loadPost already treats a thrown
 * live-fetch as a null, and a transport failure (DNS, timeout, reset) is not evidence about
 * Instagram's gate. Catching it to relabel it assert_fail would dilute the one signal this type
 * exists to carry.
 */
export async function fetchInstagram(ref: Extract<PostRef, { p: 'ig' }>): Promise<InstagramFetch> {
  // STORIES HAVE NO /embed/captioned/ EQUIVALENT and are out of scope for this phase (see the
  // plan's Task 2 for the three reasons). It carries no `code` at all, so falling through would
  // fetch `/p/undefined/embed/captioned/`: a fabricated upstream request on a shape this endpoint
  // does not serve. Narrowing here rather than guessing.
  //
  // A STORY REF IS REACHABLE, and an earlier version of this comment claimed the opposite — that
  // it "cannot happen" and could only arrive "from a STALE CACHE ENTRY". Both were wrong. Task 2's
  // router never mints one from a PERMALINK, but PostRef has declared {kind:'story', user, id}
  // since Phase 1 and refKey/parseRefKey round-trip it through `ig:story:{user}:{id}` — so an
  // unauthenticated caller can mint story refs at will through all three spoof endpoints
  // (/api/v1/statuses/{digits}, /users/{h}/statuses/{id}, /_oembed/{id}), which is the same
  // channel that made the `..` traversal above reachable. Refs arriving in this function are NOT
  // router-shaped; do not inherit that belief.
  //
  // assert_fail is the imperfect counter for it — nothing about Instagram is broken — but the
  // volume is a hand-crafted status id rather than real traffic, and a third reason for it would
  // cost more than the pollution it prevents.
  if (ref.kind === 'story') return { ok: false, reason: 'assert_fail' }
  // A code that cannot be a shortcode has no right answer upstream, so no request is spent
  // discovering that. This is what actually pins the URL invariant; encodeURIComponent below stays
  // as the second layer, because the two fail in different directions and neither is redundant.
  if (!SHORTCODE.test(ref.code)) return { ok: false, reason: 'assert_fail' }
  const res = await askTwice(
    `https://www.instagram.com/p/${encodeURIComponent(ref.code)}/embed/captioned/`,
    // The `accept` header mirrors fetchTikTok's: strictly more browser-like on a gated path, and
    // not measured to be load-bearing either way. The UA is the gate.
    { headers: { 'user-agent': INSTAGRAM_UA, accept: 'text/html' } },
  )
  return pageOutcome(await res.text())
}

/**
 * THE PRIVATE-ACCOUNT FALLBACK SURFACE. fetchInstagram uses /embed/captioned/, where a private post
 * is BYTE-IDENTICAL to a deleted one — measured 2026-07-21 with two real private posts and a
 * fabricated deleted code: all three are the same ~81KB "unavailable" shell, no username, no marker.
 * The full /p/{code}/ page is the ONE surface that names the account: a private post server-renders
 * "username" with no media; a deleted post renders neither. This survives Cloudflare egress — the
 * ONE IG signal besides the happy path that has been confirmed from Workers (probe 2026-07-21:
 * `"username":"fixture_user_1"` present, no data-media-type), which is why private is reachable here
 * and nowhere else on this platform.
 *
 * FALLBACK-ONLY, and that is the cost containment. It runs ONLY after the embed already failed — a
 * minority of IG traffic (deleted + private + blocked) — never on the happy path, and the rendered
 * result is response-cached for RESP_TTL, so a wave of dead links re-fetches once per code per 15
 * minutes. The page is 0.6–2.2MB against the embed's 100-260KB (100KB in July; 202-259KB for four
 * posts on 2026-11-26, residential), so it is deliberately not primary.
 *
 * Returns the body or null. A thrown/failed fallback is simply "no gate signal" and falls through to
 * today's generic failure — it must NEVER turn a private detection into a louder error, so the fetch
 * is caught here (unlike fetchInstagram's, whose throw is a real transport signal the worker reads).
 */
/**
 * THE COPYRIGHT-BLOCKED RECOVERY SURFACE — Instagram's v1 USER FEED, fetched ONLY for a post whose
 * embed came back rights-struck. Returns the body or null; a throw is "no recovery", never an error.
 *
 * WHY THIS ENDPOINT AT ALL. `/embed/captioned/` omits `video_url` entirely when the post's audio is
 * major-label catalog Meta declines to sub-license to embedders, so a real video renders as a still
 * (the defect reported 2026-07-26 on /reel/DbN6SsKum-9/). The gate lives on the Polaris WEB
 * serializer, which HAS a `copyright_blocked` field. This endpoint answers with the v1 shape, which
 * has NO key matching /copyright/ anywhere on the item — nothing to enforce — so `video_versions[]`
 * comes back intact. Measured 2026-07-26, COOKIE-FREE and TOKEN-FREE: HTTP 200, and the top
 * rendition served HTTP 206 `video/mp4` on a range request.
 *
 * `x-ig-app-id` IS THE LOAD-BEARING HEADER, not the UA. Without it this path answers 302 to a login
 * page; with it, the crawler UA we already use is accepted. Measured both ways.
 *
 * USER-SCOPED, NOT MEDIA-SCOPED, and that asymmetry is the cost of the whole approach. There is no
 * "give me this shortcode" form of it that survives logged-out — `i.instagram.com/api/v1/media/{id}/info/`
 * answers `login_required` (logout_reason 33) from our egress today, which is also why Cobalt's
 * primary anonymous path no longer works. So we ask for the ACCOUNT's recent posts and pick ours out
 * of the page (recoveredMediaFrom is shortcode-scoped for exactly this reason). Two consequences,
 * both accepted rather than hidden: an OLDER blocked reel falls outside the window and stays a still,
 * and we spend ~500KB to recover one video.
 *
 * FALLBACK-ONLY, which is the entire cost containment, and it is enforced by the CALLER: worker.ts
 * reaches this only when instagramCopyrightBlocked() is true on a payload we already have. That
 * predicate is false on every healthy post — pinned by a test — so the happy path never pays for it,
 * and the rendered result is response-cached for RESP_TTL like any other.
 *
 * NOT egress-confirmed. Every measurement above is from a RESIDENTIAL host, and Instagram is known to
 * treat Cloudflare datacenter IPs differently on other surfaces (the ~598KB decoy is the standing
 * proof). This is written to FAIL SAFE rather than to be trusted: a refusal, a redirect, a decoy or a
 * throw all produce null, and null degrades to the cover still we already ship today. The worst case
 * is therefore "unchanged from before this existed", never a regression.
 */
const IG_HANDLE = /^[A-Za-z0-9._]{1,40}$/
export const IG_WEB_APP_ID = '936619743392459'

/**
 * HOW MANY PAGES OF THE ACCOUNT FEED THE RECOVERY WILL WALK, and the whole reason it walks at all.
 *
 * THE DEFECT, reported from production 2026-08-09: instagram.com/reel/DZxLuleoEoC/ rendered a frozen
 * image while the same reel played on a rival. The reporter's own observation is what located it —
 * ten other Instagram videos worked that day, so nothing about the account, the egress or the format
 * could be the cause. The difference is AGE. This endpoint returns twelve posts and ignores `count`
 * (measured: `count=50` still answers twelve, with `more_available: true`), so the recovery could
 * only ever repair a post inside an account's twelve most recent. The reported reel was from June.
 *
 * MEASURED FROM CLOUDFLARE EGRESS with `wrangler dev --remote`, walking `next_max_id`:
 *
 *   page 1  200 application/json  529,497 B  12 items  more=true   not found
 *   page 2  200 application/json  540,750 B  12 items  more=true   not found
 *   page 3  200 application/json  526,339 B  12 items  more=true   FOUND: video_versions 3,
 *                                                                  720x1280, like_count 113,385
 *
 * So pagination is not gated the way the surfaces around it are, and the renditions survive on a
 * later page exactly as they do on the first. That measurement is from the datacenter, not a laptop.
 *
 * THREE, NOT MORE. Each page is ~530 KB and a request, and this runs inside the crawler's budget on a
 * path that has ALREADY failed its embed. Thirty-six posts is the window this buys; an account that
 * posts daily still gets a month. An unbounded walk would be a slow unfurl, which on this project
 * means no card at all rather than a late one — see MUX_WAIT_BOT_MS for the same lesson learned on
 * YouTube the day before this.
 *
 * IT STOPS THE MOMENT IT FINDS THE POST, so the common case (a recent post, page one) costs exactly
 * what it costs today and pays nothing for this.
 */
const IG_FEED_MAX_PAGES = 3

/**
 * AND A WALL CLOCK ON THE WALK, because a page count alone is not a latency bound.
 *
 * Measured from Cloudflare egress with the walk in place, cold, as a crawler:
 *
 *   page-one post, no walk needed    2.57s     (the cost this path already had)
 *   third-page post, full walk       4.21s     og:video present, the reported reel repaired
 *
 * A page is ~0.8s and ~530 KB, so three of them is most of a crawler's patience. This project spent
 * the previous day learning that an unfurl which answers too late is not a late card, it is NO card
 * (see MUX_WAIT_BOT_MS), and trading a frozen image for an absent one would be a worse bug than the
 * one being fixed here.
 *
 * SO THE WALK IS ALLOWED ONLY WHILE THERE IS TIME FOR IT. A new page is not STARTED once the walk has
 * already spent this long; whatever page is in flight is still read. The bound is on the extra work
 * this change introduces, not on the request as a whole, which is why it is a plain elapsed check
 * rather than a deadline threaded down from the route: the caller's budget is already enforced above
 * it, and two budgets disagreeing is worse than one that is slightly conservative.
 *
 * WHEN IT CUTS OFF, the answer is the first page, which is exactly what this function returned before
 * pagination existed. A slow account therefore degrades to today's behaviour rather than to a
 * timeout, and the post that could not be reached ships the cover still it ships now.
 */
const IG_FEED_WALK_BUDGET_MS = 1600

/**
 * `wanted` is the shortcode the caller is trying to repair. Passing it is what lets this stop early
 * and what makes the extra pages conditional rather than routine; without it the behaviour is
 * page-one-only, exactly as before.
 *
 * ON A MISS IT RETURNS THE FIRST PAGE, never null and never the last one fetched. The caller's
 * `recoveredMediaFrom` is pure and simply finds nothing, which is the answer it already gets today —
 * so a walk that fails leaves the degraded-still behaviour untouched rather than replacing one
 * failure with another.
 */
export async function fetchInstagramUserFeed(
  username: unknown, wanted?: string, maxPages: number = IG_FEED_MAX_PAGES,
): Promise<string | null> {
  // The handle reaches here off a PARSED payload, not off the router, so it is shape-checked before
  // it is interpolated into a path — the same discipline SHORTCODE applies above, and for the same
  // reason: `.` is not escaped by encodeURIComponent and two of them traverse.
  if (typeof username !== 'string' || !IG_HANDLE.test(username)) return null
  try {
    /**
     * THE sec-fetch-* TRIO IS MANDATORY AND MUST BE SET BY HAND — omitting it does not mean "absent",
     * it means WRONG. fetch() (undici in Node, and the Workers runtime alike) stamps
     * `sec-fetch-site: cross-site` on a request it originates, and Instagram rejects that on its own
     * API with a 26-byte body reading "SecFetch Policy violation." at HTTP 200.
     *
     * THIS WAS CAUGHT BY VERIFICATION, NOT BY REVIEW, and it is worth recording why it survived so
     * long: every manual probe used curl, which sends NO sec-fetch headers at all and is waved
     * through. Only real fetch() traffic trips the policy — so the endpoint measured perfectly by hand
     * and failed the moment our own code called it. A hand-probe and the shipped client are different
     * clients, exactly as Facebook's crawler-UA-vs-browser gate turned out to be.
     *
     * `same-origin` + a referer on the profile is what the real web app sends for this call, and the
     * 200-with-a-text-body failure mode is another reminder that status carries no information here.
     */
    const res = await askTwice(
      `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(username)}/username/?count=12`,
      {
        headers: {
          'user-agent': INSTAGRAM_UA,
          accept: 'application/json',
          'x-ig-app-id': IG_WEB_APP_ID,
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
          referer: `https://www.instagram.com/${encodeURIComponent(username)}/`,
        },
      },
    )
    const first = await res.text()
    // `wanted` absent, or already on page one: identical to the behaviour this function has always
    // had, with no extra request made.
    if (typeof wanted !== 'string' || !wanted || first.includes(`"${wanted}"`)) return first

    let cursor = nextMaxId(first)
    const walkStarted = Date.now()
    for (let page = 2; page <= maxPages && cursor; page++) {
      // Checked BEFORE the request, never after: the point is to avoid starting work that will
      // arrive too late to be drawn, not to abandon bytes already paid for.
      if (Date.now() - walkStarted >= IG_FEED_WALK_BUDGET_MS) break
      // NO-RETRY: deliberate. This walk runs inside IG_FEED_WALK_BUDGET_MS, and a retry would spend
      // the budget the walk exists to protect. A missed page costs CANDIDATES, not the card — the
      // first page has already been fetched (with a retry) by the time this loop runs.
      // See src/fetchretry.ts.
      const more = await fetch(
        `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(username)}/username/`
        + `?count=12&max_id=${encodeURIComponent(cursor)}`,
        {
          headers: {
            'user-agent': INSTAGRAM_UA,
            accept: 'application/json',
            'x-ig-app-id': IG_WEB_APP_ID,
            'sec-fetch-site': 'same-origin',
            'sec-fetch-mode': 'cors',
            'sec-fetch-dest': 'empty',
            referer: `https://www.instagram.com/${encodeURIComponent(username)}/`,
          },
        },
      )
      const body = await more.text()
      // ASSERT ON CONTENT: this endpoint answers a refusal with HTTP 200 and a text body, so a page
      // that does not carry the code is simply the wrong page and the walk continues or stops.
      if (body.includes(`"${wanted}"`)) return body
      cursor = nextMaxId(body)
    }
    return first
  } catch {
    return null
  }
}

/** The pagination cursor, or null when the feed says there is no further page. */
function nextMaxId(body: string): string | null {
  try {
    const j = JSON.parse(body) as { more_available?: unknown, next_max_id?: unknown }
    return j.more_available === true && typeof j.next_max_id === 'string' ? j.next_max_id : null
  } catch {
    return null
  }
}

export async function fetchInstagramFullPage(ref: Extract<PostRef, { p: 'ig' }>): Promise<string | null> {
  if (ref.kind === 'story') return null
  if (!SHORTCODE.test(ref.code)) return null
  try {
    const res = await askTwice(`https://www.instagram.com/p/${encodeURIComponent(ref.code)}/`, {
      headers: { 'user-agent': INSTAGRAM_UA, accept: 'text/html' },
    })
    return await res.text()
  } catch {
    return null
  }
}

/**
 * INSTAGRAM'S oEmbed, ASKED ONLY FOR WHY A REEL'S VIDEO IS WITHHELD. Returns `{ status, body }` or null; the
 * reading is instagramAudienceGate's, in normalize.ts, which has the measurement.
 *
 * The `/reel/` form of the url and these two headers are the request measured from a Worker on 2026-10-30, so
 * they are not to be tidied into the `/p/` form the other fetchers use without measuring that form first.
 *
 * THE STATUS IS RETURNED BECAUSE IT IS PART OF THE ANSWER: the gate is a 400 with JSON, and a public reel gets a
 * 403 reading "Private media". A 400 is not retried (worthAskingAgain), so the one extra ask only ever spends
 * itself on a refused request. The timeout bounds a label, never a card: on a miss the neutral note stays.
 * Measured at 66 to 117 ms for every answer above.
 */
const IG_GATE_MS = 1500

export async function fetchInstagramAudienceGate(code: string): Promise<{ status: number, body: string } | null> {
  if (!SHORTCODE.test(code)) return null
  const reel = encodeURIComponent(`https://www.instagram.com/reel/${code}/`)
  try {
    const res = await askTwice(`https://www.instagram.com/api/v1/oembed/?url=${reel}`, {
      headers: { 'user-agent': INSTAGRAM_UA, accept: 'application/json' },
      signal: AbortSignal.timeout(IG_GATE_MS),
    })
    return { status: res.status, body: await res.text() }
  } catch {
    return null
  }
}

/**
 * THE SHORTCODE-SCOPED RECOVERY: one anonymous GraphQL POST that answers with the v1 media shape.
 * Returns the body or null; a throw is "no recovery", never an error.
 *
 * WHY THIS IS THE FIRST THING TRIED for a rights-struck post. fetchInstagramUserFeed above works and
 * is kept, but it is ACCOUNT-scoped: there was no logged-out shortcode form of the v1 serializer, so
 * it asks for the account's recent posts and picks ours out. Instagram serves exactly 12 items
 * whatever `count` requests (measured at 33 and 50, both 12), so a blocked reel further back stayed a
 * still — reported 2026-08-02 on /reel/DX7byl-oyGR/, roughly 60 posts deep, which InstaFix-derived
 * services played and we drew as a photo. Paging to it took five requests and 2.45 MB.
 *
 * This endpoint dissolves that problem rather than widening it: addressed by the POST, there is no
 * window to fall outside and an ancient blocked reel costs exactly what a fresh one does.
 *
 * MEASURED, with Node's fetch() rather than curl, cookie-free and token-free, on that exact reel:
 * HTTP 200, 21,648 bytes, 429ms, `video_versions` present, and no `copyright_blocked` key anywhere in
 * the payload — the same absence that makes the user feed work, because this is a different ADDRESS
 * onto that serializer, not a different format. recoveredMediaFrom reads both envelopes for exactly
 * that reason.
 *
 * NOT curl, DELIBERATELY, AND THAT IS THE WHOLE POINT OF SAYING SO. The sibling endpoint above
 * carries a long note about a probe that measured perfectly by hand and was refused the moment the
 * shipped client called it, because fetch() stamps sec-fetch headers curl never sends. So this was
 * verified with the client shape that will actually run.
 *
 * `lsd` ONLY HAS TO BE SELF-CONSISTENT. It is Meta's CSRF-ish token; the body value and the X-FB-LSD
 * header must match each other, and a freshly random one is accepted — no session, no cookie jar, no
 * prior page load to scrape it from. Verified with random bytes.
 *
 * THE doc_id ROTS, and that is a known, accepted cost rather than an oversight. It is Env-overridable
 * (IG_GRAPHQL_DOC_ID) so a rotation is a config change. When it dies this returns null and the older
 * recoveries — the user feed, then the yt-dlp container — carry the card, so the failure is a quiet
 * loss of rendition quality and never a broken embed. That layering is why depending on a magic
 * number here is defensible at all.
 *
 * NOT EGRESS-CONFIRMED, and this caveat is sharper than usual: the OTHER media-scoped anonymous
 * surface, `i.instagram.com/api/v1/media/{id}/info/`, already answers login_required from our egress
 * today (see fetchInstagramUserFeed). A media-scoped Instagram endpoint being refused specifically
 * from Cloudflare is the documented pattern here, not a hypothetical. Every failure lands on the
 * existing chain, so the residential evidence bounds the UPSIDE — the win may be zero from Workers —
 * rather than the downside.
 */
export const IG_GRAPHQL_DOC_ID = '27128499623469141'
/** The documented root as a key holding an object. See the content check at the end of the fetcher. */
const GQL_ROOT_OBJECT = /"xdt_api__v1__media__shortcode__web_info"\s*:\s*\{/

/**
 * THE SHORTCODE GRAPHQL ANSWER, from whichever of the two queries still answers, or null.
 *
 * TWO QUERIES SINCE 2026-11-24. `graphql_recovered` fell from 43-70 a day to zero on 2026-11-19, and
 * `/_igprobe` measured why from production: the query below (PolarisPostRootQuery) answers
 * `"Rate limit exceeded"` to this egress, every time. yt-dlp 2026.11.23's logged-out query
 * (fetchLoggedOutPostQuery) answered from the same egress with the post, its logged-out media and
 * `video_versions`, once it sent the homepage's whole cookie jar. The old one is still asked first: it
 * is one ~22 KB request and fails in about 100 ms, so if Instagram lifts the limit the cheap path comes
 * back by itself.
 *
 * EITHER WAY THE CALLER GETS THE OLD ENVELOPE. The new answer's media object is the same v1 item
 * (normalize.ts v1Item reads both), so it is re-wrapped as
 * `{data:{xdt_api__v1__media__shortcode__web_info:{items:[item]}}}` and every parser and card
 * downstream is unchanged.
 *
 * WHICH QUERY ANSWERED goes in `answered.via`, because the envelope no longer says. worker.ts counts
 * `gql_loggedout` from it beside the counter that used the answer (analytics.ts has why). An
 * out-parameter rather than a new return shape, the same pattern as FetchReport.reason: the body is
 * still what every caller and test reads, and the fetcher still counts nothing itself. Left unset
 * when neither query answered.
 *
 * THE TWO DO NOT COST THE SAME, and the old query's ~22 KB figure is not the stage's cost any more.
 * Measured from production through /_igprobe on 2026-11-26: the logged-out query answered 386,348
 * bytes, after a 538,294-byte homepage that loggedOutSession fetches once per isolate every
 * SESSION_TTL_MS.
 */
export type GraphQLVia = 'post_root' | 'logged_out'

export async function fetchInstagramGraphQLMedia(
  code: unknown, docId?: string, answered?: { via?: GraphQLVia },
): Promise<string | null> {
  if (typeof code !== 'string' || !SHORTCODE.test(code)) return null
  const old = await fetchPostRootQuery(code, docId)
  if (old) {
    if (answered) answered.via = 'post_root'
    return old
  }
  const out = await fetchLoggedOutPostQuery(code)
  if (out && answered) answered.via = 'logged_out'
  return out
}

async function fetchPostRootQuery(
  code: unknown, docId?: string,
): Promise<string | null> {
  // Same shape check the embed path applies, and for the same reason: this reaches a url.
  if (typeof code !== 'string' || !SHORTCODE.test(code)) return null
  try {
    const lsd = Array.from(crypto.getRandomValues(new Uint8Array(12)))
      .map(b => b.toString(16).padStart(2, '0')).join('')
    const body = new URLSearchParams({
      doc_id: (typeof docId === 'string' && /^\d{6,32}$/.test(docId)) ? docId : IG_GRAPHQL_DOC_ID,
      lsd,
      server_timestamps: 'true',
      variables: JSON.stringify({
        shortcode: code,
        __relay_internal__pv__PolarisAIGMMediaWebLabelEnabledrelayprovider: false,
      }),
    })
    const res = await askTwice('https://www.instagram.com/graphql/query/', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'Mozilla/5.0',
        'x-fb-friendly-name': 'PolarisPostRootQuery',
        'x-fb-lsd': lsd,
      },
      body,
    })
    if (!res.ok) return null
    const text = await res.text()
    /**
     * ASSERT ON CONTENT, NOT ON STATUS. This surface answers HTTP 200 with a refusal body — the
     * sibling endpoint's "SecFetch Policy violation." at 200 is the standing example — so a 200 is
     * not evidence of anything. The only acceptable answer carries the documented root; anything
     * else is a refusal, a decoy or a rotated doc_id, and all three mean "no recovery".
     *
     * THE ROOT AS A KEY WITH AN OBJECT, not the bare name. An age-gated or nonexistent post answers
     * HTTP 200 with `"data":null` and a `field_exception` error whose `"path"` array names the root
     * (measured 2026-10-14 on a 25+ reel and on a made-up code), so the bare string matched a refusal.
     * The parsers downstream found no items and nothing broke, but a check that passes on the refusal
     * it exists to reject is not the check this comment describes. Whitespace-tolerant, because a
     * key-then-object test that depends on the serializer's spacing would break on a reformat.
     */
    return GQL_ROOT_OBJECT.test(text) ? text : null
  } catch {
    return null
  }
}

/** yt-dlp 2026.11.23's logged-out post query (extractor/instagram.py). See fetchInstagramGraphQLMedia. */
export const IG_LOGGED_OUT_DOC_ID = '27130156389949648'
const IG_LOGGED_OUT_FRIENDLY = 'PolarisLoggedOutDesktopWWWPostRootContentQuery'
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** The media pk a shortcode encodes (base64url digits), as yt-dlp's _id_to_pk; "" for a bad code. */
export function shortcodeToPk(code: string): string {
  let n = 0n
  for (const ch of code) {
    const v = B64URL.indexOf(ch)
    if (v < 0) return ''
    n = n * 64n + BigInt(v)
  }
  return n.toString()
}

/** Every cookie a response set, as one Cookie header. Handles the comma inside `Expires`. */
export function cookieHeaderOf(res: Response | null): string {
  const h = res?.headers as (Headers & { getSetCookie?: () => string[] }) | undefined
  const lines = h?.getSetCookie ? h.getSetCookie() : (h?.get('set-cookie') ?? '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/)
  return lines.map(l => l.split(';')[0].trim()).filter(kv => /^[A-Za-z0-9_.-]+=\S*$/.test(kv)).join('; ')
}

/**
 * THE HOMEPAGE SESSION THE LOGGED-OUT QUERY NEEDS: the `lsd` token and the cookie jar. ISOLATE-LOCAL
 * AND SHORT-LIVED. The homepage is ~540 KB, so fetching it per card would cost more than the full-page
 * fallback this exists to spare; one session is reused for SESSION_TTL_MS and dropped the moment a
 * query answers with anything but the documented root, so a session Instagram stopped honouring is
 * never retried. No account and no credential is involved: these are the cookies any logged-out
 * browser receives, and they never leave this isolate except to instagram.com.
 */
const SESSION_TTL_MS = 10 * 60 * 1000
let igSession: { lsd: string; cookie: string; csrf: string; at: number } | null = null

async function loggedOutSession(): Promise<typeof igSession> {
  if (igSession && Date.now() - igSession.at < SESSION_TTL_MS) return igSession
  igSession = null
  try {
    // NO-RETRY: deliberate. This is a ~540 KB page fetched once per SESSION_TTL_MS; a second ask on a
    // refusal doubles the cost of the one fallback that exists to save bytes, and the caller already
    // falls through to the full page when there is no session.
    const res = await fetch('https://www.instagram.com/', { headers: { 'user-agent': BROWSER_UA, accept: 'text/html' } })
    const html = await res.text()
    const eqmc = /<script\b[^>]*\bid="__eqmc"[^>]*>(\{.*?\})<\/script>/s.exec(html)
    let lsd = ''
    if (eqmc) {
      try { const l = (JSON.parse(eqmc[1]) as { l?: unknown }).l; if (typeof l === 'string') lsd = l } catch { /* older shape */ }
    }
    lsd ||= /\["LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1] ?? ''
    const cookie = cookieHeaderOf(res)
    const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(cookie)?.[1] ?? ''
    if (!lsd || !cookie) return null
    igSession = { lsd, cookie, csrf, at: Date.now() }
    return igSession
  } catch {
    return null
  }
}

/** The root of the logged-out answer: a media object, publicly viewable while logged out. */
const LOGGED_OUT_MEDIA = /"if_not_gated_logged_out"\s*:\s*\{/

async function fetchLoggedOutPostQuery(code: string): Promise<string | null> {
  const pk = shortcodeToPk(code)
  if (!pk) return null
  const s = await loggedOutSession()
  if (!s) return null
  const api = {
    'x-ig-app-id': IG_WEB_APP_ID, 'x-asbd-id': '359341', 'x-ig-www-claim': '0',
    origin: 'https://www.instagram.com', accept: '*/*', 'user-agent': BROWSER_UA,
    'accept-language': 'en-US,en;q=0.9', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
    cookie: s.cookie,
  }
  try {
    // THE RULING FIRST, as yt-dlp does: the csrf header is sent only once Instagram says this content is
    // viewable. Measured from production 2026-11-24: 200 `{"status":"ok"}` in ~100 ms.
    // NO-RETRY: deliberate. A failed ruling only withholds the csrf header from the query below; it
    // decides nothing on its own, so asking it twice would buy no card.
    const ruling = await fetch(`https://www.instagram.com/api/v1/web/get_ruling_for_content/?content_type=MEDIA&target_id=${pk}`,
      { headers: api, redirect: 'manual' })
    const rulingOk = /"status"\s*:\s*"ok"/.test(await ruling.text())
    // NO-RETRY: deliberate. This is the second query of a fallback that already followed a failed one,
    // and a refusal drops the session so the next card starts clean; the full page still runs after it.
    const res = await fetch('https://www.instagram.com/api/graphql', {
      method: 'POST', redirect: 'manual',
      headers: { ...api, 'content-type': 'application/x-www-form-urlencoded', 'x-fb-friendly-name': IG_LOGGED_OUT_FRIENDLY,
        'x-fb-lsd': s.lsd, 'x-requested-with': 'XMLHttpRequest', referer: `https://www.instagram.com/p/${code}/`,
        ...(rulingOk && s.csrf ? { 'x-csrftoken': s.csrf } : {}) },
      body: new URLSearchParams({ lsd: s.lsd, fb_api_caller_class: 'RelayModern', fb_api_req_friendly_name: IG_LOGGED_OUT_FRIENDLY,
        server_timestamps: 'true', variables: JSON.stringify({ media_id: pk }), doc_id: IG_LOGGED_OUT_DOC_ID }),
    })
    const text = res.ok ? await res.text() : ''
    // ASSERT ON CONTENT: the decoy is a 540 KB HTML page at 200 (measured with only csrftoken sent).
    if (!LOGGED_OUT_MEDIA.test(text)) {
      igSession = null
      return null
    }
    const item = (JSON.parse(text) as { data?: { xig_polaris_media?: { if_not_gated_logged_out?: unknown } } })
      ?.data?.xig_polaris_media?.if_not_gated_logged_out
    if (!item || typeof item !== 'object' || (item as { code?: unknown }).code !== code) return null
    return JSON.stringify({ data: { xdt_api__v1__media__shortcode__web_info: { items: [item] } } })
  } catch {
    igSession = null
    return null
  }
}

/** Test seam: forget the cached homepage session. */
export function resetInstagramSessionForTests(): void {
  igSession = null
}

/**
 * THE LOGGED-IN READ: ONE GET OF A POST'S MEDIA INFO WITH A THROWAWAY ACCOUNT'S COOKIES. Returns what
 * Instagram answered (status, the redirect's path, the body) or null when nothing came back. Reading it
 * is normalize.ts's job (instagramLoggedInCard, instagramSessionDead).
 *
 * CALLED ONLY ON AN AGE GATE, by igLoggedIn in worker.ts, after the cookie-free reads have already
 * produced Instagram's own age verdict. The owner decided on 2026-11-29 to spend a throwaway account
 * there, knowing it will be flagged or locked and replaced in time. No other path calls this.
 *
 * THE REQUEST IS yt-dlp 2026.11.23's LOGGED-IN BRANCH. `InstagramIE._real_extract` (yt_dlp/extractor/
 * instagram.py) checks `_is_logged_in` (a `sessionid` cookie for instagram.com) and then asks
 * `{_API_BASE_URL}/media/{_id_to_pk(shortcode)}/info/` with `_api_headers` and the jar. For the web app
 * id, `_API_BASE_URL` is https://www.instagram.com/api/v1. The headers are verbatim: X-IG-App-ID
 * 936619743392459, X-ASBD-ID 359341, X-IG-WWW-Claim 0, Origin https://www.instagram.com, and Accept
 * set to the any-type wildcard.
 * It reads `items[0]` of the answer with `_extract_product`, the same function its logged-out branch
 * reads `if_not_gated_logged_out` with, which is why the card here can reuse instagramGraphQLCard.
 *
 * WHAT DIFFERS FROM yt-dlp, and each difference is this repo's measurement, not a guess:
 *   - yt-dlp sends this request through curl-cffi impersonating Chrome, so the user agent is Chrome's.
 *     BROWSER_UA is the same Chrome string the logged-out query sends. The TLS fingerprint is the
 *     Worker's own and cannot be changed. The logged-out query is impersonated in yt-dlp too, and it
 *     answers this Worker without impersonation (production, 2026-11-24), which is the only evidence
 *     that Instagram's API does not require the fingerprint. NOT MEASURED for this endpoint.
 *   - The sec-fetch trio is set by hand, because fetch() stamps `sec-fetch-site: cross-site` and
 *     Instagram answers that with "SecFetch Policy violation." at HTTP 200 (fetchInstagramUserFeed).
 *   - `redirect: 'manual'`. yt-dlp's dead-session test is a redirect to /accounts/login or to `/`
 *     (`_is_login_redirect`), so the redirect is part of the answer and is returned rather than
 *     followed. It also keeps the Cookie header from being re-sent to wherever a redirect points.
 *
 * NO-RETRY: deliberate. A second ask spends the account a second time on the same post, and a refusal
 * from a flagged session is not something a retry heals. The owner's rule is one read per gated post.
 *
 * THE COOKIE GOES OUT ONLY AS THIS REQUEST'S HEADER, to www.instagram.com, and is never returned. The
 * answer carries the redirect's PATH alone, not the whole Location: a challenge url carries a token of
 * its own and nothing downstream needs it. A throw (timeout, reset, a header Headers refused) is caught
 * and returns null without its message, because undici's TypeError quotes a header value it refuses.
 *
 * THE TIMEOUT IS THE CALLER'S, `timeoutMs`, taken from what is left of the whole response's budget
 * (igLoggedIn in worker.ts), because this runs at the end of the slowest Instagram path there is
 * (embed, GraphQL, full page, then on a reel the feed and oEmbed too). IG_LOGIN_MS is only its
 * ceiling. 2.5 s is not measured against this endpoint; the logged-out ruling call it resembles
 * answered in about 100 ms from production (2026-11-24).
 *
 * ONLY A CODE THAT IS ITS PK'S OWN SPELLING (readableByPk). A different spelling of the same pk would
 * spend a read on an answer v1Item then refuses, because the item's `code` is the canonical one.
 */
export const IG_LOGIN_MS = 2500
export type LoggedInAnswer = { status: number; redirect: string; body: string }

/**
 * IS THIS CODE THE ONE SPELLING OF ITS MEDIA PK? Pure. A shortcode is the pk in base64url digits
 * (shortcodeToPk), so a leading `A` (a zero digit) spells the same pk as the code without it, and
 * yt-dlp's `_id_to_pk` cuts the last 28 characters off a code longer than 28 (a private post's padded
 * share code). Either way the read would ask about a pk whose item carries a different `code`, which
 * the card refuses, so every such spelling would be a read spent on a guaranteed `login_miss`. A real
 * code never starts with `A`, because a pk has no leading zero digits.
 */
export function readableByPk(code: unknown): boolean {
  return typeof code === 'string' && /^[B-Za-z0-9_-][A-Za-z0-9_-]{0,27}$/.test(code)
}

export async function fetchInstagramLoggedIn(
  code: unknown, cookie: unknown, timeoutMs: number = IG_LOGIN_MS,
): Promise<LoggedInAnswer | null> {
  if (!readableByPk(code)) return null
  if (typeof cookie !== 'string' || !cookie) return null
  const pk = shortcodeToPk(code as string)
  if (!pk) return null
  const ms = Math.min(IG_LOGIN_MS, Math.max(1, Math.floor(Number.isFinite(timeoutMs) ? timeoutMs : IG_LOGIN_MS)))
  try {
    // NO-RETRY: deliberate. One read per gated post is the owner's rule, and a retry would spend the
    // throwaway account twice on the same post for an answer a flagged session will not change.
    const res = await fetch(`https://www.instagram.com/api/v1/media/${pk}/info/`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(ms),
      headers: {
        'x-ig-app-id': IG_WEB_APP_ID, 'x-asbd-id': '359341', 'x-ig-www-claim': '0',
        origin: 'https://www.instagram.com', accept: '*/*', 'user-agent': BROWSER_UA,
        'accept-language': 'en-US,en;q=0.9',
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
        cookie,
      },
    })
    let redirect = ''
    const location = res.headers.get('location')
    if (location) {
      try { redirect = new URL(location, 'https://www.instagram.com/').pathname } catch { redirect = '' }
    }
    return { status: res.status, redirect, body: await res.text() }
  } catch {
    return null
  }
}
