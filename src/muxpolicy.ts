/**
 * WHEN THE MUX ALARM FIRES — the pure half of src/muxrunner.ts, split out for this repo's standing
 * rule that the judgement lives where it can be tested with no network and no runtime. The runner
 * itself imports `cloudflare:workers`, which does not exist under `node --test`, so anything left
 * inside it is untestable by construction; the schedule is the only part with an opinion, so the
 * schedule is what comes out.
 */

/**
 * PAST THE waitUntil CEILING ON PURPOSE, and this number is a derivation rather than a taste.
 *
 * Cloudflare cancels an unsettled `ctx.waitUntil` promise 30 seconds after the response, on a budget
 * SHARED across every waitUntil in the same request. The inline mux attempt still runs and is still
 * the fast path; this alarm exists for the case where that attempt is killed. Firing at 35s means:
 *
 *   - a mux that finished inline has already written to R2, so the alarm's first act (the R2 head
 *     check inside ensureMuxed) hits and it does NO container work — the fast path pays one cheap
 *     Durable Object wake and nothing else;
 *   - a mux that did not finish is certainly dead, so there is no double download.
 *
 * FIRING SOONER WOULD BE THE BUG. It would race a still-running inline attempt and mux the same video
 * twice on the same pooled container instance, competing for the exact bandwidth that decides whether
 * the card gets a player — the failure muxOnce was written to prevent, reintroduced by the fix.
 */
export const MUX_FIRST_ATTEMPT_MS = 35_000

/**
 * THE SAME DERIVATION, RUN AGAINST THE OTHER CEILING — because `{video}` track remuxes do not live
 * inside `waitUntil` at all, and 35s is wrong for them by a factor of four.
 *
 * A `{page}` source is dispatched by settleMux/prewarm into `ctx.waitUntil`, so 30s is genuinely the
 * moment its inline attempt stops existing. A `{video}` source (Bluesky, Reddit) has only ONE
 * dispatcher — serveMuxed, running inside Discord's media-proxy request — and that attempt is
 * ceilinged by the container instead: `container/server.py`'s `_mux_tracks` runs ffmpeg under
 * `timeout=PROC_TIMEOUT` (120s). Firing at 35s would therefore wake the alarm while the ffmpeg pull
 * is still going, in a DO isolate where `muxInflight` cannot dedupe (it is isolate-local and says so)
 * and where ensureMuxed's R2 head still misses because nothing is written until the mux finishes.
 *
 * That is two concurrent HLS pulls of one video on ONE pooled instance — the exact double-mux
 * MUX_FIRST_ATTEMPT_MS's own comment calls "the failure muxOnce was written to prevent, reintroduced
 * by the fix" — and it would land on the slow videos this alarm exists for and nothing else.
 *
 * 140s = PROC_TIMEOUT (120) + slack for the container's own request overhead. Move it if PROC_TIMEOUT
 * moves; they are one number expressed twice and that is the bug shape this repo keeps writing down.
 *
 * Since 2026-10-04 the slack also pays for one probe ahead of a Reddit mux: `HLS_PROBE_TIMEOUT` (3s),
 * asking the container's ffmpeg whether it has the hls extension check (server.py, REDDIT_HLS_HOST).
 * It runs once per instance when it answers, and again on each Reddit mux while it does not. Raise
 * that wall and this number has to move with it.
 */
export const MUX_FIRST_ATTEMPT_TRACKS_MS = 140_000

/**
 * container/server.py's `MUX_PAGE_TIMEOUT`, MIRRORED — the wall a `{page}` mux actually runs to, and
 * the reason this file no longer holds the slowest first attempt.
 *
 * A MIRROR, NOT A DERIVATION, and there is precedent for both halves of that. The container is
 * reached over a binding rather than imported, so no build step can share the number and nothing but
 * a test can make the two agree — exactly the situation `MAX_SECONDS` / `MUX_MAX_SECONDS` is already
 * in, and test/smoke.test.mjs is what keeps that pair honest. test/preview-mux-watch.test.mjs does
 * the same for this one, parsing `container/server.py` and comparing.
 *
 * WHY IT IS HERE RATHER THAN AT ITS ONE READER. public/index.html mirrors the SUM below and cannot
 * import anything (it ships as one hand-written page with no build step), so the alternative is a
 * literal in the page derived from a literal in Python with nothing in between. That is the shape of
 * the defect the deadline constants argue about at length.
 */
export const MUX_PAGE_WALL_MS = 360_000

/**
 * WHEN A `{page}` FIRST ATTEMPT HAS CERTAINLY ENDED: the alarm's own delay, plus the container wall
 * the work it starts then runs to. 395s.
 *
 * THE `{page}` SHAPE IS NOW THE SLOWEST, and it was not when MUX_FIRST_ATTEMPT_TRACKS_MS was written.
 * That constant's 140s came from PROC_TIMEOUT (120) because the tracks ffmpeg was the longest thing
 * the container did. Splitting MUX_PAGE_TIMEOUT out at 360s (2026-08-29) inverted it: a page mux now
 * runs nearly three times as long as a tracks mux, and every YouTube link is a page source
 * (src/platforms/youtube/normalize.ts hardcodes `remux: { page }`).
 *
 * STILL TRUE WITH TWO TRIES. A bot-check refusal is followed at once by a second run since 2026-12-25, and
 * ensureMuxed gives that run only what the first one left of the wall.
 *
 * NOT USED BY THE ALARM. `firstMuxDelayMs` is when the alarm FIRES, which is still 35s for a page
 * source — the moment its inline waitUntil attempt stops existing. This is when the work that alarm
 * starts is finally walled, which is a different question and is only asked by things that watch.
 */
export const MUX_FIRST_ATTEMPT_PAGE_TOTAL_MS = MUX_FIRST_ATTEMPT_MS + MUX_PAGE_WALL_MS

/**
 * How long after arming the first attempt should fire, given the source that will be muxed.
 *
 * ONE FUNCTION SO THE CHOICE IS MADE ONCE. The two constants above are each derived from a DIFFERENT
 * ceiling, and picking between them at the call site would mean the derivation and the choice living
 * in different files — which is how the 35s constant came to be applied to a path that has no
 * `waitUntil` in it at all.
 */
export function firstMuxDelayMs(hasPage: boolean): number {
  return hasPage ? MUX_FIRST_ATTEMPT_MS : MUX_FIRST_ATTEMPT_TRACKS_MS
}

/**
 * BOUNDED RETRY, and the bound is the point.
 *
 * The complaint this was built for (2026-08-23) was a reader pressing the site's warm button for ten
 * minutes because each press bought a fresh 30-second attempt that threw away all of its bytes.
 * Retrying on their behalf is most of the fix — they should press once.
 *
 * RETRYING FOREVER IS A DIFFERENT BUG. A video YouTube has permanently gated would hold a container
 * slot on a schedule, and the pool is four slots shared by every platform — so an unbounded retry
 * would convert one dead video into a service-wide degradation, which is strictly worse than the
 * still it replaces.
 *
 * THE DELAYS ARE SHAPED BY WHAT ACTUALLY FAILS. A cold container (503) heals in seconds; a throttled
 * download heals in minutes if the throttle lifts; a hard gate never heals, and three attempts is
 * enough to establish that without spending the afternoon proving it.
 *
 * WHAT THE 360s PAGE WALL DID TO THIS COST, written down 2026-08-29 because the count did not change
 * and the price did. The delay is applied AFTER an attempt resolves (src/muxrunner.ts), so a longer
 * wall creates no double-mux hazard and needs no companion change here — but a permanently-failing
 * `{page}` video now burns 3 x 360s of container time instead of 3 x 180s: 1080 slot-seconds out of
 * RESOLVER_SLOTS (4), or eighteen minutes of one slot, and ~41 minutes of wall clock end to end.
 *
 * DROPPING THE THIRD ATTEMPT (`[120_000]`) IS THE OBVIOUS ANSWER AND IT IS NOT TAKEN HERE. The
 * argument for it is real: a 360s attempt that fails is much stronger evidence of a hard gate than a
 * 180s one was, since 180s could fail on the wall alone; and the third attempt lands ~34 minutes
 * after the paste, long after Discord froze the embed and after the converter page stopped watching,
 * so its only remaining value is warming R2 for the next reader — which attempt two already delivers
 * at ~15 minutes. What is missing is a measurement of how often attempt three is the one that lands,
 * and this change had none. Cutting it is a separate decision with its own number to take first.
 *
 * EACH OF THESE IS A DISPATCH, AND ONE CAN BE TWO TRIES since 2026-12-25 (asksAgain below). They share the
 * 360 s, so the slot-seconds above still hold, spread over two slots.
 */
export const MUX_RETRY_MS: readonly number[] = [120_000, 1_200_000]

/**
 * How long to wait before attempt number `spent + 1`, or `null` to give up.
 *
 * TOTAL OVER JUNK, because this reads a counter out of Durable Object storage — a value written by a
 * previous deploy, which is outside this function's control. Anything that is not a sane count is
 * treated as "no attempts left" rather than as zero: refusing to retry costs one cold card, while
 * mis-reading junk as a fresh start is an unbounded loop against a shared container pool.
 */
export function nextMuxDelayMs(spent: number): number | null {
  if (!Number.isInteger(spent) || spent < 0) return null
  return MUX_RETRY_MS[spent] ?? null
}

/**
 * The horizon a reader is promised: one paste, and we keep trying for this long before giving up.
 *
 * IT SUMS THE WAITS, NOT THE ATTEMPTS, and that has always been true — it just used to be close
 * enough not to matter. The attempts themselves are up to 360s each on a `{page}` source and 120s on
 * `{video}` tracks, none of which is in this number: the real page-shape wall clock is
 * 35 + 360 + 120 + 360 + 1200 + 360 ≈ 2435s (~41 min) against the 1460s stated here.
 *
 * SO IT IS A LOWER BOUND, and the sentence it used to carry — "stated for the slowest shape, a
 * `{page}` source's horizon is 105s shorter" — is now backwards twice over. The page shape is the
 * SLOWEST since MUX_PAGE_WALL_MS split out at 360s (2026-08-29), and it is ~975s longer, not 105s
 * shorter. Read this as "the alarm has certainly stopped scheduling by now"; for "how long could one
 * paste hold container time", add the attempts.
 *
 * NOT REDEFINED TO THE TRUE WALL CLOCK, deliberately: the two readers of this constant (the alarm
 * test, and the converter page's window sanity check) both want "when do we stop trying", and
 * changing the meaning underneath them to make one docstring shorter is how a number silently starts
 * answering a different question.
 */
export const MUX_TOTAL_HORIZON_MS =
  MUX_FIRST_ATTEMPT_TRACKS_MS + MUX_RETRY_MS.reduce((a, b) => a + b, 0)

/**
 * YOUTUBE'S BOT CHECK, AND THE ONE EXTRA TRY IT EARNS (2026-12-25).
 *
 * MEASURED ON PRODUCTION, 2026-12-24 and 12-25. YouTube refuses the container's page muxes on and off with
 * "Sign in to confirm you're not a bot", with a working account's jar on every call: 13 of 23 attempts
 * between 18:19Z and 18:34Z on the 24th. It followed neither the video nor the container slot (two new
 * videos per slot, two rounds, and slot 2 went from 2 of 2 to 0 of 2). A refusal comes back in about 2 s
 * and a mux that works takes 7 to 35 s. So asking again works, and what was missing was asking soon: the
 * next try belonged to the alarm, 35 s away, then 2 min, then 20. An ordinary 94-second video took three
 * tries and more than two minutes.
 *
 * SO ensureMuxed ASKS ONCE MORE AT ONCE, on the next container slot, inside the same dispatch. Inside, so
 * that everybody already waiting on the dispatch (muxInflight in this isolate, the claim's pollHead in the
 * others) gets the second answer without knowing there were two.
 *
 * ONLY FOR THIS REFUSAL. A private, removed, too long or unselectable video answers the same thing two
 * seconds later, a timeout has already spent six minutes of a slot, and a session YouTube calls
 * rate-limited is one more request worse off. Those keep the alarm's schedule, which is also still behind
 * this one: the extra try replaces nothing.
 *
 * ONCE PER DISPATCH, because the jar is a real account. docs/CREDENTIALS.md counts what one video can cost.
 *
 * IT CAN OVERLAP THE ALARM. The alarm goes off 35 s after the paste, and a second try that began a few seconds
 * in and runs 35 s is not done by then. The alarm finds no bytes and downloads the video as well, one more use
 * of the account. A first try that slow always did this. Making the alarm wait would cost every long video,
 * whose inline try is dead by then (muxOnce); on Node, where nothing is cut, it does wait.
 */
export type MuxTurn = 'first' | 'retry'

/**
 * NOT AFTER A SLOW REFUSAL. An inline dispatch lives in `ctx.waitUntil`, which Cloudflare cuts 30 s after
 * the response, and the fastest YouTube mux on record needed 4.2 s with a tenth of them inside 7 s
 * (docs/METRICS.md). A second try that starts later than about 20 s in is therefore killed before it can
 * store anything, after spending the account, and the alarm is 15 s away with fifteen minutes to work in.
 * A cold boot in front of a refusal is the case that gets near this; an ordinary refusal is ten times faster.
 */
export const MUX_RETRY_WITHIN_MS = 20_000

/**
 * WHY A YOUTUBE PAGE MUX FAILED, as one fixed word for `stage_times` (docs/METRICS.md). `bot` is the
 * refusal above and the only one that is retried. `download` is googlevideo refusing the bytes of a video
 * that did extract, and `format` is nothing in it being selectable. The rest is the `mux_*` outcome
 * without its prefix, so `gate` is yt-dlp giving up for any other reason.
 *
 * MATCHED ON THE CONTAINER'S `detail`, which it has sent since 2026-11-24, so this needs no new image.
 * NEVER STORED: the words are ours, the text is not (muxOutcomeOf's rule).
 *
 * THE APOSTROPHE IS A WILDCARD because YouTube types a curly one, and what arrives has been through
 * yt-dlp's stderr and a JSON body. "Sign in to confirm your age" is a different wall and does not match.
 */
export type YtMuxWhy =
  | 'none' | 'bot' | 'download' | 'format'
  | 'gate' | 'empty' | 'incomplete' | 'timeout' | 'pool' | 'badsource' | 'error'
export function ytGateWhy(detail: string): 'bot' | 'download' | 'format' | 'gate' {
  if (/sign in to confirm you\S{1,3}re not a bot/i.test(detail)) return 'bot'
  if (/unable to download video data|\[download\]|downloaded file is empty|fragment \d+ not found/i.test(detail)) return 'download'
  if (/requested format is not available|no video formats found/i.test(detail)) return 'format'
  return 'gate'
}

/** Does this failure get the one extra try? `tookMs` is the refused try's own wall clock. */
export function asksAgain(turn: MuxTurn, why: YtMuxWhy, tookMs: number): boolean {
  return turn === 'first' && why === 'bot' && tookMs <= MUX_RETRY_WITHIN_MS
}

/**
 * PROMISE-AND-STALL ON THE yt ACTIVITY SEAM — the switch, the ceiling, and the vouch.
 *
 * WHAT WAS MEASURED (2026-09-02, the owner's real Discord client with Cloudflare's invocation
 * analytics beside it; the `/_wait` block in worker.ts carries the whole ladder). Discord gives a
 * card ONE ~10s budget from the head fetch: head, activity document, poster and video must all
 * COMPLETE inside it, and the validator downloads the WHOLE video before it draws a player. A
 * document that keeps `type:'video'` at a url which only starts serving seconds later draws the
 * native player the moment the bytes land — that is what every paste that played did.
 *
 * WHAT WAS FOUND IN THE CODE: on a cold YouTube paste the head's settleMux had at most 1500ms, the
 * fastest mux ever recorded is 4200ms, so the entry ALWAYS degraded, the stock gate ALWAYS fired and
 * the activity link was ALWAYS omitted. Discord never asked for the document on the paste that
 * mattered — a structural 0%. YT_MUX_BOT_MS was tuned for a document nobody fetched.
 *
 * SO (1.15.0): the head stands the stock player down when a mux it can VOUCH for is in flight and
 * keeps the activity link; the yt activity document answers at the floor and KEEPS the video
 * attachment (`card_promised`); /_media waits for the mux and Discord waits ~9s for /_media. The mux
 * is dispatched as soon as oEmbed has answered (at T0 until 2026-12-23). Conversion = the share of
 * promised videos whose mux lands inside that window: `video_ok / card_promised` in the counters,
 * readable within an hour of any deploy with no paste.
 *
 * THE VOUCH IS THE SAFETY VALVE. A promise that cannot be kept is frozen in Discord's message forever
 * (it re-crawls successful cards, never failed ones), so a promise is made only when the duration is
 * KNOWN — Innertube answered, or the 30-day record has it — and under YT_PROMISE_MAX_SECONDS. No
 * verdict means Innertube was refused (about half of cold pastes from Cloudflare egress) and a live
 * stream looks identical from here: `lengthSeconds: '0'`. Those keep today's stock player.
 *
 * YT_PROMISE_MAX_SECONDS is a starting point, not a measurement: the mux must land ~8s after the head
 * fetch, extraction alone is 3.1-4.7s on standard-2, and download time scales with the file. 240s
 * covers Shorts and short clips, the population most likely to make it. Widen it when the
 * `card_promised` rows (double2 = duration) against `video_ok` say longer videos convert too.
 *
 * YT_PROMISE = false is the rollback: it restores the 1500ms head wait, the 4000ms document wait and
 * the stock gate in one build, and keeps every counter and the early dispatch so the instrument
 * survives the retreat. It heals nothing already pasted.
 *
 * KEPT AS A MASTER SWITCH since the var became opt-in (2026-11-25), and it still has a job the var
 * cannot do: it overrides every deployment at once. With it false, a release turns the promise off on
 * every instance whose operator set `YT_PROMISE=on`, with no config change on anyone's side, which is
 * the lever wanted if the promise is ever found to freeze dead players in a way the counters missed.
 * Flipping it to false is NOT how to make the promise opt-in: the var could then never turn it on,
 * because ytPromiseOn needs both.
 */
export const YT_PROMISE = true

/**
 * THE DEPLOYED SWITCH, read from the `YT_PROMISE` var. ON ONLY WHEN THE VAR IS EXACTLY `"on"`: unset,
 * empty, `"off"`, `"ON"` and every other value leave it off. The test is strict, with no trim and no
 * case folding, because a near miss should land on the safe side and the safe side is off.
 *
 * OPT-IN SINCE 2026-11-25. Until then the test was `!== 'off'`, so production, which sets
 * `YT_PROMISE: "off"` in wrangler.production.jsonc, ran with it off, and every deployment that did NOT set the
 * var ran with it on: a self-hoster who copied the Worker without that line got the worse default,
 * measured below, and nothing told them. Production is unchanged, because "off" is still off, and its
 * explicit "off" stays in wrangler.production.jsonc as the record of the decision. Removing `=== 'on'` for the
 * old `!== 'off'` puts every deployment without the var back on a promise that reached Discord in time
 * one time in eight.
 *
 * The suite still tests promise mode in full: card-promise.test.mjs and the others that need it set
 * `YT_PROMISE: 'on'` on their env, which is exactly how an operator turns it back on.
 *
 * TURNED OFF 2026-11-24, MEASURED. Eight fresh YouTube videos of 39-205 s, pasted one at a time the way
 * Discord fetches a card (head, the activity document, then its video inside 10 s of the head): all
 * eight documents promised a video and ONE had bytes in time (9.6 s); six timed out and one mux
 * failed. Every one of those seven is a player frozen dead in the message. `stage_times` for the same
 * muxes: the container's own run took 5-21 s, median ~11.7 s, with YouTube accounts loaded (the
 * sign-in path costs extraction time the 1.15.0 measurement did not pay). The 2026-10-11 figure in
 * worker.ts prewarmLinked agrees: 4 of 139 cold yt muxes finished within 5 s, 23 within 9 s. With the
 * promise off a cold short video gets the stock gate, YouTube's own embed player, which plays at once;
 * the next paste plays our mp4 from R2. Turn it back on when `stage_times` says most yt muxes land
 * inside ~8 s.
 */
export function ytPromiseOn(env?: { YT_PROMISE?: unknown } | null): boolean {
  return YT_PROMISE && env?.YT_PROMISE === 'on'
}
export const YT_PROMISE_MAX_SECONDS = 240

/**
 * Can this entry's video be promised to Discord before the mux has finished? See YT_PROMISE.
 *
 * `gated` JOINED `live` HERE ON 2026-09-12, and the docstring above already stated the rule it was
 * missing: "THE VOUCH IS THE SAFETY VALVE. A promise that cannot be kept is frozen in Discord's
 * message forever (it re-crawls successful cards, never failed ones)." An age-gated video is the
 * purest example of a promise that cannot be kept — not slow, not unlucky, IMPOSSIBLE, because
 * yt-dlp has had no age-gate bypass since 2024.10.22 — and it slipped through every existing term:
 * it is not `live`, and its `duration` is a perfectly ordinary number well inside the 240s window,
 * which is exactly what made it promisable.
 *
 * The owner's report was the symptom: a play button that plays nothing, over a `/_media/{key}/0`
 * slot measured answering HTTP 503 with zero bytes. Discord had been promised a video that no
 * amount of waiting could produce, and it froze that card.
 *
 * SINCE 2026-11-29 `gated` MEANS WALLED (normalize.ts ytWalled), so an age-restricted video the account
 * jar plays carries no flag and is promisable like any other. Left that way while YT_PROMISE is off in
 * production, and NOT because the promise is as safe as an ordinary video's (corrected in review,
 * 2026-11-29). Its record says a logged-in extract selected a format, which holds only while the jar
 * still works: `formatSelected: true` is believed for 30 days, jarAvailable checks that a jar is
 * configured rather than that it works, and in a pool mixing live and dead accounts the meta call and
 * the mux pick accounts independently. Each of those is a promise frozen dead in a Discord message.
 * Before turning YT_PROMISE on, refuse an age-restricted entry here until its mux is in R2.
 */
export function promisable(
  m: { live?: true; gated?: true; duration?: number } | null | undefined,
  env?: { YT_PROMISE?: unknown } | null,
): boolean {
  if (!ytPromiseOn(env) || !m || m.live || m.gated) return false
  return typeof m.duration === 'number' && m.duration > 0 && m.duration <= YT_PROMISE_MAX_SECONDS
}

/**
 * ONE MUX PER VIDEO WORLDWIDE — the claim, and how long it stays live.
 *
 * `muxInflight` in worker.ts dedupes a mux within ONE isolate and says so. On 2026-09-03 the owner's
 * first real paste on 1.15.0 produced two `mux_ok` rows for one video, 13.6 s and 14.1 s, started
 * within a second of each other by two renders in two isolates — the converter page and Discord's
 * crawler — on the same one-vCPU container slot. One download would have landed around 9 s, inside
 * Discord's window; two landed at 14 s, outside it. The MuxRunner Durable Object is already one
 * object per video (it is addressed by the mux key), so it is where the claim lives: the first
 * dispatcher wins, everyone else polls the bucket for the winner's bytes.
 *
 * THE TTL IS THE INLINE ATTEMPT'S MAXIMUM LIFE PLUS SLACK. An inline mux runs in `ctx.waitUntil`,
 * which Cloudflare cancels 30 s after the response; a claim older than that belongs to an isolate
 * that is gone, and honouring it would leave the video unmuxed until the alarm's own attempt. The
 * claimant releases on completion, so the TTL only matters for a cancelled one. 40 s. The extra try after
 * a bot-check refusal runs under the same claim and the same 30 s, so it needs no longer one.
 *
 * THE ALARM NEVER CLAIMS: it runs inside the object, and an RPC to the object from its own alarm
 * waits on an object busy running that alarm. runMuxJob passes `claim = false` for that reason.
 */
export const MUX_CLAIM_TTL_MS = 40_000
export function claimIsLive(claimedAt: unknown, now: number): boolean {
  return typeof claimedAt === 'number' && Number.isFinite(claimedAt) && now - claimedAt >= 0 && now - claimedAt < MUX_CLAIM_TTL_MS
}

/**
 * A VIDEO YOUTUBE'S BOT CHECK HAS JUST REFUSED IS LEFT TO THE ALARM FOR A WHILE (2026-12-25).
 *
 * WHAT IT STOPS. A refusal takes 2 s and frees the claim, and every render of a card with no bytes starts a
 * mux, so a refused video was asked for again by whoever looked next. Counted with every try refused in 2.3 s,
 * by the time the alarm gives up (test/yt-refused-pause.test.mjs): a converter tab polling /_card for its six
 * and a half minutes cost 40 signed-in tries, 66 once a dispatch could be two (asksAgain above), and 20 with the
 * pause. /_api/v1 asked again every 5 s for five minutes cost 43, then 66, now 16, and docs/API.md tells
 * clients to ask again. /_media 29, 48, 16. The jar is a real account.
 *
 * SO A DISPATCH THE BOT CHECK REFUSED, AND THAT CAME TO NOTHING, PAUSES ITS VIDEO: no request starts a mux for
 * it until the pause ends, and each is answered at once with the card for a video that is not ready. The alarm
 * is not a request. It keeps its schedule, its own refusal starts the pause again, and its success ends it
 * (MuxRunner's deleteAll). While it is muxing, requests join it as they join any other holder.
 *
 * FORTY-FIVE SECONDS, SIZED TO OUTLAST THE ALARM'S FIRST STEP. A paste refused twice is done at about 5 s, and the
 * alarm goes off at 35. A pause of 30 s ended at 34.6, so the next reader started a mux and the alarm started its
 * own a moment later: 8.8% of videos on a link viewed once a second, 1.5% on an open tab (the review's simulation,
 * 2026-12-25). At 45 s, neither. Ten seconds over the step is room for a refusal that came quickly.
 *
 * NO LONGER THAN THAT. 155 s was tried too: it kept requests off until the alarm had had its second turn, which is
 * the cheapest for an account and the slowest for a reader (nine open tabs in ten had their video by 173 s, against
 * 82 at 30 s). Somebody still asking should get a try. What it costs is counted in docs/CREDENTIALS.md, and stays below what every one of
 * those paths cost before.
 *
 * ONLY AFTER A REFUSAL, but whatever the second try then said: a private video met during a wave is refused,
 * asked again and only then called private, which without the pause was two tries for every request (a tab
 * cost 44, against 40 before the second try existed). A dispatch the bot check never touched is asked for again
 * by the next render, as before.
 */
export const MUX_REFUSED_PAUSE_MS = MUX_FIRST_ATTEMPT_MS + 10_000

/**
 * WHAT A REQUEST THAT WANTS TO MUX IS TOLD, for MuxRunner.claim and the Node adapter's copy of it. `true`:
 * the mux is yours. `false`: somebody is running it, wait for their bytes. `'paused'`: nobody is running it
 * and nobody should start, so answer now.
 *
 * `'paused'` IS TRUTHY ON PURPOSE: during a deploy an isolate on the old code can ask an object on the new
 * one, and it then does what it always did.
 *
 * `alarmRunning` counts only for a video that has been refused. It is there so a paused reader waits for a
 * mux that really is running; for any other video a request beside the alarm behaves as it did.
 */
export function claimAnswer(
  s: { claimedAt: unknown; refusedAt: unknown; alarmRunning: boolean }, now: number,
): boolean | 'paused' {
  if (claimIsLive(s.claimedAt, now)) return false
  if (typeof s.refusedAt !== 'number' || !Number.isFinite(s.refusedAt)) return true
  if (s.alarmRunning) return false
  const age = now - s.refusedAt
  return age >= 0 && age < MUX_REFUSED_PAUSE_MS ? 'paused' : true
}

/**
 * WHO IS ON A VIDEO, for a reader that waits and is not asking to mux (muxStanding in worker.ts): `busy`,
 * somebody is making it; `paused`, nobody is and nobody may start; `free`, nobody is; `lapsed`, NOBODY CAN SAY.
 *
 * Not simply what a claim would be told, in two places. Beside the alarm a claim is still granted for a video that
 * was never refused, and yet the alarm is making it. And a claim LAPSES after MUX_CLAIM_TTL_MS whether or not its
 * mux is done: a reader who stays connected keeps one going for as long as it takes. Called `free` or `paused`,
 * that sent waiting readers away from a download that was fine (a Bluesky video at 45 s, with the 503 at 40.6 s).
 * Only a release says that a mux is over, so until one comes a lapsed claim ends nobody's wait, and each runs to
 * its own budget, as it did before anybody asked.
 *
 * NOT FOR EVER: a request that was cut never releases. Past the longest any mux can run, the claim is a leftover.
 */
export type MuxStanding = 'busy' | 'lapsed' | 'paused' | 'free'
export function standingOf(
  s: { claimedAt: unknown; refusedAt: unknown; alarmRunning: boolean }, now: number,
): MuxStanding {
  if (s.alarmRunning || claimIsLive(s.claimedAt, now)) return 'busy'
  if (typeof s.claimedAt === 'number' && now - s.claimedAt >= 0 && now - s.claimedAt < MUX_PAGE_WALL_MS) return 'lapsed'
  return claimAnswer(s, now) === 'paused' ? 'paused' : 'free'
}

/**
 * A VIDEO THE ALARM GAVE UP ON, and how long that verdict holds.
 *
 * THE DEFECT, measured 2026-11-24 on yt:zp8_bKhhnlw. Every attempt answered `mux failed` (HTTP 502 from
 * the container) for over 25 minutes, and the API kept saying `muxing: true` the whole time. The alarm
 * did give up, after MUX_RETRY_MS ran out, but it then deleted everything it knew (`deleteAll`), so the
 * next render armed a fresh job and the card went back to "still muxing". Nothing ever said no. The
 * same container command, run from a residential connection with the same yt-dlp, ffmpeg and Deno,
 * downloaded the video fine. So the failure was in production's path to YouTube, not in the argv.
 *
 * SO A GIVE-UP NOW LEAVES A MARK: an empty R2 object at muxFailKey(key, RESOLVER_GENERATION). R2 stamps `uploaded` on it,
 * which is the timestamp, so no metadata has to round-trip. While it is fresh, every dispatch site
 * skips the container (muxClaimed, scheduleMux), and settleMux draws the poster with MUX_GAVE_UP_NOTE
 * as a FINAL answer: `muxing: false`, and the card may cache for RESP_TTL.
 *
 * SIX HOURS, AND NOT FOREVER, because what failed was measured as a RATE rather than a block: about
 * 40-50% of Cloudflare-egress YouTube requests are refused (container/Dockerfile). A permanent verdict
 * would write off a video that a later attempt could serve. After the window the mark is ignored, and
 * the next paste gets the whole retry schedule again. It has to be well over RESP_TTL (900 s), or a
 * cached give-up card would outlive the verdict it was drawn from. It is about nine of the alarm's
 * ~41-minute schedules, so a video that never works costs at most four attempts a day instead of an
 * unbounded loop on a four-slot pool.
 *
 * A MARK WITH NO `uploaded` COUNTS AS NO MARK. Refusing to mux on a timestamp we cannot read would be
 * the unbounded direction (a video blocked forever), while ignoring it costs one more attempt.
 */
export const MUX_GIVE_UP_WINDOW_MS = 6 * 60 * 60 * 1000
export const muxFailKey = (key: string, generation: string): string => `muxfail/${generation}/${key}`
export function gaveUpIsFresh(uploaded: unknown, now: number): boolean {
  const at = uploaded instanceof Date ? uploaded.getTime() : NaN
  return Number.isFinite(at) && now - at >= 0 && now - at < MUX_GIVE_UP_WINDOW_MS
}

/**
 * The card's line for a video the alarm gave up on. It names no cause, because none is known: the
 * container's stderr is suppressed (it can carry the source url) and the Worker sees only the 502.
 * Listed in translate.ts CARD_NOTES so the translator never reads it as the author's words.
 */
export const MUX_GAVE_UP_NOTE = "⚠️ The video couldn't be loaded here. Open the original to watch it."
