import { accountPool, type CredentialEnv, type CredentialPlatform } from './credentials.ts'
import type { Post, PostRef } from './types.ts'

/**
 * THE ACCOUNT-POOL PROBE: does each logged-in account still work? The owner asked on 2026-12-05 for
 * "an automated check like some of the others to show when [the logged-in accounts] meet their end".
 *
 * WHY THE SMOKE CHECK CANNOT SAY IT. Every row in src/smoke.ts renders an ordinary post, which no account
 * is ever spent on, so a dead account leaves all seventeen rows green. The only trace it leaves is a
 * counter (`login_dead`, docs/METRICS.md) that nobody reads unprompted, which is how Instagram's
 * account sat checkpointed for days: `ig`/`login_dead` was counted daily from late November and nothing
 * said so. The yt account is worse off, because the jarred extract counts nothing at all.
 *
 * WHAT A PROBE IS: ONE forced logged-in read of a fixed item that is age-gated on that platform, made by
 * the same functions a reader's paste goes through (xLoginOnce, igLoginOnce and the yt container `-J` in
 * worker.ts), from the scheduled run, at most once every POOL_PROBE_EVERY_MS per pool. The run CLAIMS a
 * pool in the week's record before it spends the account (claimDue, src/health.ts), so a write that keeps
 * failing stops the probes instead of repeating them every tick. "Forced" means it
 * skips the per-post memo, the in-flight join and the post-cache marker, which would otherwise answer
 * from a read made up to 15 minutes ago or decline to read at all. It does NOT skip the bench or the
 * spend ceilings: an account this isolate has benched is reported as `benched` without being shown to the
 * platform again, and a full ceiling as `capped`. Those are the two protections that keep a throwaway
 * from being burned faster, and a monitor has no better claim on the account than a reader does.
 *
 * WHAT IT COSTS: one read of one account per pool per probe, so at most four a day per pool, which is one
 * account four times a day when the pool holds one. Against X's 3 a minute and 20 an hour per isolate,
 * and about 50 gated tweets a day of organic traffic, that is noise. One read per probe also means a pool
 * of two accounts has one of them checked per probe (X and Instagram take turns, YouTube picks at
 * random), so one dead account in a pool of two shows as about half the probes failing rather than as an
 * unbroken streak. health-lib.mjs reads the last two days' rate for that case.
 *
 * WHAT IT PUBLISHES: a verdict word per probe in `/_health`, the time, and the counts. Never a cookie,
 * never an account's label (labels are the operator's nicknames and may name the account), never which
 * account of the pool was read. `/_health` is public, and a row exists only while that pool's secret
 * holds an account, so the rows do say which pools are loaded and whether they work. The owner asked for
 * exactly that; it is stated here because CLAUDE.md cites the same disclosure (through `pool_unused`) as
 * a reason not to publish a scrape endpoint.
 */

/**
 * THE VERDICTS, and the line between them that matters most: CONCLUSIVE (the platform told us something
 * about the ACCOUNT) and INCONCLUSIVE (it told us nothing, or we did not ask). A platform hiccup must not
 * read as a dead account, so the inconclusive ones neither fail nor pass a probe in the week's record
 * (src/health.ts): they leave the failure streak where it was and are counted on their own.
 *
 *   ok        the account drew the gated item: X and Instagram, a card carrying a video; YouTube, a
 *             jarred extract that selected a format for a video still rated 18 (ytVerdict).
 *   dead      the platform said the session is gone (X: code 32, 64 or 326, or a login redirect;
 *             Instagram: a login, checkpoint or suspension redirect, login_required, challenge_required).
 *             Re-export the cookies, or replace the account.
 *   withheld  the account works and the platform kept the item from it anyway, for the account's own
 *             reasons. X: an `Nsfw…` reason other than NsfwLoggedOut, or its age tombstone again (birth
 *             date, sensitive-media setting). Instagram: the reel came back without its video (an account
 *             too young for the wall, most likely; unmeasured, it is yt-dlp's reading of the shape).
 *   walled    YouTube only: the jarred extract selected no format while a cookie-free extract of an
 *             ordinary video, asked straight after, did (ytVerdict). A dead jar and a live account YouTube
 *             will not show the video to look the same from here (docs/CREDENTIALS.md, "Dead jars"), and
 *             both are fixed by putting a working, age-confirmed account's cookies in YT_ACCOUNTS.
 *   nojar     the secret holds an entry the read cannot use: no X entry with a header-safe auth_token and
 *             ct0, no Instagram jar with a sessionid, a YouTube entry with no `cookies`. Fix the secret.
 *   unknown   INCONCLUSIVE. Not the account's fault, or not provably: a timeout, a 429, an HTML page
 *             where JSON belongs, the container unreachable or failing, an image too old to say
 *             `format_selected`, a card that came back without the video (the item lost its media), X's
 *             NsfwLoggedOut (X did not take the session as signed in, and named no bad token), a YouTube
 *             video no longer rated 18, or a jar that selected nothing while the control failed too.
 *   capped    INCONCLUSIVE. The isolate's spend ceiling was full, so no read was made.
 *   benched   INCONCLUSIVE. Every account was benched in this isolate by an earlier read (dead, withheld,
 *             or resting after a rate limit), so no read was made. The earlier read was counted then.
 */
export type PoolVerdict = 'ok' | 'dead' | 'withheld' | 'walled' | 'nojar' | 'unknown' | 'capped' | 'benched'

const INCONCLUSIVE: ReadonlySet<PoolVerdict> = new Set<PoolVerdict>(['unknown', 'capped', 'benched'])
/** True when the verdict says something about the account, either way. */
export const conclusive = (v: PoolVerdict): boolean => !INCONCLUSIVE.has(v)

/**
 * WHAT A LOGGED-IN READ CAME TO, as xLoginOnce and igLoginOnce in worker.ts report it beside the card.
 * One per `login_*` outcome they count, plus `marker` (a post-cache marker said this post was read in the
 * last 15 minutes, so nothing was made or counted). `benched` on Instagram is not counted, as before.
 */
export type LoginKind =
  | 'card' | 'dead' | 'withheld' | 'miss' | 'capped' | 'late' | 'nojar' | 'benched' | 'marker'
  // X's NsfwLoggedOut: counted `login_withheld` and benched like any `Nsfw…` reason (twitterLoggedInRead),
  // so a reader's paste is handled exactly as before, but kept apart here because it is not about the
  // account's settings: X answered as if no session had been sent. Not called dead either, because X named
  // no bad token (twitterSessionDead). The probe reads it as `unknown`.
  | 'loggedout'

/**
 * ONE PROBE ROW: which pool, the item it reads, and where that item was last seen working.
 *
 * THE ITEMS ARE FIXED ON PURPOSE, for the reason SMOKE_CHECKS' posts are: a check that reads whatever
 * was pasted last cannot tell "the account died" from "that post was odd". Each is age-gated on its
 * platform, so a cookie-free read cannot pass it, and each carries a video, so `ok` can be asserted on the
 * video rather than on a card coming back at all. They rot the way smoke rows do. A deleted item reads as
 * `unknown`, never as a dead account, and health-lib.mjs opens an issue when a whole week of probes was
 * inconclusive, so a rotted item is loud rather than silent.
 */
export type PoolProbe = {
  platform: CredentialPlatform
  /** The `/_health` row and the issue key. Unique, and never a SmokeCheck name. */
  name: string
  /** The secret an operator fixes, named in the issue. */
  secret: 'X_ACCOUNTS' | 'YT_ACCOUNTS' | 'IG_ACCOUNTS'
  /** The item as this service's own path, for `/_health`. test/pool-health.test.mjs routes it to `ref`. */
  path: string
  ref: PostRef
  /** Where the item was last measured, and by what. */
  measured: string
}

export const POOL_PROBES: readonly PoolProbe[] = [
  {
    platform: 'x', name: 'x-pool', secret: 'X_ACCOUNTS', path: '/i/status/2081088993219710978',
    ref: { p: 'x', id: '2081088993219710978' },
    // The owner's pick, 2026-12-05: X's guest answer calls it age-restricted, it has a video, and
    // production has counted x/login_recovered on it since 2026-11-30.
    measured: 'age-gated with a video; drawn logged in on production since 2026-11-30',
  },
  {
    platform: 'yt', name: 'yt-pool', secret: 'YT_ACCOUNTS', path: '/G0sORVBL4kM',
    ref: { p: 'yt', id: 'G0sORVBL4kM' },
    // The video the age gate was measured on from the start (age_limit 18, embedding disabled, formats:
    // 0 cookie-free, 2026-07-30). Its jarred record said formatSelected: true on 2026-11-30.
    measured: 'age_limit 18, formats: 0 cookie-free since 2026-07-30; jarred formatSelected: true on 2026-11-30',
  },
  {
    platform: 'ig', name: 'ig-pool', secret: 'IG_ACCOUNTS', path: '/reel/DfCz_wfx2zp/',
    // kind 'p', not 'reel': the router reads /reel/{code} as the same post (route() in router.ts), and the
    // probe reads exactly what a reader's paste of the path reads.
    ref: { p: 'ig', kind: 'p', code: 'DfCz_wfx2zp' },
    // The owner's pick, 2026-12-05: oEmbed calls this reel age-restricted. NEVER DRAWN LOGGED IN from
    // production, because IG_ACCOUNTS's only account was checkpointed before it could be, so an `ok` on
    // this row has not been seen yet. That is said here rather than a date invented to fill the field.
    measured: 'oEmbed calls it age-restricted (2026-12-05); not yet drawn logged in from production',
  },
]

/**
 * THE YOUTUBE PROBE'S CONTROL: "Me at the zoo", the smoke check's own yt row (src/smoke.ts), asked
 * cookie-free and only when the jarred extract selected nothing.
 *
 * WHY A CONTROL. `_meta_page` (container/server.py) runs `-J` with --ignore-no-formats-error, so anything
 * that stops YouTube extraction in the container (a bot check on Cloudflare's egress, a player-JS change, a
 * stale yt-dlp) also answers `format_selected: false`, which on its own reads as a dead jar. Without the
 * control a broken container would open an issue telling the owner to swap the cookies and bump
 * META_GENERATION, which fixes nothing. An ordinary video extracted with no jar a moment later separates the
 * two: if it selects a format, extraction works and the jar is the problem (`walled`); if it does not, the
 * probe learned nothing about the account (`unknown`). Chosen over holding the issue in the report while
 * `/_clients` is red, because `/_clients` is asked twice a week and the probe four times a day, and it is
 * the probe's own moment that matters. The cost is one cookie-free `-J` on a walled probe, and no account.
 */
export const YT_CONTROL_REF: Extract<PostRef, { p: 'yt' }> = { p: 'yt', id: 'jNQXAC9IVRw' }

/**
 * HOW OFTEN: six hours, the owner's number. A dead account shows in `/_health` within six hours and one
 * account is read four times a day. Counted between SCHEDULED TIMES (the tick that probed is stored, and
 * the next tick compares its clock with it), so it lands on every twelfth half-hourly tick exactly.
 */
export const POOL_PROBE_EVERY_MS = 6 * 3_600_000

/**
 * THE PROBE'S BUDGET, one number for all three, and they run side by side, so the scheduled run grows by
 * this at most (outage-smoke's ceiling test adds it). The X and Instagram reads stop themselves at
 * X_LOGIN_MS and IG_LOGIN_MS (2.5 s); this bound is for the YouTube one, a container `-J` with no
 * deadline of its own. Warm, that extract measured 2.3 to 6.7 s (2026-07-26), and cold muxes, which add
 * a download, measured 8 to 15 s (2026-11-24). A cold boot plus an extract has not been measured, so 30 s
 * is margin over both rather than a measurement. Over it the verdict is `unknown`.
 */
export const POOL_PROBE_BUDGET_MS = 30_000

export type PoolResult = { platform: CredentialPlatform; name: string; verdict: PoolVerdict; ms: number }

/**
 * `blob4` ON A LOGGED-IN READ THE PROBE MADE, and on nothing else (count() in analytics.ts). The probe's
 * reads count under their usual `login_*` outcomes, because they are real reads that spend the account and
 * meet the same ceilings; this word is what tells them from a reader's in docs/METRICS.md's pool recipe. A
 * fixed word, like every blob there: no post, no account. A reader's rows have no fourth blob, which
 * Analytics Engine reads back as ''. The `stage_times` row uses blob4 for its route and is told apart by its
 * own blob2.
 *
 * DEFINED HERE AND NOT IN analytics.ts, because test/pipeline.test.mjs refuses the substring that ends this
 * word in worker.ts and analytics.ts: it is the hazard-scoped guard against a debug egress endpoint
 * returning under that name. This word mounts nothing and fetches nothing, and keeping it out of the two
 * scanned files keeps that guard as strict as it was.
 */
export type ProbeMark = 'pool_probe'
export const POOL_PROBE_MARK: ProbeMark = 'pool_probe'

/**
 * THE POOLS THAT GET A ROW: those whose secret (or an overflow) holds an account (accountPool, the same
 * parse every read uses). A deployment with no pools sees no row and no probe, so a self-hoster without
 * accounts gets exactly the `/_health` it had, and no alarm about accounts it never had.
 *
 * YOUTUBE ALSO NEEDS THE CONTAINER. Its jar is spent only by a container extract, so on a deployment
 * without MEDIA_RESOLVER (wrangler.free.jsonc) a YT_ACCOUNTS secret is spent by nothing, and a row would
 * report `unknown` forever and then open a "can't tell" issue about a probe that could never run.
 */
export const poolsSet = (env: CredentialEnv & { MEDIA_RESOLVER?: unknown }): PoolProbe[] =>
  POOL_PROBES.filter(p => accountPool(env, p.platform).length > 0 && (p.platform !== 'yt' || !!env.MEDIA_RESOLVER))

/**
 * WHICH OF `set` ARE DUE at `now` (the tick's scheduled time), given when each was last probed or claimed
 * (name -> ISO time, from the week's record).
 * Never probed is due. A time that does not parse, or is in the future, is due too: the record is ours,
 * so either is corruption, and the probe that follows writes a good time back. Pure.
 */
export function poolsDue(lastProbe: Record<string, string>, now: number, set: readonly PoolProbe[]): PoolProbe[] {
  return set.filter(p => {
    const at = Date.parse(lastProbe[p.name] ?? '')
    return !(at <= now && now - at < POOL_PROBE_EVERY_MS)
  })
}

const hasVideo = (post: Post | null): boolean =>
  !!post && Array.isArray(post.media) && post.media.some(m => m?.kind === 'video')

/**
 * AN X OR INSTAGRAM READ AS A VERDICT. Pure.
 *
 * `ok` NEEDS THE VIDEO, not just a card, because both items carry one and a card can come back without
 * it: X draws a gated tweet with no media of its own as a card (twitterLoggedInRead), and either
 * platform could drop the media from a post. That is the item changing, not the account, so it is
 * `unknown`. `miss`, `late` and `marker` are `unknown` too; the probe passes no cache and a full budget,
 * so the last two are not expected at all. So is `loggedout` (LoginKind): X's NsfwLoggedOut names neither a
 * dead session nor the account's settings.
 */
export function loginVerdict(read: { kind: LoginKind; post: Post | null }): PoolVerdict {
  switch (read.kind) {
    case 'card': return hasVideo(read.post) ? 'ok' : 'unknown'
    case 'dead': return 'dead'
    case 'withheld': return 'withheld'
    case 'nojar': return 'nojar'
    case 'capped': return 'capped'
    case 'benched': return 'benched'
    default: return 'unknown'
  }
}

type YtRecord = { jarred?: true; formatSelected?: boolean; ageLimit?: number }

/** Does this jarred answer need the control before it can be called anything? Only a jar that selected nothing. */
export const ytNeedsControl = (rec: YtRecord | null): boolean =>
  !!rec && rec.jarred === true && typeof rec.ageLimit === 'number' && rec.ageLimit >= 18 && rec.formatSelected === false

/**
 * THE YOUTUBE JARRED EXTRACT AS A VERDICT, from the record resolveYouTubeMetaFromContainer built (worker.ts):
 * `jarred` says a jar went out on the call, `formatSelected` what the extract made of it, and `control` is
 * the cookie-free extract of YT_CONTROL_REF, asked only when ytNeedsControl. Pure.
 *
 *   - No record (the container unreachable, a non-200, no usable date) is `unknown`.
 *   - No jar on a pool that has accounts is `nojar`: the entry picked had no `cookies`.
 *   - A video NO LONGER RATED 18 is `unknown`, whatever was selected. The probe's whole claim is that the
 *     jar opens an age-gated video; if G0sORVBL4kM loses its rating, every extract selects a format, jar or
 *     not, and the row would go green and stay green while proving nothing about the account.
 *   - A selection is `ok`.
 *   - Nothing selected is `walled` only when the control selected a format; with the control failing too,
 *     extraction itself is down and the probe says `unknown` (YT_CONTROL_REF has the reason).
 *   - No `formatSelected` (an image older than the field) is `unknown`.
 */
export function ytVerdict(rec: YtRecord | null, control: { formatSelected?: boolean } | null = null): PoolVerdict {
  if (!rec) return 'unknown'
  if (rec.jarred !== true) return 'nojar'
  if (!(typeof rec.ageLimit === 'number' && rec.ageLimit >= 18)) return 'unknown'
  if (rec.formatSelected === true) return 'ok'
  if (rec.formatSelected === false) return control?.formatSelected === true ? 'walled' : 'unknown'
  return 'unknown'
}
