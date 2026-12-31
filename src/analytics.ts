import type { ClientClass, MuxJob, Platform } from './types.ts'
import type { HostResolver } from './netguard.ts'
import type { SmokeResult } from './smoke.ts'
import type { PoolResult, ProbeMark } from './poolprobe.ts'
import type { MuxStanding, MuxTurn, YtMuxWhy } from './muxpolicy.ts'

/**
 * `api_hit`/`api_miss` are the Mastodon-spoof routes and are deliberately NOT folded into
 * media_hit/media_miss: the spec's fetch-amplification alert watches that ratio, and a second
 * traffic class sharing the counters would blind it. Nor into `ok`, which counts post-HTML
 * renders — the spoof routes are a different consumer of the same cache entry, and telling
 * them apart is the only way to see one working while the other is not.
 *
 * `api_bad_id` is a spoof callback whose {id} did not decode, and it is deliberately NOT
 * `notfound`: domain-wide 404s are background noise, while this one says Discord's callbacks
 * are arriving mangled — the C2 hazard statusid.ts's SENTINEL exists to defend against.
 * Folded into `notfound` it is indistinguishable from that noise, which is how it went
 * unnoticed that these requests were being answered with an HTML page.
 */
/**
 * `age_restricted` and `private` are the TWO GATE counters — a post that EXISTS but is walled behind
 * an age gate (🔞) or a private/login requirement (🔒), a known limit rather than a fetch error. They
 * are deliberately distinct from `fetch_fail` (a deleted/errored post) and from each other, so the
 * three cases stay separable in analytics; each is counted by the fetcher (the worker cannot see WHY a
 * null came back) and STACKS on top of the worker's own `fetch_fail`, no double-count.
 */
/**
 * `copyright_recovered` is the MIDDLE of three repair counters, not the only one — see the Outcome2
 * comment below for the trio. It reports a repair rather than an outcome:
 * an Instagram post whose embed came back rights-struck (no video_url) and whose video we then got
 * back off the v1 user feed. It is worth its own name because the mechanism is UNCONFIRMED FROM
 * CLOUDFLARE EGRESS — every measurement behind it is residential — and the recovery is written to
 * fail silently into today's cover-still. So this counter going to ZERO is the only way anyone learns
 * that Instagram closed the surface or that our datacenter IPs never had it: the cards keep rendering
 * either way, which is exactly what makes the failure invisible without a counter.
 *
 * Read it against `ig`/`ok`, not on its own — it is a fraction of blocked posts, and blocked posts are
 * a small fraction of traffic (the gate is the audio rightsholder; see instagramCopyrightBlocked).
 *
 * `fullpage_recovered` is its sibling and carries the same warning for a different surface: an
 * Instagram post whose EMBED failed from our egress but whose full /p/{code}/ page still carried the
 * whole post in its og: set. It replaced a case that used to render a FALSE 🔒 "private" — so every
 * count here is a post that would previously have been mislabelled as a wall, and this counter and
 * `private` should move in OPPOSITE directions. A `private` count that stays high while this stays at
 * zero means the full-page read is failing from egress and the old false-positive is back.
 */
/**
 * `translated` and `translate_fallback` are a PAIR, and only the ratio means anything. Translation is
 * served by Google's endpoint first and by Workers AI (gemma-4-26b-a4b-it) when that fails, and the failure this
 * exists to expose is a datacenter-wide block: every measurement behind the Google path was taken
 * from a residential IP, and this project has twice found an upstream that answers a laptop and
 * refuses Cloudflare's egress (Facebook's share 302, Reddit's anonymous reads).
 *
 * If `translated` sits at zero while `translate_fallback` climbs, Google is refusing us and the
 * weaker model is quietly carrying the feature — cards keep rendering either way, which is exactly
 * what makes that failure invisible without a counter.
 *
 * Both count ENGINE ANSWERS, not cards and not posts: one paste whose head and document each asked the
 * model writes two. `blob4` says which render asked (TranslateSeam), and docs/METRICS.md ("Reading
 * `translate_pending`") turns the group into the share of first pastes that went out untranslated.
 */
export type Outcome2 =
  | 'ok' | 'media_hit' | 'media_miss' | 'api_hit' | 'api_miss' | 'api_bad_id' | 'assert_fail'
  | 'fetch_fail' | 'age_restricted' | 'private' | 'ambiguous' | 'notfound'
  // A credential pool IS SET and the gate was hit anyway. On every platform it is a REAL SIGNAL now:
  // each one spends its pool, so a rising count means the accounts are logged out, rate-limited, or
  // shadow-flagged, and the jar needs rotating. Until 2026-11-29 `x` was the exception, counting the
  // staging gap while the call that would spend X_ACCOUNTS was not built.
  //
  // On `ig` since 2026-11-29 it is the 🔞 card served while IG_ACCOUNTS holds an account, on both age
  // walls (`age_restricted` and `reel_age_gated`), and a gated post the logged-in read turned into a
  // card does NOT count, so it falls as the pool works. The `login_*` outcomes below say why it did not.
  //
  // On `x` since the same day it is the 🔞 card served after X's own age verdict while X_ACCOUNTS holds
  // an entry with both auth_token and ct0. Not a 🔒 card and not the age DEFAULT a bare tombstone gets,
  // because the pool is never spent on those, so `age_restricted - pool_unused` on `x` is the 🔞 cards
  // no account could have helped.
  //
  // It exists because the predicate it replaces (`credentialSeamArmed`) was written for exactly this
  // purpose and then never called from anywhere, so it made nothing visible at all. A counter in the
  // arm that would have used the credential is the version that cannot rot the same way.
  | 'pool_unused'
  // INSTAGRAM'S LOGGED-IN READ (igLoggedIn in worker.ts, since 2026-11-29). It is due only on a post the
  // cookie-free reads already found age-gated, with an account in IG_ACCOUNTS, and at most once per post
  // per isolate per POST_TTL (once per colo too where the Cache API works). One point per read made:
  //   login_recovered  the read drew the post as an ordinary card. No gate counter, and no pool_unused.
  //   login_dead       Instagram named the session as gone: a redirect to the login page, a checkpoint
  //                    or a suspension, `login_required`, `challenge_required`, or `require_login`
  //                    without a rate-limit message (instagramSessionDead). The account needs replacing.
  //   login_miss       no card for any other reason: a timeout, a rate limit, an HTML page, a refusal
  //                    naming no session sign, an answer about a different post, or a video item with
  //                    no video in it (an account too young for the wall, most likely). Nothing here
  //                    blames the account, so it is not benched.
  // And one point when a read was due and NOT made, so the account was not spent:
  //   login_capped     the isolate's ceiling (3 reads a minute, 20 an hour, across posts) was reached.
  //                    Abuse through the public /_card and /_api/v1, or a viral wave.
  //   login_late       less than IG_LOGIN_MIN_MS of the caller's budget was left at the gate.
  //   login_nojar      no account in the pool has an Instagram `sessionid` in its jar. Fix the secret;
  //                    a separate name so a broken jar is not mistaken for accounts Instagram locked.
  // Every one but login_recovered leaves today's 🔞 card and its counters (`age_restricted` or
  // `reel_age_gated`, and `pool_unused`), so these are read beside those, never instead of them.
  //
  // X'S LOGGED-IN READ (xLoggedIn in worker.ts, since 2026-11-29) writes the same six names on `x`, with
  // the same bounds. It is due only on a tweet X itself called age-restricted (xAgeVerdict: its "Age-
  // restricted adult content" tombstone, or NsfwLoggedOut), with an X_ACCOUNTS entry holding both
  // auth_token and ct0. On `x`:
  //   login_recovered  the tweet was drawn as an ordinary card, with or without media of its own.
  //   login_dead       X said the session is gone: error code 32 ("Could not authenticate you"), 64
  //                    (suspended), 326 (locked), or a redirect to its login page (twitterSessionDead).
  //   login_miss       a timeout, a 429, an HTML page, a 404, an answer about another tweet, junk, and
  //                    what belongs to the tweet: a video with no mp4, any tombstone but the age one.
  //   login_nojar      no X_ACCOUNTS entry holds both auth_token and ct0 in a header-safe form.
  // and two names only `x` writes, because only X was found to have these answers:
  //   login_withheld   X answered the account with its age gate again: a TweetUnavailable `Nsfw…`
  //                    reason (yt-dlp names NsfwViewerHasNoStatedAge) or the age tombstone. The account
  //                    works; its age or sensitive-media setting (or its country) does not. Fix the
  //                    account, not the secret. It is benched in the isolate like a dead one, so the
  //                    rest of the pool takes the next tweet.
  //   login_benched    a read was due and every account was benched (dead or withheld) or resting after
  //                    a rate limit, in this isolate, so none was made. Without it `pool_unused` would
  //                    rise with nothing beside it to say why.
  | 'login_recovered' | 'login_dead' | 'login_miss' | 'login_capped' | 'login_late' | 'login_nojar'
  | 'login_withheld' | 'login_benched'
  // HOW MANY REDIRECTS TIKTOK PUTS BETWEEN DISCORD AND THE BYTES, counted because the answer went
  // wrong silently and stayed wrong for three weeks.
  //
  // resolveAwemeUrl exists to turn TWO hops into one: the normalizer picks the cookie-free
  // `/aweme/v1/play/` url, which is ITSELF a 302, and worker.ts's tt arm records the 2026-07-19
  // measurement that two hops make Discord draw the OpenGraph card instead of the Mastodon activity
  // card. On 2026-08-30 it was returning null for EVERY TikTok — 3 of 3 sampled live, including the
  // one src/smoke.ts pins and reports `ok` — because that endpoint answers our egress with a 404 HTML
  // page and the resolver degrades to its input on any no-answer.
  //
  // NOTHING COUNTED THAT DEGRADE, which is the whole reason it survived: the fallback is silent by
  // design (it is the shipped behaviour, not an error), `/_smoke` only asserts a card came back, and
  // no card ever says which url it names. `tt_twohop` climbing while `tt_onehop` sits at zero is the
  // one signal that would have said so on day one.
  | 'tt_onehop' | 'tt_twohop'
  // A request whose container went away under it and that worked when it was asked again (src/container.ts). Platform
  // and client are `none`: the container's object knows neither.
  | 'container_again'
  // WHICH PATH DISCORD FETCHES A STATUS FROM, counted from the /_wait experiment documents only
  // (platform `none`). The activity link advertises `/users/{handle}/statuses/{id}`; this codebase
  // has asserted since Phase 1 that Discord ignores it and calls `/api/v1/statuses/{id}`, and
  // 2026-09-01 showed that Discord refuses a status served from any OTHER path — without ever
  // showing which of the two it uses. Workers Logs is off here on purpose (the docstring on
  // count()), so a counter is the only instrument. Two rows per paste is the expected shape
  // if Discord tries both; one row says which.
  | 'wait_users' | 'wait_api' | 'wait_media'
  // The three copyright recoveries, in the order they are tried. copyright_gql = the shortcode
  // GraphQL query answered (cheapest, and the only one with no window). copyright_recovered = it did
  // not, but the account feed had the post, so it was recent. copyright_remux = neither, and the page
  // went to the yt-dlp container.
  //
  // Counted separately because the RATIO is the operational signal, and each ratio names a different
  // failure. copyright_gql collapsing to zero is how a rotated doc_id announces itself. Everything
  // landing on copyright_remux means both private endpoints are refusing our egress. All three at
  // zero while ig/ok keeps climbing means Instagram closed the recovery entirely and every blocked
  // reel is quietly a photo again — which no card will ever tell anyone, since they all still render.
  | 'copyright_gql' | 'copyright_recovered' | 'copyright_remux' | 'fullpage_recovered'
  // `graphql_recovered` is an Instagram post whose embed failed, drawn whole from the shortcode
  // GraphQL query before the full page was asked for (since 2026-10-14, instagramGraphQLCard). Read it
  // against `fullpage_recovered`, which now counts only the posts the query could not answer, and
  // against ig `fetch_fail`. It going to ZERO while those climb is the query being refused, or its
  // doc_id rotating; it was added precisely because nothing measured whether the query is refused in
  // the same windows as the page.
  | 'graphql_recovered'
  // `gql_loggedout` says WHICH of the two shortcode GraphQL queries gave the answer a card was drawn
  // from (since 2026-11-24 the old PolarisPostRootQuery is asked first and the logged-out query second;
  // fetchInstagramGraphQLMedia). Counted ON TOP OF the counter that used the answer, never instead of
  // it: beside `graphql_recovered` and beside both `copyright_gql` sites, so those two keep counting
  // every card the GraphQL stage drew whichever query answered, and their series reads the same on
  // both sides of this split. The old query's count is `graphql_recovered + copyright_gql - gql_loggedout`.
  //
  // Added 2026-11-26 because the stage had become one query without the counters saying so. /_igprobe,
  // run from production on 2026-11-26, found the old query still answering "Rate limit exceeded" and
  // the logged-out query answering with the post. Without this split, the logged-out query being
  // refused next would look exactly like the 11-19 outage, and the old one coming back would not show
  // at all.
  | 'gql_loggedout'
  // `embed_ok` is an Instagram post read whole from the /embed/captioned/ page, the PRIMARY stage, once
  // per post-cache miss. It is the denominator the ig arm never had: every other ig counter is a
  // failure or a recovery, so the share of posts the embed carries could only be inferred, and on
  // 2026-11-26 it had to be inferred from `copyright_gql + copyright_remux`, which fire only after an
  // embed read. `embed_ok / (embed_ok + assert_fail)` on ig is that share now. `copyright_recovered`
  // and `copyright_remux` are subsets of it, and so is `copyright_gql` except the one counted on the
  // full-page path, which runs after the embed failed. Read it against ig `assert_fail`, never against
  // `ok`: `ok` is per request, this per post-cache miss (METRICS.md, "Stacked counters").
  //
  // THE SMOKE CHECK NEVER WRITES IT. src/smoke.ts's ig post renders as EmbedBrokenMedia from every
  // vantage measured, so each tick adds an `assert_fail` and a GraphQL row and no `embed_ok`; over the
  // 45 days to 2026-11-26 rows at the smoke minutes were 2320 of 3735 ig `assert_fail`. That fixed
  // weight pulls the share down whenever real traffic is light, so a low share is not by itself an
  // embed outage; a STEP in it is.
  | 'embed_ok'
  // `reel_age_gated` is an Instagram reel drawn as its cover with the 🔞 note, because every recovery
  // missed its video and Instagram's own oEmbed gate answer called it age-restricted (since 2026-10-30,
  // instagramAudienceGate). NOT `age_restricted`: that one is a gate counter and stacks on `fetch_fail`,
  // and this card renders, so counting it there would break the subtraction METRICS.md teaches. Read it
  // against `fullpage_recovered`, which every one of these also counted.
  | 'reel_age_gated'
  // `plugin_recovered` is a Facebook post read off Meta's EMBED-PLUGIN fragment because every
  // ordinary post surface answered our egress with a login wall (measured 2026-08-08 from
  // Cloudflare; see facebookPluginCard). Read it against `fb`/`ok`: while the wall stands this
  // carries most Facebook posts, so it going to ZERO is not good news — it means Meta closed the
  // plugin too and every Facebook link is a failure card again.
  | 'plugin_recovered'
  // `caption_recovered` is the THIRD Facebook post surface and the narrowest: a page whose og: set
  // carries a byline and a caption but NO og:image, which both of the other two refuse — the picture
  // requirement rejects it here and Meta's plugin answers "no longer available" for it.
  //
  // EXPECT IT ON 1 OF 35, not 2. Measured 2026-08-12 from Cloudflare egress, the caption read ANSWERS
  // two of the 35 sampled post urls, but it only RUNS on one of them: the plugin answers
  // /NASA/posts/10150113094966772 first, so that url returns at `plugin_recovered` and never reaches
  // here. The two numbers are different questions and only the second one is what this counter
  // measures. It should stay SMALL either way. If it
  // ever overtakes `plugin_recovered`, Meta has narrowed the plugin and most Facebook cards have
  // quietly become captions with no picture — which no card will announce, since they all render.
  | 'caption_recovered'
  // `page_video` is a Facebook VIDEO drawn from its page because yt-dlp gave no details (since 2026-12-31,
  // facebookVideoCard). double2 says why: 0, it was still working when our budget ran out, or 1, it refused. Until
  // then both were counted as `fullpage_recovered` or `plugin_recovered` and drawn as a photo with no video coming.
  | 'page_video'
  /**
   * WHERE A REDDIT POST'S BODY CAME FROM when its embed page carried none (src/platforms/reddit/caption.ts),
   * one count per post-cache miss on `rd`. Added 2026-10-11 with the lookup itself, because every one of
   * these outcomes renders a card and none of them says which source it used.
   *
   *   body_feed     Reddit's Atom feed answered: the whole, current body.
   *   body_crawler  Reddit's crawler page held the whole body (a short one, not cut).
   *   body_archive  Reddit cut it, the feed did not answer, and the Arctic Shift archive agreed with
   *                 Reddit's cut text and completed it. The ONE outcome that sent a post id to a third party.
   *   body_cut      Reddit cut it and nothing completed it: the card carries Reddit's text ending in `…`.
   *   body_none     Reddit says the post has no body. The common case for picture posts in big subreddits.
   *   body_unknown  No Reddit source answered usably: the card carries no body whether or not one exists.
   *
   * READ body_unknown AGAINST THE REST. A rise means Reddit started refusing Worker egress on its crawler
   * page, which is the way the whole lookup goes dark while every card still renders. body_archive rising
   * while body_feed falls is the feed's one-request-per-minute ration being spent by other tenants.
   */
  | 'body_feed' | 'body_crawler' | 'body_archive' | 'body_cut' | 'body_none' | 'body_unknown'
  /**
   * EMBED.REDDIT.COM REFUSED THE REQUEST (a block page, or a 403/429/5xx with no post in it), counted on `rd`
   * once per post-cache miss, and the card went to the archive path (src/platforms/reddit/normalize.ts).
   * Added 2026-10-25, three days into a block that began on 2026-10-22 and that only the scheduled check
   * noticed. Falling to zero means Reddit lifted the block and the full render is back by itself. The
   * `assert_fail` on `rd` counted beside it (the same miss) is a refusal the archive could not carry either.
   */
  | 'embed_refused'
  /**
   * A REDDIT REQUEST THROUGH THE OWNER'S RELAY (src/platforms/reddit/relay.ts), one count per request, on `rd`.
   * Added 2026-10-26 with the relay. `relay_ok` is an answer the relay marked as the upstream's; `relay_fallback`
   * is one it could not give (a wrong key, the relay down or slow, Cloud Run's own error page), after which the
   * request went direct. A relay that fails falls back silently by design, so this pair is the only thing that
   * tells a working relay from a dead one: every fallback card is back on the rate-limited archive path.
   */
  | 'relay_ok' | 'relay_fallback'
  /**
   * A REDDIT LINK POST'S LINKED POST, per render (worker.ts linkedFor), counted on `rd`. Added 2026-10-11
   * with the composition itself.
   *
   *   link_ok       the linked post loaded and its media went on the Reddit card.
   *   link_fail     it did not load (deleted, private, the platform refused us): the card has no media.
   *   link_pending  it did not load inside the render's budget: the card goes out without media and is
   *                 not response-cached, and the fetch finishes in the background for the next render.
   *
   * Only link posts whose url names a supported platform reach these; an article link counts nothing.
   * link_pending against link_ok is the share of first pastes that lose the video to the extra serial fetch.
   */
  | 'link_ok' | 'link_fail' | 'link_pending'
  | 'translated' | 'translate_fallback'
  /**
   * `translate_pending` is the THIRD member of that pair, and it exists because the state it names
   * was invisible. A translation that loses its deadline race returns `pending`, which deliberately
   * suppresses the response cache so the untranslated card is not pinned for RESP_TTL — so every
   * unfurl of that post re-runs the whole render until the R2 entry lands. `translated` and
   * `translate_fallback` are counted only when a translation ARRIVES, so the losing case left no
   * trace at all: nothing in the counters, and nothing in the logs, which are off for privacy.
   *
   * ADDED AFTER A REPORT NOBODY COULD DIAGNOSE, 2026-08-08. A TikTok post rendered no Discord card at
   * all; by the time it was looked at, the translation had landed and every url worked. The only
   * measurable difference between the failing and working posts was this state, and there was no way
   * to tell whether it had been rare or constant. That is the whole reason this counter exists —
   * not to prove that theory, but so the next report has something to read.
   *
   * IT COUNTS RENDERS, NOT POSTS AND NOT READERS, and this comment used to say to read it as a ratio
   * against `translated` + `translate_fallback`, where a few percent is the design working. Read that way
   * it said "about half" for months and meant several things at once (worked out 2026-12-23): one paste
   * writes it from the head AND from the document; an English post Google would not classify writes it
   * with nothing to translate; and a paste no engine answered writes it without ever writing the other
   * two. So since that day `blob4` names the render (TranslateSeam), and the two rows below
   * count the other two cases. The document (`activity`) is what Discord draws a post with media from.
   *
   * Since the same day it also counts a render whose engines gave NOTHING inside the budget (an error, an
   * empty reply, a refusal with no model behind it): that card goes out untranslated and uncached too.
   */
  | 'translate_pending'
  /**
   * `translate_pending_en`: a `translate_pending` that turned out to have nothing to translate, because the
   * post was English or the model gave the author's own words back. Its card was missing nothing, so take
   * it out of `translate_pending` on the same `blob4` before reading that as a loss.
   *
   * `translate_none`: an ENGINE CALL that came back with nothing: the model errored, replied with no text or
   * in a shape we do not read, or Google refused and there is no model. Nothing is stored and the card is not
   * cached, so the next paste asks again. Google was always tried first, unless it is switched off. It says
   * nothing about the card: the document can write it and still be translated, from the head's answer.
   */
  | 'translate_pending_en' | 'translate_none'
  /**
   * `meta_timeout` — THE CONTAINER METADATA CALL RAN OUT OF **OUR** BUDGET, and it is `assert_fail`'s
   * counterpart in the same way `translate_pending` is `translated`'s: the state was real, common and
   * completely untraceable.
   *
   * IT WAS COUNTED AS assert_fail, WHICH SAYS THE OPPOSITE OF THE TRUTH. This file defines assert_fail
   * as "upstream changed shape, blocked mbedfx, or served a decoy" and docs/METRICS.md tells the
   * operator that a moving assert_fail/ok ratio means that platform's upstream changed shape. A lost
   * meta deadline is none of those: the container is still extracting, it lands in R2 under waitUntil a
   * moment later, and the very next unfurl of the same post is a warm hit. Filing it under assert_fail
   * pointed the one available signal at the wrong system.
   *
   * ADDED AFTER AN AUDIT FOUND WHAT NO COUNTER COULD, 2026-08-12. Dailymotion and Streamable each
   * answered a Discord crawler with the bare failure card on a cold first request and healed on a
   * retry, and the only reason anyone knew was that all seventeen platforms happened to be rendered by
   * hand that day. Both upstreams were independently healthy at that moment. See META_TIMEOUT_API_MS in
   * worker.ts for the measurement.
   *
   * WHERE IT FIRES: the yt-dlp tier (dm/st/im) only — the platforms where the container IS the card, so
   * a lost deadline is immediately the generic "couldn't load". Facebook takes the same budget but
   * falls through to three more surfaces on a miss, so its null is not this event and is left alone.
   *
   * READ IT AGAINST assert_fail ON THE SAME PLATFORM. It REPLACES assert_fail rather than stacking on
   * it (the precedent is `notfound` on ms/mk/pt, counted separately so a deleted post does not inflate
   * assert_fail); the route-level `fetch_fail` still fires either way, so only the attribution moves.
   * A rise here is OURS to fix — a slower upstream extract, a cold container, or a budget that no
   * longer covers a healthy call. A rise in assert_fail beside a flat one here is still theirs.
   */
  | 'meta_timeout'
  /**
   * `smoke_ok` / `smoke_fail` are the OUTAGE DETECTOR, and they are a pair like the translate ones:
   * a raw count means nothing, a RATIO per platform means everything.
   *
   * ADDED AFTER AN OUTAGE NOBODY NOTICED. Facebook embeds were broken for up to a week — Meta walled
   * the post surfaces from datacenter egress between 2026-08-01 and 2026-08-08 — and the way it was
   * discovered was the owner pasting a link. The service had no opinion about its own health.
   *
   * A scheduled check now renders known posts through this worker's own handler and asks whether a
   * real card came back, asserting on CONTENT because every interesting failure here answers HTTP
   * 200. See src/smoke.ts.
   *
   * READ IT PER PLATFORM. One platform failing while the others pass is either that platform's
   * upstream or a rotted check url, and both want a human. All of them failing at once is this
   * service. `smoke_fail` sitting at zero forever is also a signal: it means the checks are not
   * running, which is indistinguishable from health if nobody asks.
   *
   * ONE PAIR IS NOT ONE CHECK, since 2026-08-12. `bs` carries TWO rows — the profile route and a post
   * — and this blob is the PLATFORM, so they sum here: a Bluesky pair reading 1 and 1 means one of
   * the two broke, and nothing in the dataset says which. That is a deliberate trade against widening
   * blob1 beyond the platform enum; `/_smoke` and the cron's log line carry the check's name for the
   * reader who needs it. Two platforms (`dm`, `st`) emit neither counter on purpose — see
   * SMOKE_UNCHECKED — so their silence here is not an outage.
   */
  | 'smoke_ok' | 'smoke_fail'
  /**
   * THE MUX OUTCOMES — added 2026-08-23, and the reason is that the video half of this service had NO
   * telemetry at all. Every failure reached the reader as the same bodiless `503 no-store` and the
   * same unstored `console.error('mux failed', key, status)`, so our own blown clock, YouTube's gate,
   * an oversized result and a cold container were one indistinguishable event. That is what made a
   * reported "a 10-minute video took ten minutes to warm" cost a night of arithmetic to explain
   * instead of one query, and it is why nothing here could be evaluated except by vibes.
   *
   * READ THEM AS A GROUP, per platform. The RATIO is the signal, exactly as with translate_* and
   * smoke_*: `mux_ok` alone says nothing, and the interesting question is always which of the
   * failures is carrying the weight.
   *
   *   mux_ok       the container produced bytes and R2 stored them. double2 is the elapsed ms.
   *   mux_gate     502 + "mux failed" — yt-dlp, or on a `{video}` source ffmpeg, exited non-zero.
   *                USUALLY THEIRS: a 403, a PO-token demand, a sign-in wall, an nsig solve failure. A
   *                rise here on `yt` alone is YouTube moving. NOT ALWAYS: by the code path (the
   *                dataset was not queried), every Reddit video with audio uploaded 2024-05..2025-11
   *                landed here until 2026-10-04 because OUR ffmpeg refused the input
   *                (container/server.py, REDDIT_HLS_HOST).
   *   mux_timeout  504 — one of the container's own walls, and there are two since 2026-08-29:
   *                MUX_PAGE_TIMEOUT (360s) on a `{page}` mux, PROC_TIMEOUT (120s) on `{video}` tracks
   *                and on a meta extract. OURS. It was one number, PROC_TIMEOUT + 60 = 180s, until
   *                the page mux was split out — so a rise here on a `{page}` platform after that date
   *                means something quite different from the same rise before it.
   *   mux_empty    502 + "empty or oversized result" — it ran and produced nothing usable.
   *   mux_incomplete (2026-10-05) 502 + "incomplete result" — it exited 0 and wrote an ISO-BMFF file
   *                the container's box walk refuses. The rules are listed at _mux_result_verdict in
   *                container/server.py: a box smaller than its header or running past the end,
   *                trailing bytes that form no box, a type that is not printable ASCII, no moov, no
   *                mdat with data in it, or more than MP4_MAX_BOXES top-level boxes. That last one
   *                shares the string although such a file need not be short. Nothing is stored.
   *                BEFORE THAT DATE THESE WERE `mux_ok`: the file answered 200 and was stored, so
   *                `mux_ok` rows from before it can include a video that never plays
   *                (yt:txqiwrbYGrs/0, measured 2026-10-05 from the dev sandbox, not a Worker).
   *                AFTER IT `mux_ok` STILL CAN: a short input that ffmpeg rewrites (a merge, a tracks
   *                mux, the HLS fixup) comes out as whole boxes and is refused only when no sample
   *                survived. Whose fault a short download is was not determined.
   *   mux_pool     503 — a cold boot, or "Maximum number of running container instances exceeded".
   *                A rise here degrades EVERY platform's card, not just the one in blob1.
   *   mux_badsource 400 — the container's SSRF guard refused the url we sent it.
   *   mux_error    500, or a status this mapping does not know. Should stay at zero.
   *   mux_refused  the mux SUCCEEDED and we declined to store it (MUX_BUFFER_MAX). Not an
   *                extraction verdict, and it must never be read as one.
   *   mux_joined   (1.15.1) this isolate found another isolate already muxing the video (the
   *                MuxRunner claim) and served its bytes instead of downloading them again. double2
   *                is how long it waited for them. Not an attempt: no container call was made. On
   *                YouTube since 2026-12-25, every request that waited for a run it had not started.
   *
   * `blob3` IS `'none'` ON EVERY MUX ROW, deliberately — see countMux for why a mux has no client.
   */
  | 'mux_ok' | 'mux_gate' | 'mux_timeout' | 'mux_empty' | 'mux_incomplete'
  | 'mux_pool' | 'mux_badsource' | 'mux_error' | 'mux_refused' | 'mux_joined'
  /**
   * THE CARD DEGRADED TO A STILL — per RENDER, and deliberately outside the `mux_*` block.
   *
   * WHAT IT COUNTS: settleMux waited out its budget and returned the poster instead of the player.
   * That is the outcome the reader sees, and it was counted NOWHERE. Worse than nowhere: the render
   * that produced it goes on to fire `ok`, so the dataset affirmatively reported the exact first-paste
   * failure this workstream exists to fix as a success. `mux_ok` can be high and every card still be a
   * still, because a mux that finishes at T+40s finishes after the card is already frozen.
   *
   * WHY NOT `mux_degraded`. `MuxOutcome` is `Extract<Outcome2, \`mux_${string}\`>`, so that name would
   * silently join the countMux domain while being emitted through plain `count()` — blob3 a real
   * client where METRICS.md promises `none`, double2 unset where METRICS.md promises elapsed ms, and
   * the operator's mux-rows-only average quietly poisoned. The type system would not have caught it.
   * The name is the guard. (That filter is spelled as an `IN` list of every mux outcome, not as
   * `LIKE 'mux\\_%'` — Analytics Engine SQL refuses a backslash inside a string literal with a bare
   * HTTP 422, which is how the published query in docs/METRICS.md turned out never to have run.)
   *
   * WHY THE CLIENT IS REAL HERE. countMux writes `none` because muxOnce collapses three callers onto
   * one piece of work, so no client owns a mux. A DEGRADE is owned: it happened to one render, for one
   * audience. And the split is the whole point — Discord caches an embed permanently in the message,
   * so `card_degraded/ok` on `blob3='discord'` IS the first-paste failure rate, and it is the single
   * number that says whether the alarm moved anything.
   *
   * WHAT IT DELIBERATELY EXCLUDES: the two settleMux rewrites — a video past MUX_MAX_SECONDS, and a
   * live or scheduled broadcast. Neither path calls the container and neither can ever succeed, so
   * counting them here would put a permanent floor under the ratio, made of videos that are too long
   * by design and of channels that stream around the clock.
   */
  | 'card_degraded'
  /**
   * THE CARD DREW A VIDEO THE ALARM GAVE UP ON (muxpolicy.ts MUX_GIVE_UP_WINDOW_MS) — per render, real
   * client, the same shape as `card_degraded` and outside the `mux_*` block for the same reason.
   *
   * IT IS THE SAME FAILURE card_degraded COUNTS, from the reader's side: a still where a player should
   * be. Before the give-up mark existed these renders were `card_degraded` rows; now settleMux answers
   * them without waiting, so they would vanish from that ratio and YouTube's first-paste failure rate
   * would improve on paper with nothing fixed. Read the two together: (card_degraded + card_gave_up) / ok.
   */
  | 'card_gave_up'
  /**
   * ONE CONTAINER ATTEMPT, TIMED IN STAGES (2026-11-24) — written by countStage, never by count().
   *
   * Cold muxes ran 8-11 s on Reddit and 11-15 s on YouTube against a Discord fetch that gives up at
   * about 10 s, and `mux_ok`'s single duration could not say where the time went. Outside the `mux_*`
   * block on purpose: its doubles are not one duration, and joining that block would poison its
   * published average (card_degraded's warning above). docs/METRICS.md has the column layout.
   */
  | 'stage_times'
  /** WHERE A YOUTUBE MUX'S TIME WENT, phase by phase (2026-12-26), beside its `stage_times` row. See countPhases. */
  | 'phase_times'
  /**
   * THE PROMISE FUNNEL (1.15.0) — the four rows that say, without a paste, whether a cold YouTube
   * paste is getting the native player. None is `mux_`-prefixed, for card_degraded's reason.
   *
   *   card_promised  the yt activity document KEPT the video attachment while the mux was still
   *                  running (src/muxpolicy.ts, promisable()). Per render, real client. double2 is
   *                  the video's DURATION in seconds — the conversion rate has to be read per length
   *                  before YT_PROMISE_MAX_SECONDS can be widened.
   *   video_wait     /_media was asked for a video and is about to wait for it. Written BEFORE the
   *                  wait, because the runtime cancels the invocation the moment the client hangs up
   *                  (docs/METRICS.md, the invocation-analytics section) and a row written after it is
   *                  written never for exactly the case being measured. double2 is a JOIN CODE:
   *                  3 = already in R2, 0 = this isolate holds the mux, 1 = no mux here. A YouTube mux is
   *                  the runner's since 2026-12-25, so 0 is not written for one. blob3 reads `human` for Discord's media proxy, which
   *                  wears a browser UA on purpose (src/classify.ts).
   *   video_dispatch nobody was on the video, and this request is what set its mux off. Rare, or the early
   *                  dispatch is not doing its job. Until 2026-12-25 it was written when a nine-second look for
   *                  another isolate's bytes ran out, also when the claim then went to somebody else.
   *   video_ok       the bytes were served. double2 is the wall clock the client waited, in ms —
   *                  the number Discord's ~10s per-card budget is spent on.
   *   video_fail     503: the mux produced nothing in time. double2 as above.
   *
   * READ: `video_ok / card_promised` on blob1='yt' is the cold-paste conversion rate;
   * `card_promised - video_wait` is documents read with no video asked for; `video_wait - video_ok -
   * video_fail` is hang-ups, and each pairs with a `clientDisconnected` invocation row at the same
   * second whose wall time is how long Discord waited.
   */
  | 'card_promised' | 'video_wait' | 'video_dispatch' | 'video_ok' | 'video_fail'
  /**
   * DID youtubei/v1/player ANSWER US? Per post-cache miss, on `yt` only.
   *
   * THIS PAIR EXISTS TO ANSWER ONE QUESTION THAT COULD NOT BE ANSWERED BEFORE SHIPPING. Every timing
   * behind the Innertube metadata change was taken residentially; nobody could measure what
   * `youtubei/v1/player` does from a Cloudflare Worker's egress, because Cloudflare Access sits in
   * front of the preview hosts and `npm run deploy` refuses on purpose. The change was therefore
   * built so that a failure is indistinguishable from it never having shipped — and this ratio is how
   * we find out which of the two we got, within an hour of the merge, with nothing at stake.
   *
   * READ THEM AS A RATIO, per the house rule for translate_* and smoke_*. `yt_innertube_ok` alone
   * says nothing; `fail` climbing toward the total is the signal that YouTube has either changed the
   * response shape or started refusing datacenter egress on this endpoint too — at which point the
   * cards silently return to the 1 January 1970 they showed for the nine days before this, and this
   * counter is the only thing that would say so.
   *
   * `ok` means a usable DATE came back, not merely a 200. A 200 carrying an empty `videoDetails` is
   * the specific failure mode a sibling client (ANDROID_VR) already exhibits, and counting it as
   * success would hide exactly the thing worth watching.
   */
  | 'yt_innertube_ok' | 'yt_innertube_fail'

/**
 * The two analytics outcomes that are content GATES (walls a post sits behind) rather than fetch
 * errors: an age gate or a private/login wall. Named ONCE, as the subset of Outcome2 that is a gate,
 * so the fetcher out-parameter (FetchReport.reason), the short-link resolution ({kind:'gated'}) and
 * the render mapping (renderGate) all speak the same vocabulary instead of re-spelling this union at
 * each site. Derived via Extract so it can never drift from the analytics counter names.
 */
export type GateReason = Extract<Outcome2, 'age_restricted' | 'private'>

export interface Env {
  AE?: { writeDataPoint(x: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void }
  ASSETS: { fetch(req: Request): Promise<Response> }
  // The phase-2 video-playback bindings — the media-resolver container and its R2 mux cache. BOTH
  // OPTIONAL: when unset (a Worker deployed without the container), the DASH/HLS platforms degrade a
  // remux video to its cover still, exactly as before playback existed. See container/README.md.
  MEDIA_RESOLVER?: DurableObjectNamespace
  MEDIA_CACHE?: R2Bucket
  /**
   * THE MUX RUNNER — a Durable Object whose ALARM performs a mux, because an alarm handler gets 15
   * minutes where `ctx.waitUntil` gets 30 seconds (both Cloudflare's documented limits). See MuxJob
   * for the defect that makes the difference matter.
   *
   * TYPED STRUCTURALLY, NOT AS THE CLASS, and that is the same constraint src/container.ts exists
   * for: the class extends `DurableObject` from `cloudflare:workers`, a module that does not exist
   * under `node --test`, and worker.ts is the test-imported half. Naming only the method keeps the
   * import out of every file but src/muxrunner.ts and the deploy entry.
   *
   * OPTIONAL exactly as MEDIA_RESOLVER is: a Worker deployed without it behaves precisely as this
   * service did before the alarm existed — the inline attempt still runs, it is just still capped at
   * 30 seconds. That is what makes this safe to ship ahead of the binding, and it is what a
   * self-hosted deploy gets for free.
   */
  // claim/release are optional so a stand-in from before 1.15.1 still dispatches (see muxClaimed). `standing`
  // is optional for the same reason (muxStanding): without it a wait runs to its budget, as it used to. And
  // `start`/`over`: without them YouTube is muxed in the request, like everybody else (muxByRunner).
  MUX_RUNNER?: {
    getByName(name: string): {
      schedule(job: MuxJob): Promise<void>
      claim?(): Promise<boolean>
      release?(): Promise<void>
      standing?(): Promise<MuxStanding>
      start?(job: MuxJob, rest?: number): Promise<'started' | 'busy' | 'paused'>
      over?(): Promise<void>
    }
  }
  /**
   * WHERE THE SCHEDULED CHECK RUNS (src/smokerunner.ts, `smokeWhereReadersAre` in worker.ts). Typed
   * structurally for the reason MUX_RUNNER is. OPTIONAL in the same way: without it the cron runs the
   * check in place, wherever Cloudflare put the invocation, which is what it did until 2026-10-14.
   */
  SMOKE_RUNNER?: {
    idFromName(name: string): DurableObjectId
    get(id: DurableObjectId, options?: { locationHint?: string }): {
      run(at?: number): Promise<{ results: SmokeResult[]; colo: string | null; pools?: PoolResult[] }>
    }
  }
  /**
   * Workers AI, for translating a foreign-script post. OPTIONAL exactly as MEDIA_RESOLVER is:
   * absent means every card renders as it did before translation existed, so the binding can be
   * added to the account after the code ships rather than before it.
   */
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> }
  /**
   * WHERE THE CONTAINERS' DURABLE OBJECTS GO: one of Cloudflare's location hints, best effort (resolverStub in worker.ts).
   * Unset, each goes near its first request. wrangler.production.jsonc sets it. Not a `string`, so the Node
   * adapter doesn't read it: there it could do nothing.
   */
  RESOLVER_LOCATION?: DurableObjectLocationHint
  // Optional shared secret sent to the media-resolver container in X-Resolver-Secret; when the
  // container has RESOLVER_SECRET set it rejects any call that does not present the match. Defence in
  // depth — the container is only reached over the internal DO binding, never a public route.
  RESOLVER_SECRET?: string
  /**
   * ===========================================================================================
   * THE THREE SELF-HOSTING SETTINGS. Every one of them is unset on Cloudflare and MUST stay
   * optional: this Worker's own deployment is the case where each default is already correct, and a
   * required setting would be one more thing between a merge and a deploy. docs/SELF-HOSTING.md is
   * where an operator is told which of them are mandatory for them (the first one is).
   * ===========================================================================================
   *
   * THE DOMAINS THIS INSTANCE IS SERVED FROM, added to the built-in list in
   * src/platforms/fedihost.ts, which is what stops a fediverse ref from naming US as its instance.
   * Whitespace/comma separated, hostname or origin. ADDITIVE — see FediEnv there for why setting it
   * can only ever make the guard stricter, and why leaving it unset is a misconfiguration rather
   * than an open door.
   */
  OWN_HOSTS?: string
  /**
   * A DNS RESOLVER, so the fediverse fetchers can refuse a public hostname that resolves into your
   * network. Not a wrangler binding and never will be: a Worker has no resolver, so on Cloudflare
   * this is permanently undefined and the address guard runs on the hostname text alone. A
   * self-hosted adapter assigns a function here when it builds this object literal. See
   * src/netguard.ts.
   */
  RESOLVE_HOST?: HostResolver
  /**
   * The ceiling, in bytes, on buffering ONE muxed mp4 in memory before writing it to MEDIA_CACHE —
   * the fallback taken when `FixedLengthStream` is absent, i.e. everywhere except Workers. See
   * putMuxed in src/worker.ts for the numbers and for what a video above the ceiling degrades to.
   */
  MUX_BUFFER_MAX?: string
  /**
   * THE DEPLOYMENT'S OWN ORIGINS, for the places that have no request to read one from. Space- or
   * comma-separated full origins, the first being the PRIMARY: `https://embed.example.com
   * https://d.embed.example.com`. Wherever a request exists the origin is still that request's own;
   * this var never overrides it. Two readers so far (2026-11-25):
   *   - the scheduled check renders its posts on the primary (scheduledSmoke in src/worker.ts), and
   *     falls back to CRON_FALLBACK_ORIGIN when no entry parses;
   *   - the SSRF guard refuses every host listed (src/platforms/fedihost.ts), additively.
   * wrangler.production.jsonc sets mbedfx.app's. The Node adapter fills it from its own PUBLIC_ORIGIN,
   * which also picks the origin of each request there (adapters/node/server.ts).
   */
  PUBLIC_ORIGIN?: string
  /**
   * THE GUEST HOSTS: domains another Worker owns and hands this one its embed paths for, over a service
   * binding (src/guesthost.ts has the contract). Hostnames, space- or comma-separated; subdomains count.
   * Unset means none, so handle() is serve() on every hostname. wrangler.production.jsonc sets the
   * public instance's two. Every host listed is also refused by the SSRF guard.
   */
  GUEST_HOSTS?: string
  /**
   * THE NAME THE CARDS GIVE THIS INSTANCE: og:site_name on every head and provider_name in the oEmbed
   * document. One of the two is the name in the footer Discord draws under a card (src/render/mastodon.ts
   * toOEmbed). Unset, empty or blank means 'mbedfx' (src/instance.ts siteName). wrangler.production.jsonc
   * sets 'mbedfx' anyway, so the public instance's cards do not depend on what the code default is.
   */
  SITE_NAME?: string
  /**
   * THE USER AGENT FOR REDDIT'S OAUTH API, sent only on the OAuth fallback (src/platforms/reddit/fetch.ts
   * appToken and fetchRedditOAuth), which runs only when REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET are
   * set. Reddit's API rules ask for a unique, descriptive one naming the app's Reddit account:
   * `web:embed.example.com:v0.1 (by /u/yourname)`. Unset, it is `web:<primary PUBLIC_ORIGIN host>:v0.1`,
   * or `web:mbedfx-selfhost:v0.1` with no usable primary (src/instance.ts redditUserAgent). That default
   * names no Reddit account, because none can be known. wrangler.production.jsonc sets the public
   * instance's own, which used to be a constant in that file.
   */
  REDDIT_USER_AGENT?: string
  /**
   * Imgur's API client id. OPTIONAL, and the fallback is the interesting part.
   *
   * Every Imgur endpoint requires a client id — there is no anonymous path, and scraping is not an
   * alternative: the page carries exactly ONE og:image (the album cover) under both a browser and a
   * Discordbot UA, which is the very limitation albums exist to fix. Measured 2026-07-31.
   *
   * Absent, we fall back to the client id yt-dlp publishes in its own source. That works today and is
   * why this shipped without blocking on an account — but it is a SHARED bucket: Imgur reports
   * x-ratelimit-clientlimit 12500/day against it, and every other tool using yt-dlp's key is drawing
   * from the same one. Register a free client id and `wrangler secret put IMGUR_CLIENT_ID` to stop
   * competing with strangers for quota.
   */
  IMGUR_CLIENT_ID?: string
  /**
   * Set to 'off' to stop using Google's translate endpoint and fall back to Workers AI alone.
   *
   * A KILL SWITCH RATHER THAN A FEATURE FLAG, and it is here because of what the endpoint IS:
   * `client=dict-chrome-ex` is an undocumented internal Google surface, not the paid API, and using
   * it is automated access outside their terms. That was the owner's informed call; this is the
   * lever that reverses it in seconds without a deploy, whether the reason is a 403 wave or a letter.
   */
  TRANSLATE_GOOGLE?: string
  /**
   * The `doc_id` of Instagram's shortcode-scoped GraphQL query (PolarisPostRootQuery). Overridable
   * because Meta ROTATES IT — InstaFix's history shows one rotating inside about a month, which is
   * why they made theirs configurable too. When it dies this path stops answering and the older
   * recoveries carry the card, so the symptom is a quiet loss of quality rather than an outage; a var
   * means re-pinning it is a config change, not a patch release.
   */
  IG_GRAPHQL_DOC_ID?: string
  /**
   * THE CREDENTIAL SEAM'S BINDINGS — and ALL THREE ARE LIVE since 2026-11-29 (two were until then, X's
   * being the third; see below). Corrected 2026-08-03: this comment
   * said "READ BY NOTHING YET" and "SETTING THESE CHANGES NOTHING TODAY" for all three, and pointed at a
   * `credentialSeamArmed` that no longer exists, while the paragraph below it correctly narrowed the
   * claim to X_ACCOUNTS. Both halves could not be true. It matters more than an ordinary stale comment
   * because this is the text an operator reads to decide whether filling a secret is worth the ToS
   * exposure of a throwaway account — it was telling them no.
   *
   * Age-gated posts are unreachable credential-free — measured on both paths and both egresses.
   *   IG_ACCOUNTS and YT_ACCOUNTS ARE SPENT TODAY, inside the container: the jar rides both the mux and
   *   the `-J` meta call, and a filled YT pool turns an `age_limit: 18` video with `formats: 0` into an
   *   ordinary card. See withCookieJar and jarPlatform in worker.ts for the two-name allowlist that
   *   decides which container calls may carry one, and container/server.py's _CookieJar for what
   *   happens to it there.
   *   X_ACCOUNTS IS SPENT IN THE WORKER since 2026-11-29: on a tweet X itself called age-restricted,
   *   xLoggedIn in worker.ts makes one logged-in TweetResultByRestId read (fetchTwitterLoggedIn in
   *   platforms/twitter/fetch.ts) with an entry's auth_token and ct0. Until then that was an empty seam
   *   returning null, and the posts stayed an honest age_restricted card.
   *
   * INSTAGRAM'S GATE IS BEATEN IN THE WORKER TOO, since 2026-11-29. The gate is still DETECTED off the
   * Worker's own cookie-free reads (`failure_reason:MA` on the full page, or oEmbed's age answer on a
   * reel), and only then does igLoggedIn in worker.ts spend one account on one logged-in media read.
   * `ig`/`pool_unused` now counts the 🔞 cards that read did not replace, and `login_dead` (above, in
   * Outcome2) is the one that says an account needs replacing.
   *
   * ONE SECRET PER PLATFORM, each a JSON array of accounts, one picked at random per request so no
   * single account carries the whole load. Read only through src/credentials.ts, which is total: a
   * malformed secret is an EMPTY pool, never a throw, because these are consulted on the path for
   * ordinary posts too and a stray comma must not 500 a platform that has nothing to do with gates.
   *
   * WHY PLAINTEXT. This briefly declared CREDENTIAL_KEY + an AES-256-GCM CREDENTIAL_BUNDLE, copied
   * from FxEmbed. That design answers a threat we do not have: FxEmbed self-hosts, where the bundle
   * sits on a disk somebody else may read. A Worker secret is encrypted at rest, unreadable from the
   * dashboard, and absent from the repo, so a second layer buys nothing while costing a key stored in
   * the same place as what it protects — and a bespoke encrypt step on every rotation, which is the
   * step most likely to be skipped.
   *
   * WHERE EACH GATE IS BEATEN DIFFERS, and it decides what belongs in each secret:
   *   X_ACCOUNTS  — Twitter's is beaten in the WORKER (a GraphQL call), so these carry auth_token+ct0.
   *   IG_ACCOUNTS — Instagram's is beaten in the WORKER (one logged-in media read on an age gate), and
   *                 the container's Instagram mux takes a jar as well, so these carry `cookies`.
   *   YT_ACCOUNTS — YouTube likewise: age_limit 18 answers `formats: 0` until a jar is present.
   *
   * SETTING X_ACCOUNTS CHANGES THE CARD since 2026-11-29, for an age-gated tweet only. Before that it was
   * deliberate staging, COUNTED (`pool_unused`) rather than left to memory, because a variable that looks
   * live and is inert is worse than one that does not exist; the counter now says the pool was due and the
   * wall held, as it does on `ig`.
   */
  X_ACCOUNTS?: string
  IG_ACCOUNTS?: string
  YT_ACCOUNTS?: string
  // `"off"` turns YouTube's activity-document promise off (src/muxpolicy.ts ytPromiseOn). A var, not a secret.
  YT_PROMISE?: string
  // Overflow pools, read after the main ones (credentials.ts OVERFLOW_SUFFIXES): one secret holds ~5.1 kB.
  X_ACCOUNTS_2?: string
  X_ACCOUNTS_3?: string
  IG_ACCOUNTS_2?: string
  IG_ACCOUNTS_3?: string
  YT_ACCOUNTS_2?: string
  YT_ACCOUNTS_3?: string
  // The Reddit OAuth app's credentials (a "script"/"web" app registered as shamu4life). Reddit
  // blocks anonymous access from datacenter IPs, so `rd` alone of the six needs a stored secret;
  // fetchReddit exchanges these for an app-only bearer token. Set with `wrangler secret put`, on
  // mbedfx.app with `-c wrangler.production.jsonc`: without it the root config's Worker,
  // mbedfx-selfhost, gets them and production does not. These are DELIBERATE long-lived config, NOT
  // the deletion-dated debug secret warned about below — and like every secret here they become
  // PRODUCTION secrets on the Phase 3 apex cutover, which for Reddit is intended (prod needs them
  // too). Optional so a deploy without them degrades `rd` to the generic failure rather than throwing.
  REDDIT_CLIENT_ID?: string
  REDDIT_CLIENT_SECRET?: string
  // The owner's Reddit relay on Google Cloud Run (relay/server.mjs; deployed per relay/README.md, owner's
  // choice 2026-10-26): its https base url and the key it checks. Both are SECRETS, set in the Cloudflare
  // dashboard, because a plain variable set there is replaced by the next Workers Builds deploy. With
  // either missing, every Reddit request goes direct, exactly as before the relay (src/platforms/reddit/relay.ts).
  REDDIT_RELAY_URL?: string
  REDDIT_RELAY_KEY?: string
  // NOTHING ELSE BELONGS HERE WITHOUT A DELETION DATE. This interface briefly carried an optional
  // secret gating a debug endpoint that fetched a caller-supplied shortcode from our egress; it is
  // gone, with the probe module itself, its mount in worker.ts, and the wrangler secret. (The
  // module's path is deliberately not spelled: a citation of a deleted file reads as a live
  // pointer, and a test now fails the suite for any source comment that names one.) Three tests
  // in test/pipeline.test.mjs enforce that by reading the TREE — which is why the secret's
  // name is deliberately not spelled here; the mount is what survives a partial deletion.
  // `wrangler.production.jsonc` declares ZERO `env` stanzas: one worker, one secret store, so a leftover
  // secret becomes a PRODUCTION secret the day the Phase 3 cutover moves the apex onto it.
}

/**
 * WHICH RENDER ASKED FOR A TRANSLATION, `blob4` on every `translate*` row since 2026-12-23 and empty on
 * the older ones. `head` is the HTML head (any crawler), `activity` the document Discord draws a post with
 * media from, `card` the converter preview and /_api/v1.
 *
 * It exists because one paste is a head and then a document, and for a post with media only the document's
 * result is what the reader got: a head that lost its race in front of a document that found the answer in
 * R2 is a translated card.
 */
export type TranslateSeam = 'head' | 'activity' | 'card'

/**
 * HOW THE CONTAINER ANSWERED FOR A TIKTOK'S ADDRESS, beside `tt_onehop` and `tt_twohop`. `late` is the one to watch now
 * that containers sleep: no answer in AWEME_VIA_CONTAINER_MS. `refused`: TikTok answered without an address we use.
 * `neterr`: the container could not reach TikTok. `down`: the container call failed. Empty when it wasn't asked.
 */
export type HopNote = 'found' | 'refused' | 'neterr' | 'late' | 'down'

/**
 * Counters only. No URLs, no post IDs, no IPs, no verbatim user agents.
 *
 * The historically demonstrated way a fixer dies is not lawyers — it is logging.
 * TwitFix shut down in 2022 over a public log of processed URLs and the harassment
 * that followed, with zero legal contact. We have nothing to leak.
 *
 * AND THAT CLAIM WAS NOT TRUE UNTIL 2026-08-04, which is worth recording rather than
 * quietly fixing. This function was scrupulous and the platform underneath it was not:
 * `observability` was enabled in wrangler.jsonc, so Cloudflare persisted an invocation
 * log per request for seven days carrying the whole request url — on this Worker, the
 * post somebody pasted — with the client IP, the user agent and the geolocation beside
 * it. Everything above was true of OUR analytics and false of the deployment.
 *
 * Workers Logs is off now. If it is ever turned back on, this comment stops being true
 * again, so treat the two as one decision: the honest version of "we have nothing to
 * leak" is "nothing here writes one, AND nothing under us is storing one either".
 */
export function count(
  env: Env, platform: Platform | 'none', outcome: Outcome2, client: ClientClass, double2?: number,
  mark?: ProbeMark | TranslateSeam | HopNote,
): void {
  // double2 is optional and documented per outcome (docs/METRICS.md): a duration on card_promised,
  // a join code or a wait on the video_* rows. Every other caller leaves it unset.
  // `mark` is blob4: the account-pool probe's own reads (POOL_PROBE_MARK, src/poolprobe.ts) and the
  // translate rows (TranslateSeam), and a TikTok's hop count (HopNote). No outcome is written with two.
  env.AE?.writeDataPoint({
    blobs: mark ? [platform, outcome, client, mark] : [platform, outcome, client],
    doubles: double2 === undefined ? [1] : [1, double2],
  })
}

/** The mux outcomes — the subset of Outcome2 that describes a video mux. Derived, so it cannot drift. */
export type MuxOutcome = Extract<Outcome2, `mux_${string}`>

/**
 * A MUX OUTCOME, WITH ITS DURATION — the one row shape in this dataset that carries a second double.
 *
 * `double2` IS ELAPSED MILLISECONDS, and it is the field the reported incident had no answer for:
 * nothing anywhere recorded how long a mux took, even when it SUCCEEDED, so "it took ten minutes"
 * could only ever be reconstructed from arithmetic. docs/METRICS.md used to state flatly that
 * `double1` is always 1 and that there are no durations in this dataset; both halves of that
 * sentence are now qualified there rather than silently falsified here.
 *
 * `blob3` IS ALWAYS `'none'`, and that is a decision rather than a gap. A cold video is asked for by
 * the prewarm, the HTML render and the activity render within ~2s of one paste, and muxOnce collapses
 * all of them onto ONE piece of work — so there is no single client that the mux belongs to, and
 * naming any one of them would be arbitrary. `'none'` is the sentinel blob1 already uses for a row
 * with no platform, so the dataset gains no new vocabulary.
 *
 * NO URL EVER REACHES THIS. The outcome is a fixed enum member chosen from the container's STATUS and
 * a closed allowlist of its own error strings — never its stderr, which is suppressed at the source
 * precisely because it can carry the source url.
 */
/**
 * A relayed Reddit request's outcome. Its own function because the relay sits below the platform fetcher,
 * where no client class is known; the row says `none` there, as a mux row does.
 */
export function countRelay(env: Env, outcome: 'relay_ok' | 'relay_fallback'): void {
  env.AE?.writeDataPoint({ blobs: ['rd', outcome, 'none'], doubles: [1] })
}

/** A second try after a lost container that worked. See `container_again` above. */
export function countContainerAgain(env: Env): void {
  env.AE?.writeDataPoint({ blobs: ['none', 'container_again', 'none'], doubles: [1] })
}

export function countMux(env: Env, platform: Platform | 'none', outcome: MuxOutcome, ms: number): void {
  env.AE?.writeDataPoint({ blobs: [platform, outcome, 'none'], doubles: [1, Math.max(0, Math.round(ms))] })
}

/** One container attempt's stages. Every field is a number or a fixed word: no url, no ref. */
export interface MuxStage {
  /**
   * `tracks` (ffmpeg from urls) or `page` (yt-dlp), from the attempt the Worker sent, or `file`, which no container
   * saw: the Worker's own copy of a finished mp4 (copyFinished, 2026-12-31).
   */
  route: 'tracks' | 'page' | 'file'
  /** `ok` (bytes stored), `fail` (the container said no), `refused` (bytes not stored), `error` (no answer). */
  result: 'ok' | 'fail' | 'refused' | 'error'
  /** The container's x-mux-variant: `reuse`, `fallback`, `default`, `page`; `unknown` from an older image. */
  variant: string
  /** Worker wall clock for the resolver fetch, headers to last byte read. */
  fetchMs: number
  /** The container's own run time (x-mux-run-ms); -1 when the image does not send it. */
  runMs: number
  /** R2 write plus head, on `ok`/`refused`; 0 otherwise. */
  r2Ms: number
  /** Seconds since the container process started (x-mux-uptime-s); -1 when unknown. Small = cold boot. */
  uptimeS: number
  /**
   * A YOUTUBE PAGE ATTEMPT (2026-12-25) OR A FACEBOOK ONE (2026-12-31): whether this was the dispatch's first try or
   * the one after a refusal, and why it failed (`none` when it did not). Two closed vocabularies from
   * src/muxpolicy.ts. Every other row leaves the columns empty.
   */
  yt?: { turn: MuxTurn; why: YtMuxWhy }
  /**
   * HOW LATE THE RUNNER'S ALARM WENT OFF, in ms, on a YouTube dispatch's first try from the runner (2026-12-25). Every
   * reader's mux starts from that alarm now, and Cloudflare documents it as "usually" a few milliseconds.
   */
  lagMs?: number
}

/**
 * THE `stage_times` ROW. blobs: platform, 'stage_times', 'none', route, result, variant, and on a YouTube
 * or Facebook page attempt turn, why.
 * doubles: 1, fetchMs, runMs, r2Ms, uptimeS, and lagMs where there is one. `fetchMs - runMs` is boot, queueing
 * and transfer.
 */
export function countStage(env: Env, platform: Platform | 'none', s: MuxStage): void {
  const n = (x: number) => (Number.isFinite(x) ? Math.round(x) : -1)
  env.AE?.writeDataPoint({
    blobs: [
      platform, 'stage_times', 'none', s.route, s.result, s.variant.slice(0, 16),
      ...(s.yt ? [s.yt.turn, s.yt.why] : []),
    ],
    doubles: [1, n(s.fetchMs), n(s.runMs), n(s.r2Ms), n(s.uptimeS), ...(s.lagMs === undefined ? [] : [n(s.lagMs)])],
  })
}

/**
 * THE NUMBERS IN THE CONTAINER'S `x-mux-phases` HEADER, in the order they take in the row, double2 on
 * (container/server.py, _MuxReport.header; docs/METRICS.md says what each is). NEW ONES GO AT THE END: a column that
 * moves changes what every stored row means. Two are left of the twenty Analytics Engine takes.
 */
export const PHASE_NUMBERS = [
  'run', 'up', 'start', 'api', 'js', 'wait', 'dl', 'join', 'bytes',
  'cpu', 'disk', 'busy', 'iowait', 'steal', 'throttled', 'limit', 'peers',
] as const

/**
 * ONE YOUTUBE CONTAINER ATTEMPT, BY PHASE. A row of its own and not more columns on `stage_times`, whose queries and
 * averages stay what they are. blobs: platform, 'phase_times', 'none', slot (`s0` to `s3`), result, location, turn,
 * why. doubles: 1, then PHASE_NUMBERS, -1 for a number the container did not have.
 *
 * NO HEADER, OR ONE WITHOUT A RUN TIME, IS NO ROW: an older image, or one that could not keep the clock. What is
 * taken from it is whole numbers under known names and a location that looks like one, so nothing else it might
 * say can reach the dataset.
 */
export function countPhases(
  env: Env, platform: Platform | 'none', header: string | null, slot: number, result: 'ok' | 'fail', yt: NonNullable<MuxStage['yt']>,
): void {
  const said = new Map((header ?? '').split(';').map((pair): [string, string] => {
    const [name = '', value = ''] = pair.split('=', 2)
    return [name, value]
  }))
  const numbers = PHASE_NUMBERS.map(name => (/^\d{1,12}$/.test(said.get(name) ?? '') ? Number(said.get(name)) : -1))
  if (numbers[0] < 0) return
  const loc = said.get('loc') ?? ''
  env.AE?.writeDataPoint({
    blobs: [platform, 'phase_times', 'none', `s${slot}`, result, /^[a-z]{3}\d{0,3}$/.test(loc) ? loc : 'none', yt.turn, yt.why],
    doubles: [1, ...numbers],
  })
}

/**
 * A WAIT-EXPERIMENT FETCH, WITH ITS SURFACE AND HOLD — the second row shape that carries a
 * `double2`, and the only one where it is not a duration.
 *
 * `double2` IS THE WAIT CODE: the digits between the wait id's leading `9` and the real id, read
 * as one number — surface digit × 100 + n for the one-hold surfaces (`105` = a/5, `200` = m/0,
 * `320` = b/20), `5` + nn + mm for p's two holds (`50406` = p/4/6). On a `wait_media` row (the
 * stall routes' entry row, 2026-09-02) it is the slot digit × 100 + n (`206` = media/6, `300` =
 * mediah/0, `506` = mediap/6). The `/_wait` block in src/worker.ts names the surfaces and slots.
 * It rides in `double2` rather than a fourth blob because the blob vocabulary is a closed allowlist
 * (docs/METRICS.md) and a number needs no entry in it. It is a code, not an identifier: it names no
 * post and no reader.
 *
 * WHY (2026-09-02). The owner reports whether a paste drew a player; only this row can say how many
 * times Discord fetched the held document, at what spacing, and from which path. The first round on
 * 1.14.5 settled the path (5 of 5 real crawls on /api/v1/statuses/, none on the advertised /users/
 * href) and could not say whether a long hold is re-fetched or abandoned, because its rows carried
 * no n and five `wait_api` rows for three pastes could not be told apart. With the code, one round
 * of long holds reads the crawler's own timeout off the timestamps, whatever the card did.
 */
export function countWait(env: Env, path: 'wait_users' | 'wait_api' | 'wait_media', client: ClientClass, code: number): void {
  env.AE?.writeDataPoint({ blobs: ['none', path, client], doubles: [1, code] })
}
