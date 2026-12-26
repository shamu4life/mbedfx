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
 * WHAT IT COSTS: one read of one account per pool per probe, so four a day per pool, which is one account
 * four times a day when the pool holds one. YouTube is the exception on a bad day: it tries up to three
 * videos and stops at the first that plays (YT_TARGETS), so a healthy probe is still one extract. Against X's 3 a minute and 20 an hour per isolate,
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
 *             jarred extract that selected a format for one of YT_TARGETS still rated 18 (ytVerdict).
 *   dead      the platform said the session is gone (X: code 32, 64 or 326, or a login redirect;
 *             Instagram: a login, checkpoint or suspension redirect, login_required, challenge_required).
 *             Re-export the cookies, or replace the account.
 *   withheld  the account works and the platform kept the item from it anyway, for the account's own
 *             reasons. X: an `Nsfw…` reason other than NsfwLoggedOut, or its age tombstone again (birth
 *             date, sensitive-media setting). Instagram: the reel came back without its video (an account
 *             too young for the wall, most likely; unmeasured, it is yt-dlp's reading of the shape).
 *   walled    YouTube only: the jarred extract selected no format for any of YT_TARGETS still rated 18,
 *             while a cookie-free extract of an ordinary video, asked straight after, did (ytVerdict). A dead jar and a live account YouTube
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
    // The first of YT_TARGETS, which the probe tries in order; `path` and `ref` name it because a row has one
    // path. Which target answered is recorded per probe (`probedPath` in /_health).
    platform: 'yt', name: 'yt-pool', secret: 'YT_ACCOUNTS', path: '/d3rpxWI00w4',
    ref: { p: 'yt', id: 'd3rpxWI00w4' },
    measured: 'three 18+ videos the pool\'s jar played on production on 2026-12-05 and 2026-12-06 (YT_TARGETS)',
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
 * THE YOUTUBE PROBE'S ITEMS, tried IN ORDER until one selects a format, because one video cannot judge the
 * account.
 *
 * MEASURED ON PRODUCTION, 2026-12-06. The first probe after the deploy (00:30Z) read G0sORVBL4kM, the video
 * the age gate was first measured on, and its jar selected nothing: `walled`. Minutes later the same pool's
 * jar opened ZQsK9WzDiuM and p7FCgw_GlWc (organic /_api/v1 extracts at 00:32Z; their R2 meta records say
 * ageLimit 18, jarred, formatSelected true), and d3rpxWI00w4 at 23:02Z the evening before. G0sORVBL4kM had
 * been jar-playable on 2026-11-30 and now walls the same account, as 2bJjWLEmvp8, fLBJwGZ8ahA and
 * Z-GRlWPWRfE do. So YouTube walls SOME 18+ videos for a logged-in account, per video, and which ones changes
 * over time. One fixed item can wall a working account, and that `walled` was false.
 *
 * SO THE ACCOUNT PASSES if any of these selects a format, and is `walled` only when every one that is still
 * rated 18 selected nothing AND the cookie-free control worked (ytVerdict). Three because a per-video wall
 * hitting all three at once while the account works is much less likely than one, and because more would
 * stretch the probe's budget on the failing path. The cost, all sequential in one place under the meta cap:
 * one jarred `-J` when the first plays, which is the usual case; at most three jarred plus the control when
 * none does. d3rpxWI00w4 goes first because it has played the longest.
 *
 * THEY ROT, like every fixed item here. One that YouTube starts walling for this account only costs an extra
 * `-J` per probe while another plays; one that loses its rating is skipped. Replace any that does, with the
 * date it was measured.
 */
export const YT_TARGETS: readonly Extract<PostRef, { p: 'yt' }>[] = [
  { p: 'yt', id: 'd3rpxWI00w4' },
  { p: 'yt', id: 'ZQsK9WzDiuM' },
  { p: 'yt', id: 'p7FCgw_GlWc' },
]

/**
 * THE YOUTUBE PROBE'S CONTROL: "Me at the zoo", the smoke check's own yt row (src/smoke.ts), asked
 * cookie-free and only when the jarred extract selected nothing.
 *
 * WHY A CONTROL. `_meta_page` (container/server.py) runs `-J` with --ignore-no-formats-error, so anything
 * that stops YouTube extraction in the container (a bot check on Cloudflare's egress, a player-JS change, a
 * stale yt-dlp) also answers `format_selected: false`, which on its own reads as a dead jar. Without the
 * control a broken container would open an issue telling the owner to swap the cookies and bump
 * META_GENERATION, which fixes nothing. An ordinary video extracted with no jar after the targets separates the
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
 * X_LOGIN_MS and IG_LOGIN_MS (2.5 s); this bound is for the YouTube one, container `-J` calls with no
 * deadline of their own. Healthy, that is one call. Walled, it is four (three YT_TARGETS and the control),
 * and a warm `-J` measured 2.3 to 6.7 s (2026-07-26), so about 27 s at the slow end. The first one usually finds the
 * container asleep, which adds about 1.5 s (the slowest of 14 wakes measured 2026-12-26 took 6.5 s). 60 s is margin
 * over that, not a measurement. Over it the verdict is `unknown`, never `walled`, and the calls are left to finish
 * (probePools in worker.ts).
 */
export const POOL_PROBE_BUDGET_MS = 60_000

/**
 * One probe's result. `path` is the item that answered, when the probe has several to try (YT_TARGETS) and one
 * played; `/_health` shows it as `probedPath`. Absent otherwise.
 */
export type PoolResult = { platform: CredentialPlatform; name: string; verdict: PoolVerdict; ms: number; path?: string }

/** Every item path a probe can name, so a stored `path` read back from R2 is checked against it (health.ts). */
export const POOL_ITEM_PATHS: ReadonlySet<string> = new Set([
  ...POOL_PROBES.map(p => p.path), ...YT_TARGETS.map(r => `/${r.id}`),
])

/**
 * `blob4` ON A LOGGED-IN READ THE PROBE MADE, and on nothing else (count() in analytics.ts). The probe's
 * reads count under their usual `login_*` outcomes, because they are real reads that spend the account and
 * meet the same ceilings; this word is what tells them from a reader's in docs/METRICS.md's pool recipe. A
 * fixed word, like every blob there: no post, no account. A reader's rows have no fourth blob, which
 * Analytics Engine reads back as ''. The `stage_times` row uses blob4 for its route, and the `translate*`
 * rows for the render that asked; both are told apart by their own blob2.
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

/**
 * ONE YOUTUBE ITEM'S ANSWER, from the record resolveYouTubeMetaFromContainer built (worker.ts): `jarred` says
 * a jar went out on the call, `formatSelected` what the extract made of it. Pure.
 *   ok       a jar went out, the video is still rated 18, and a format was selected.
 *   walled   the same, and nothing was selected.
 *   unrated  the video is NO LONGER RATED 18. It proves nothing about a jar, since every extract selects a
 *            format for it, jar or not; left in, a target that lost its rating would turn the row green
 *            forever. Skipped.
 *   nojar    no jar went out: the pool entry picked had no `cookies`.
 *   unknown  no record (the container unreachable, a non-200, no usable date), or no `formatSelected` (an
 *            image older than the field).
 */
export type YtItem = 'ok' | 'walled' | 'unrated' | 'nojar' | 'unknown'
export function ytItem(rec: YtRecord | null): YtItem {
  if (!rec) return 'unknown'
  if (rec.jarred !== true) return 'nojar'
  if (!(typeof rec.ageLimit === 'number' && rec.ageLimit >= 18)) return 'unrated'
  if (rec.formatSelected === true) return 'ok'
  if (rec.formatSelected === false) return 'walled'
  return 'unknown'
}

/** Ask the control? Only when every target still rated 18 selected nothing, and at least one is. */
export const ytNeedsControl = (recs: readonly (YtRecord | null)[]): boolean => {
  const items = recs.map(ytItem)
  return items.includes('walled') && items.every(v => v === 'walled' || v === 'unrated')
}

/**
 * THE YOUTUBE PROBE AS A VERDICT, from its targets' records in YT_TARGETS order (the probe stops at the first
 * that plays) and the cookie-free control's, asked only when ytNeedsControl. Pure.
 *   - Any target that played is `ok`: the account works, whatever the others did (YT_TARGETS says why).
 *   - Otherwise a jarless call is `nojar`, and any target that could not be judged is `unknown`.
 *   - Every target unrated is `unknown`: nothing was left to ask.
 *   - Every rated target walled is `walled` only when the control selected a format; with the control failing
 *     too, extraction itself is down and the probe says `unknown` (YT_CONTROL_REF has the reason).
 */
export function ytVerdict(recs: readonly (YtRecord | null)[], control: { formatSelected?: boolean } | null = null): PoolVerdict {
  const items = recs.map(ytItem)
  if (items.includes('ok')) return 'ok'
  if (items.includes('nojar')) return 'nojar'
  if (items.includes('unknown') || !items.includes('walled')) return 'unknown'
  return control?.formatSelected === true ? 'walled' : 'unknown'
}
