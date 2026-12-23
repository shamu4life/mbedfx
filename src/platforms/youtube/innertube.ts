/**
 * THE YOUTUBE CARD'S METADATA, FROM YOUTUBE'S OWN PLAYER API, IN ONE ~10KB POST.
 *
 * WHY THIS EXISTS, and it is a defect report rather than an optimisation. Every YouTube card this
 * service rendered between 2026-08-18 and today said **1 January 1970** with an empty body. The date,
 * the description and the counts all came from ONE place — a `yt-dlp -J` extract inside the media
 * container — and that extract never completed for a caller that was still listening. Measured
 * 2026-08-25: the R2 meta record exists under generations g8 and g10 and does NOT exist under g11 or
 * g12 for any id checked, so nothing had been written for over a week. `wrangler tail` showed every
 * request-scoped MediaResolver invocation ending `canceled` at 1.3-1.8s, which is the render's own
 * budget, not a platform fault. A card cannot wait seconds for a date: Discord caches the embed it
 * gets permanently (jhgg, discord-api-docs#1663), so the FIRST paste is the only paste.
 *
 * SO THE DATE STOPPED COMING FROM A SUBPROCESS AND STARTED COMING FROM A FETCH. `youtubei/v1/player`
 * is the endpoint youtube.com's own web player calls. Measured 2026-08-27, residential, cookie-free:
 *
 *   dQw4w9WgXcQ  200  14,248 B  0.233s  publishDate 2009-10-24T23:57:33-07:00  desc 2375ch  1920x1080
 *   yJl0XuDKSjc  200  10,508 B  0.314s  publishDate 2010-02-15T14:10:31-08:00  desc  367ch  1920x1080
 *   dEi_rHWFm5Q  200   9,278 B  0.199s  publishDate 2026-08-25T03:17:16-07:00  desc  131ch  1920x1080
 *   G0sORVBL4kM  200   9,685 B  0.179s  LOGIN_REQUIRED / "Sign in to confirm your age"
 *
 * `Date.parse('2009-10-24T23:57:33-07:00')/1000` is **1256453853**, which is byte-identical to the
 * `timestamp` in this bucket's own surviving g10 record for that id and to what `yt-dlp -J` returns.
 * The two sources agree exactly; this one costs 0.2s and no container slot instead of 15.9s and one.
 *
 * NO KEY, NO COOKIE, NO PO TOKEN, NO PLAYER JS, NO DENO. The `INNERTUBE_API_KEY` that older
 * write-ups attach to this endpoint has not been required for some time; the calls above send none.
 * That matters because every one of those things is a credential or a subprocess that fails closed
 * and invisibly, which is the failure class this project already has too much of.
 *
 * THE METADATA ARRIVES INSIDE A RESPONSE YOUTUBE CONSIDERS A FAILURE, and that is the one fragile
 * thing here, so it is stated rather than buried: `playabilityStatus` is `UNPLAYABLE / "Video
 * unavailable"` for an ordinary public video asked this way, and `videoDetails` + `microformat` are
 * fully populated anyway. We read the metadata and ignore the verdict. If Google ever empties
 * `videoDetails` on a non-OK status — a sibling client, ANDROID_VR, already behaves that way — this
 * silently returns null and the card is exactly as bad as it was before this file existed. That is
 * the whole reason every caller treats a null as "no change" rather than as an error.
 *
 * DELIBERATELY NOT THE TITLE. `videoDetails.title` is right there and is not used: oembed already
 * supplies the title and is the existing content assertion for "is this a real video". Two sources
 * for one field is two things that can disagree, and the disagreement would be invisible.
 */

import { ytDescriptionOf } from './description.ts'

/** The public web player's own client identity. No key, no auth — see the docstring. */
const INNERTUBE_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'

/**
 * TWO CLIENTS, TRIED IN ORDER, AND THE SECOND ONE IS NOT REDUNDANCY FOR ITS OWN SAKE.
 *
 * Measured against live production on 2026-08-27, on ten ids the service had never seen: WEB alone
 * answered 5 of 10. The other five did NOT time out — hits and misses both returned at ~1700ms
 * against a 2500ms budget — so latency is not what is failing. And they are not bad videos: every one
 * of those five answers WEB perfectly from a residential IP. What is failing is the EGRESS, on some
 * fraction of requests.
 *
 * YouTube gates its clients independently — that is the entire premise of the container's own
 * `player_client=web_embedded,tv_simply,mweb` list, which exists because the default client started
 * getting 403s that the others did not. So a refusal of WEB is not evidence that MWEB is refused.
 *
 * WEB FIRST BECAUSE THEY ARE OTHERWISE EQUIVALENT, verified rather than assumed: across 8 ids,
 * WEB and MWEB agreed on `publishDate` 8/8, and their latencies are indistinguishable (median 209ms
 * each, residential). So the order costs nothing and the fallback costs one ~200ms round trip on
 * exactly the requests that would otherwise render 1 January 1970.
 *
 * NOT A LOOP OVER EVERY CLIENT. TVHTML5 answers LOGIN_REQUIRED with no metadata at all and
 * WEB_EMBEDDED_PLAYER answers ERROR; ANDROID and IOS refuse the request outright without the extra
 * headers their apps send. Measured, all four, same day. Adding them would spend budget on clients
 * that are known not to carry the fields this file exists to read.
 */
const INNERTUBE_CLIENTS = [
  {
    client: { clientName: 'WEB', clientVersion: '2.20260101.00.00', hl: 'en', gl: 'US' },
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  {
    client: { clientName: 'MWEB', clientVersion: '2.20260101.00.00', hl: 'en', gl: 'US' },
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
  },
] as const

/**
 * A HARD ABORT, NOT A RACE, AND THIS NUMBER WAS MEASURED IN PRODUCTION RATHER THAN DERIVED FROM THE
 * RESIDENTIAL TIMINGS ABOVE — because deriving it from those was wrong the first time.
 *
 * It shipped at 1200ms: four times the slowest residential measurement (0.18-0.31s), chosen to leave
 * the render's remaining budget to `settleMux`. Measured against live production immediately after
 * that deploy, on nine ids the service had never seen:
 *
 *   innertube OK    n=3   min  281ms  median 1716ms  max 1723ms
 *   innertube MISS  n=5   min 1661ms  median 1754ms  max 1912ms
 *
 * ONLY ABOUT A THIRD OF CARDS GOT A DATE. The shape of the failures is what identifies the cause: not
 * one miss came back fast. A YouTube refusal from a datacenter IP is a prompt 403 and would have shown
 * up as a FAST miss; every one of these sat at or above 1661ms, i.e. the call was still running when
 * the 1200ms abort fired. Cloudflare's egress to YouTube was independently measured at ~3.2x slower
 * than residential on 2026-08-23, which puts the tail of a 0.18-0.31s call straight through a 1200ms
 * budget. The budget was the bug, not the endpoint.
 *
 * 2500ms, against a card that already takes ~1700ms end to end and an HTML_DEADLINE_MS of 5000. What
 * this spends on the HTML HEAD is `settleMux`'s share of the same budget, and there the trade is
 * still the right one: a cold YouTube mux almost never finishes inside a head render, so the seconds
 * settleMux would spend waiting buy little, while these buy the date, the description and the
 * duration on the only paste that counts.
 *
 * "CANNOT FINISH AT ANY BUDGET" IS WHAT THIS USED TO SAY, and the production counters retired it on
 * 2026-08-29: of 139 recorded yt muxes the fastest finished in 4200ms (p10 6922, p50 18219), so the
 * race is long, not unwinnable. Two things follow. The head keeps this trade because 4200ms does not
 * fit under HTML_DEADLINE_MS beside everything else it owes. The ACTIVITY document does not share a
 * budget with this call at all any more — see worker.ts's YT_META_BOT_MS (4000, sized around the
 * timeout here) and YT_MUX_BOT_MS (4000) — so on that seam neither arm is spending the other's time.
 *
 * `AbortSignal.timeout` rather than the `deadline()` helper used elsewhere in this repo: that one
 * deliberately leaves the loser running because the loser is doing work worth finishing. Here it is
 * not — a metadata answer that arrives after the card is rendered has nobody to give it to — so the
 * connection should be released rather than left to occupy the isolate.
 */
const INNERTUBE_TIMEOUT_MS = 2500

/**
 * The fields this endpoint can tell us that the card actually renders. Every one is OPTIONAL and
 * absent-on-doubt: this is untrusted JSON from a private API, so each read is guarded individually
 * and one malformed field never suppresses the others.
 */
export type InnertubeMeta = {
  /** ISO 8601 with offset, e.g. `2009-10-24T23:57:33-07:00`. `uploadDateFrom` already parses this. */
  uploadedAt?: string
  /** First paragraph, clamped — the same shape the container's record stored. */
  description?: string
  /** Seconds. Lets settleMux refuse an over-ceiling mux on the FIRST paste rather than never. */
  duration?: number
  /** 18 when YouTube says the video is age-walled; absent otherwise. Never 0 — see below. */
  ageLimit?: number
  /** Views only. Innertube's WEB player response carries no like or comment count. */
  views?: number
  /**
   * IS THERE NO FINISHED FILE YET — streaming now, or scheduled and not started. `false` is a real
   * answer (see liveVerdict); absent means the response carried nothing to read it from, which is
   * what lets a stale record's `true` be overridden only by an answer we actually got.
   */
  isLive?: boolean
}

const str = (v: unknown): string | undefined =>
  (typeof v === 'string' && v.length > 0 ? v : undefined)

/** YouTube sends counts as decimal STRINGS (`"1808522174"`), so parse rather than type-check. */
function count(v: unknown): number | undefined {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : ''
  if (!/^\d{1,15}$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined)

/**
 * THE AGE GATE, AND `isFamilySafe` IS NOT THE DISCRIMINATOR.
 *
 * Measured 2026-08-27: an age-walled video answers `playabilityStatus.status = 'LOGIN_REQUIRED'` with
 * `reason = "Sign in to confirm your age"`, which reproduces the container's `age_limit: 18` exactly.
 * `isFamilySafe` does not: an ordinary public video can report it false and a gated one true, so
 * keying on it would put the 🔞 note on cards that do not deserve one.
 *
 * BOTH HALVES ARE REQUIRED. `LOGIN_REQUIRED` alone also covers private videos and members-only
 * content, which are different failures with different cards — see the platform's own gate handling.
 * Returning undefined for those leaves the existing behaviour untouched, which is correct: this
 * function's job is to report an age wall it is sure about, not to guess at every gate.
 */
function ageLimitFrom(playability: Record<string, unknown> | undefined): number | undefined {
  if (!playability) return undefined
  if (str(playability.status) !== 'LOGIN_REQUIRED') return undefined
  return /confirm your age/i.test(str(playability.reason) ?? '') ? 18 : undefined
}

/**
 * IS THERE ANY FINISHED FILE TO MUX — and `isLiveContent` IS NOT THE DISCRIMINATOR, which is the
 * whole reason this is a function rather than one field read.
 *
 * Measured 2026-08-29, cookie-free, four ids, one per state:
 *
 *   xDWQ3LkccY8  Sky News, streaming    isLive true   isLiveContent true   len '0'
 *                liveBroadcastDetails {isLiveNow: true, startTimestamp: '2026-08-27T05:26:32+00:00'}
 *   wEpMzbXi1CM  Sky News, scheduled    isLive ABSENT isLiveContent true   len '0'
 *                liveBroadcastDetails {isLiveNow: false, startTimestamp: '2026-08-30T05:00:00+00:00'}
 *   0cVnt1bUzLI  NASA, stream ENDED     isLive ABSENT isLiveContent true   len '3764'
 *                liveBroadcastDetails {isLiveNow: false, start …, endTimestamp: '2026-08-29T14:02:12+00:00'}
 *   dQw4w9WgXcQ  never a broadcast      isLive ABSENT isLiveContent false  len '213'   no details block
 *
 * So `isLiveContent` is true on all three broadcasts INCLUDING the finished one, and keying on it
 * would refuse a mux for every past stream a channel has ever published, forever. An ended stream is
 * an ordinary VOD and muxes like one — that is the case this predicate exists to keep answering false.
 *
 * A SCHEDULED STREAM IS TREATED AS LIVE, deliberately, because it fails the same way: there is no
 * file, the container downloads nothing, and the card would spin on a doomed mux until the broadcast
 * starts. It reports neither `isLive` nor `isLiveNow`, so the third arm is what catches it — a
 * broadcast with no `endTimestamp` and no positive `lengthSeconds`.
 *
 * THE LENGTH CONJUNCT IS THE SAFETY PROPERTY, not a shortcut: this can never fire on a video that
 * declares a real duration. If YouTube ever drops `endTimestamp` from a finished broadcast, that
 * video still has a length, so it still muxes; the worst this predicate can do to a playable video
 * is nothing. (A 24/7 stream that ended is the one to test that against: jfKfPfyJRdk reports
 * `lengthSeconds '121601512'` — 3.85 years of DVR window — and is refused by the OVER-CEILING arm on
 * its length, which is the right reason.)
 *
 * `undefined` WHEN THERE WAS NOTHING TO READ. A response that carried no verdict is not "not live",
 * it is "no answer", and the two must stay distinguishable: a stored `isLive: true` is only
 * overridden by a fresh negative, never by silence. See worker.ts's yt arm.
 *
 * THE NEGATIVE COMES OUT OF THE MICROFORMAT, corrected in review 2026-08-29. This used to answer a
 * confident `false` for any body with a `videoDetails` block, so the three-valued design collapsed to
 * two on every partial response — `{videoDetails: {shortDescription: 'x'}}` read as "not live". Every
 * negative in the table above is a microformat that HAS been read and carries no live broadcast
 * (dQw4w9WgXcQ) or a finished one (0cVnt1bUzLI); no measured shape answers false from `videoDetails`
 * alone. So a body with no microformat now abstains, and the one value allowed to clear a stored
 * `true` is one that actually looked. The clients are asked in turn (INNERTUBE_CLIENTS) and MWEB's
 * shape has not been measured against these four states, which is exactly the case this protects.
 */
function liveVerdict(
  details: Record<string, unknown> | undefined,
  micro: Record<string, unknown> | undefined,
): boolean | undefined {
  if (details?.isLive === true) return true
  if (!micro) return undefined
  const b = obj(micro.liveBroadcastDetails)
  if (!b) return false
  if (b.isLiveNow === true) return true
  return !str(b.endTimestamp) && !count(details?.lengthSeconds)
}

/**
 * Parse a `youtubei/v1/player` body into the fields the card needs. Exported and PURE so the parsing
 * is testable against captured fixtures with no network — the network half below is four lines and
 * has nothing to get wrong that a fixture would catch.
 */
export function parseInnertube(body: unknown): InnertubeMeta | null {
  const d = obj(body)
  if (!d) return null
  const details = obj(d.videoDetails)
  const micro = obj(obj(d.microformat)?.playerMicroformatRenderer)
  const out: InnertubeMeta = {}

  // publishDate carries the offset; uploadDate is the same instant on every id measured. Prefer
  // publishDate and fall back, rather than reading only one and returning nothing when it moves.
  const when = str(micro?.publishDate) ?? str(micro?.uploadDate)
  if (when) out.uploadedAt = when

  const desc = ytDescriptionOf(details?.shortDescription)
  if (desc) out.description = desc

  const secs = count(details?.lengthSeconds)
  // 0 is what a livestream reports (verified again 2026-08-29 on the two unfinished broadcasts in
  // liveVerdict's table), and a zero duration is not a short video — it is "unknown", which must stay
  // absent so settleMux's over-ceiling arm does not read it as "safely under the ceiling". Absent is
  // also why the over-ceiling arm alone never refused a live stream: see the live arm beside it.
  if (secs) out.duration = secs

  const age = ageLimitFrom(obj(d.playabilityStatus))
  if (age !== undefined) out.ageLimit = age

  const views = count(details?.viewCount)
  if (views !== undefined) out.views = views

  // ALL-ABSENT IS A MISS, NOT AN EMPTY ANSWER. An empty object overlaid onto the post would look
  // exactly like a successful call that found nothing, and the caller could not tell it from the
  // shape change this file's docstring warns about. Null is the signal that nothing was learned.
  //
  // COUNTED BEFORE `isLive` IS ADDED, and that ordering is load-bearing. A `false` verdict is a real
  // answer about the video but it is NOT evidence that this call worked — `videoDetails: {}` reads as
  // not-live. Counting it would make every empty body a non-null result, which fetchInnertube's
  // `if (got) return got` would accept, retiring the MWEB fallback that exists for exactly those
  // responses (WEB answered 5 of 10 ids; see INNERTUBE_CLIENTS).
  const learned = Object.keys(out).length
  const live = liveVerdict(details, micro)
  if (live !== undefined) out.isLive = live
  return learned ? out : null
}

/**
 * DOES THIS ANSWER SAY WHETHER THE VIDEO IS THERE? true, false, or undefined for an answer about something
 * else. It exists for one reader, fetchYouTube, deciding how far to believe an oEmbed "Not Found".
 *
 * `ERROR` WITH NOTHING BESIDE IT IS THE ONLY NO. Measured 2026-12-23 from a residential address on 50 ids
 * oEmbed denied and by review on 10 more: every one was `ERROR` with no `videoDetails` and no microformat.
 * Production is INFERRED to get that answer, from sizes, since the analytics carry no body: /_stock asked
 * about three of the scanner words four times that day, and the two clients' answers averaged 1834 to 1835
 * bytes each time, as the residential pair (2361 and 1308) does. A fourth word did not match (vault-token,
 * 2083 against 1586). Nothing rests on it: without an ERROR a denied id is still refused, only not remembered.
 * The bot wall this egress meets on an ordinary video is `LOGIN_REQUIRED`, also with neither, and that is
 * the difference parseInnertube's null throws away. `ERROR` is not a no on its own: a video removed for
 * breaking YouTube's terms answers it as well (and oEmbed 403 rather than 404).
 *
 * ANY SIGN OF THE VIDEO IS A YES, a bare `isLive` included. parseInnertube calls that a miss on purpose, so
 * that the second client is still asked, but a broadcast YouTube describes as live is certainly there.
 */
export function innertubeKnows(body: unknown): boolean | undefined {
  const d = obj(body)
  const details = obj(d?.videoDetails)
  if (str(details?.videoId) || details?.isLive === true || obj(obj(d?.microformat)?.playerMicroformatRenderer)) return true
  return str(obj(d?.playabilityStatus)?.status) === 'ERROR' ? false : undefined
}

/** The card's fields alone, for the callers that have no question about existence. */
export async function fetchInnertube(id: string, fetchImpl: typeof fetch = fetch): Promise<InnertubeMeta | null> {
  return (await askInnertube(id, fetchImpl)).meta
}

/**
 * Ask YouTube's player API about one video id. `meta` is null on ANY failure — a throw, a timeout, a
 * non-2xx, a body that does not parse, or a body carrying nothing we can use. `exists` is innertubeKnows
 * over both clients: a yes from either wins, and one client's no outlives the other's wall.
 *
 * TOTAL BY CONSTRUCTION, because the caller is on the render path and a YouTube link must always
 * produce a card. Every failure here degrades to exactly the behaviour that shipped before this file
 * existed; none of them can fail the fetch that owns the title.
 */
export async function askInnertube(
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ meta: InnertubeMeta | null; exists: boolean | undefined }> {
  let exists: boolean | undefined
  // SEQUENTIAL, NOT PARALLEL. The second client is only worth a round trip when the first produced
  // nothing, and firing both every time would double this endpoint's traffic to buy nothing on the
  // ~half of requests that already succeed. The shared deadline below is what bounds the pair.
  const deadline = Date.now() + INNERTUBE_TIMEOUT_MS
  for (const { client, ua } of INNERTUBE_CLIENTS) {
    const left = deadline - Date.now()
    // Below ~250ms there is not enough left for a round trip that measured 155-285ms residentially,
    // and starting one anyway would only delay the card to reach the same null.
    if (left < 250) break
    try {
      // NO-RETRY: deliberate, and about the POLICY rather than a budget. A refusal here is a prompt
      // 403 (see INNERTUBE_TIMEOUT_MS above), and worthAskingAgain reads 403 as an answer about the
      // video rather than about the request, so askTwice would not fire on the failure that actually
      // happens. Asking again was measured anyway: 09c7f01, n=22 production ids, a second client
      // moved the ~40-50% rate not at all. Persisting for 30 days fixed it. See src/fetchretry.ts.
      const res = await fetchImpl(INNERTUBE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': ua, accept: 'application/json' },
        body: JSON.stringify({
          context: { client },
          videoId: id,
          // Both flags say "I have already confirmed this is fine to play". They do not defeat the
          // age wall — G0sORVBL4kM still answers LOGIN_REQUIRED with them set — but they stop an
          // ordinary sensitive-content interstitial from replacing the metadata we came for.
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: AbortSignal.timeout(left),
      })
      if (!res.ok) continue
      const body = await res.json()
      const got = parseInnertube(body)
      if (got) return { meta: got, exists: true }
      const knows = innertubeKnows(body)
      if (knows !== undefined) exists = exists || knows
    } catch {
      // A throw on one client says nothing about the next: the whole reason there IS a next is that
      // they are refused independently. Fall through rather than giving up here.
      continue
    }
  }
  return { meta: null, exists }
}
