import { SMOKE_CHECKS, type SmokeResult, type SmokeVerdict } from './smoke.ts'
import { conclusive, poolsDue, POOL_ITEM_PATHS, POOL_PROBES, type PoolProbe, type PoolResult, type PoolVerdict } from './poolprobe.ts'

/**
 * THE SCHEDULED CHECK'S MEMORY, and the reason it needs one.
 *
 * The half-hourly smoke run (src/smoke.ts, `scheduled()` in worker.ts) has counted its verdicts into
 * Analytics Engine since 2026-08-12, and nothing ever read them unprompted. When somebody finally did,
 * on 2026-10-14, the counters said TikTok had failed on essentially every tick since 2026-10-06 and
 * Instagram on about half, while a run of `/_smoke` from a residential connection that morning passed
 * all seventeen checks. Two facts followed: a break could sit for a week with nobody told, and a single
 * run at report time can be green in the middle of a red week.
 *
 * So each scheduled run is folded into one small R2 object, and `/_health` publishes it. The owner chose
 * this over handing GitHub a read-only Cloudflare token for Analytics Engine (2026-10-14): the record
 * lives where the check runs, and no credential leaves Cloudflare. .github/workflows/health-check.yml
 * reads it twice a week and files issues.
 *
 * WHAT IT HOLDS: per UTC day, per check name, ok/fail counts, the verdicts, and the Cloudflare location
 * (colo) each run came from; per check, the last verdict and how many runs in a row have failed. No url
 * a reader sent, no ip, no user agent: the check names and paths are constants, which is the same
 * boundary src/smoke.ts draws for its counters.
 *
 * ONE WRITER. Only the scheduled run records. `/_smoke` is public and takes no input, so letting it
 * write would let anybody skew the week, and a single writer every thirty minutes needs no locking for a
 * read-modify-write of a few kilobytes.
 */

/** The R2 key, in the media bucket beside the mux files: one object, rewritten by every scheduled run. */
export const HEALTH_KEY = 'health/smoke.json'

/** Whole UTC days kept: the seven a report reads, plus the one being written. */
export const HEALTH_DAYS = 8

type Counts = { ok: number; fail: number }
/** A smoke check's verdict or an account-pool probe's (src/poolprobe.ts). `ok` is both. */
export type HealthVerdict = SmokeVerdict | PoolVerdict
type CheckDay = Counts & { verdicts: Partial<Record<HealthVerdict, number>>; colos: Record<string, Counts> }

export type HealthRecord = {
  v: 1
  /** When the last scheduled run started, ISO 8601. */
  updated: string
  /** The Cloudflare location that run executed in, when it could be read. */
  colo: string | null
  /** 'YYYY-MM-DD' (UTC) -> check name -> that day's counts. */
  days: Record<string, Record<string, CheckDay>>
  /**
   * Check name -> its latest verdict and how many runs in a row have failed (0 after a pass). For a pool
   * row, its latest CONCLUSIVE verdict: an inconclusive probe leaves this entry, streak included, as it was.
   */
  last: Record<string, { at: string; verdict: HealthVerdict; streak: number; colo: string | null }>
  /**
   * Pool row name -> its latest probe of any verdict, conclusive or not. Its `at` is what the six-hour
   * cadence counts from (poolsDue), so a probe that keeps answering 429 is still made only every six
   * hours rather than on every tick. Absent on records written before the pool rows existed.
   */
  probed?: Record<string, { at: string; verdict: PoolVerdict; path?: string }>
}

/**
 * EVERY SmokeVerdict AND PoolVerdict, and a type error when smoke.ts or poolprobe.ts gains one that is not
 * listed here. readRecord drops
 * a `last` entry whose verdict it does not know, so a missing one would pin that check's streak at 1 on
 * every read and silently disable its streak alarm (review of PR #105, 2026-10-14). The same shape as
 * the parseRefKey allowlist in CLAUDE.md, closed by the compiler this time instead of by memory.
 */
const VERDICT_SET = {
  ok: true, 'failure-card': true, 'no-card': true, 'no-video': true, threw: true, timeout: true,
  // The account-pool probe's (src/poolprobe.ts), under the same rule: a pool verdict missing here would
  // drop its row's `last` on every read, and the pool's streak could never reach the report's line.
  dead: true, withheld: true, walled: true, nojar: true, unknown: true, capped: true, benched: true,
} satisfies Record<HealthVerdict, true>
const VERDICTS = Object.keys(VERDICT_SET) as HealthVerdict[]
/** The same closure for the verdicts a probe can give, which `probed` and the pool rows are read against. */
const POOL_VERDICT_SET = {
  ok: true, dead: true, withheld: true, walled: true, nojar: true, unknown: true, capped: true, benched: true,
} satisfies Record<PoolVerdict, true>
const POOL_VERDICTS = new Set<string>(Object.keys(POOL_VERDICT_SET))
const POOL_NAMES = new Set(POOL_PROBES.map(p => p.name))
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
const COLO = /^[A-Z]{3}$/

/**
 * The stored object, re-validated. It comes back out of a bucket, so it is read the way worker.ts reads
 * a cached Post: anything that is not the expected shape is dropped rather than trusted, and a record
 * that is not one at all starts the week over instead of throwing inside a scheduled run.
 */
function readRecord(raw: unknown): HealthRecord | null {
  if (!isObj(raw) || raw.v !== 1 || !isObj(raw.days) || !isObj(raw.last)) return null
  const days: HealthRecord['days'] = {}
  for (const [day, names] of Object.entries(raw.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isObj(names)) continue
    const out: Record<string, CheckDay> = {}
    for (const [name, c] of Object.entries(names)) {
      if (!isObj(c)) continue
      const verdicts: CheckDay['verdicts'] = {}
      if (isObj(c.verdicts)) for (const v of VERDICTS) if (count(c.verdicts[v])) verdicts[v] = count(c.verdicts[v])
      const colos: CheckDay['colos'] = {}
      if (isObj(c.colos)) {
        for (const [k, cc] of Object.entries(c.colos)) if (COLO.test(k) && isObj(cc)) colos[k] = { ok: count(cc.ok), fail: count(cc.fail) }
      }
      out[name] = { ok: count(c.ok), fail: count(c.fail), verdicts, colos }
    }
    days[day] = out
  }
  const last: HealthRecord['last'] = {}
  for (const [name, l] of Object.entries(raw.last)) {
    if (!isObj(l) || typeof l.at !== 'string' || !VERDICTS.includes(l.verdict as HealthVerdict)) continue
    last[name] = {
      at: l.at, verdict: l.verdict as HealthVerdict, streak: count(l.streak),
      colo: typeof l.colo === 'string' && COLO.test(l.colo) ? l.colo : null,
    }
  }
  // Only the names POOL_PROBES knows, with a verdict a probe can give: this map decides when an account
  // is next spent, so nothing in it is taken on trust.
  const probed: NonNullable<HealthRecord['probed']> = {}
  if (isObj(raw.probed)) {
    for (const [name, p] of Object.entries(raw.probed)) {
      if (!POOL_NAMES.has(name) || !isObj(p) || typeof p.at !== 'string' || !POOL_VERDICTS.has(p.verdict as string)) continue
      // `path`, the item that answered, only when it is one a probe can name (POOL_ITEM_PATHS).
      const path = typeof p.path === 'string' && POOL_ITEM_PATHS.has(p.path) ? p.path : undefined
      probed[name] = { at: p.at, verdict: p.verdict as PoolVerdict, ...(path ? { path } : {}) }
    }
  }
  return {
    v: 1, updated: typeof raw.updated === 'string' ? raw.updated : '',
    colo: typeof raw.colo === 'string' && COLO.test(raw.colo) ? raw.colo : null, days, last,
    // Only when there is one, so a deployment without pools stores the record it always stored.
    ...(Object.keys(probed).length ? { probed } : {}),
  }
}

/**
 * Fold one scheduled run into the record. Pure: the caller does the R2 read and write.
 *
 * `pools` are the account-pool probes this run made (src/poolprobe.ts), none on most ticks. A CONCLUSIVE
 * one is folded exactly like a smoke check. An INCONCLUSIVE one (`unknown`, `capped`, `benched`) is a
 * probe that learned nothing about the account, so it is counted by its verdict and as nothing else: no
 * ok, no fail, no colo, and the streak and `last` stay as they were. Counted as a failure, a run of 429s
 * would report a dead account; counted as a pass, it would reset a dead account's streak and close its
 * issue. Either way `probed` records the attempt, which is what the six-hour cadence counts from.
 */
export function foldSmoke(
  prev: unknown, results: readonly SmokeResult[], at: Date, colo: string | null, pools: readonly PoolResult[] = [],
): HealthRecord {
  const rec = readRecord(prev) ?? { v: 1, updated: '', colo: null, days: {}, last: {} }
  const where = colo && COLO.test(colo) ? colo : null
  const day = at.toISOString().slice(0, 10)
  const today = (rec.days[day] ??= {})
  const rows: ReadonlyArray<{ name: string; verdict: HealthVerdict; decided: boolean }> = [
    ...results.map(r => ({ name: r.name, verdict: r.verdict as HealthVerdict, decided: true })),
    ...pools.map(p => ({ name: p.name, verdict: p.verdict as HealthVerdict, decided: conclusive(p.verdict) })),
  ]
  for (const r of rows) {
    const ok = r.verdict === 'ok'
    const c = (today[r.name] ??= { ok: 0, fail: 0, verdicts: {}, colos: {} })
    c.verdicts[r.verdict] = (c.verdicts[r.verdict] ?? 0) + 1
    if (!r.decided) continue
    c[ok ? 'ok' : 'fail']++
    if (where) {
      const cc = (c.colos[where] ??= { ok: 0, fail: 0 })
      cc[ok ? 'ok' : 'fail']++
    }
    const before = rec.last[r.name]
    rec.last[r.name] = {
      at: at.toISOString(), verdict: r.verdict, colo: where,
      streak: ok ? 0 : (before && before.verdict !== 'ok' ? before.streak : 0) + 1,
    }
  }
  if (pools.length) {
    const probed = (rec.probed ??= {})
    for (const p of pools) probed[p.name] = { at: at.toISOString(), verdict: p.verdict, ...(p.path ? { path: p.path } : {}) }
  }
  // Keep the newest HEALTH_DAYS days. ISO dates sort as strings, so no date arithmetic is needed.
  for (const old of Object.keys(rec.days).sort().slice(0, -HEALTH_DAYS)) delete rec.days[old]
  rec.updated = at.toISOString()
  rec.colo = where
  return rec
}

/**
 * WHAT `/_health` PUBLISHES: the last seven UTC days, today included, summed per check. Facts only; what
 * counts as broken is decided by the reader (.github/scripts/health-lib.mjs), so a threshold can be tuned
 * without a deploy. `checks` follows SMOKE_CHECKS' order and names every row, including one with no runs
 * yet, so a check that silently stopped being run is visible as zero runs rather than as absence.
 */
export function healthSummary(raw: unknown, now: Date, pools: readonly PoolProbe[] = []) {
  const rec = readRecord(raw)
  const days: string[] = []
  for (let i = 6; i >= 0; i--) days.push(new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10))
  const row = ({ name, platform, path }: { name: string; platform: string; path: string }) => {
    let ok = 0
    let fail = 0
    const verdicts: Partial<Record<HealthVerdict, number>> = {}
    const colos: Record<string, Counts> = {}
    const perDay: Array<{ day: string } & Counts> = []
    for (const day of days) {
      const c = rec?.days[day]?.[name]
      perDay.push({ day, ok: c?.ok ?? 0, fail: c?.fail ?? 0 })
      if (!c) continue
      ok += c.ok
      fail += c.fail
      for (const [v, n] of Object.entries(c.verdicts)) verdicts[v as HealthVerdict] = (verdicts[v as HealthVerdict] ?? 0) + (n ?? 0)
      for (const [k, cc] of Object.entries(c.colos)) {
        const t = (colos[k] ??= { ok: 0, fail: 0 })
        t.ok += cc.ok
        t.fail += cc.fail
      }
    }
    const last = rec?.last[name]
    return {
      name, platform, path, runs: ok + fail, ok, fail,
      failRate: ok + fail ? Math.round((fail / (ok + fail)) * 1000) / 1000 : null,
      streak: last?.streak ?? 0, lastVerdict: last?.verdict ?? null, lastAt: last?.at ?? null, lastColo: last?.colo ?? null,
      verdicts, colos, perDay,
    }
  }
  const checks = [
    ...SMOKE_CHECKS.map(row),
    /**
     * THE ACCOUNT-POOL ROWS (src/poolprobe.ts), after the smoke rows and only for the pools whose secret
     * holds an account, so a deployment without pools publishes exactly what it did before. Same fields,
     * read the same way, with three more, because a probe can learn nothing:
     *   - `runs`, `ok`, `fail`, `failRate`, `perDay`, `colos`, `streak`, `lastVerdict` and `lastAt` count
     *     CONCLUSIVE probes only, so `lastVerdict` is what the account last showed and `streak` how many
     *     of those in a row failed.
     *   - `inconclusive` is the week's probes that said nothing about the account (also in `verdicts`),
     *     and each `perDay` entry carries that day's, so health-lib.mjs can see two blind days in a row.
     *   - `probedAt` and `probedVerdict` are the latest probe of any kind, and the next is due six hours
     *     after `probedAt`. `probedPath` is the item that answered it when the probe tries several
     *     (YouTube's YT_TARGETS) and one played, else null; `path` stays the row's first item.
     * `kind: 'pool'` is what .github/scripts/health-lib.mjs keys on: these rows are never run from
     * GitHub's network, and their issue names the secret to fix.
     */
    ...pools.map(p => {
      const r = row(p)
      const probe = rec?.probed?.[p.name]
      const inconclusiveOf = (verdicts: Partial<Record<HealthVerdict, number>>) => Object.entries(verdicts)
        .filter(([v]) => POOL_VERDICTS.has(v) && !conclusive(v as PoolVerdict))
        .reduce((n, [, k]) => n + (k ?? 0), 0)
      const perDay = r.perDay.map(d => ({ ...d, inconclusive: inconclusiveOf(rec?.days[d.day]?.[p.name]?.verdicts ?? {}) }))
      return {
        ...r, perDay, kind: 'pool' as const, inconclusive: inconclusiveOf(r.verdicts),
        probedAt: probe?.at ?? null, probedVerdict: probe?.verdict ?? null, probedPath: probe?.path ?? null,
      }
    }),
  ]
  return {
    updated: rec?.updated || null,
    ageMinutes: rec?.updated ? Math.round((now.getTime() - Date.parse(rec.updated)) / 60_000) : null,
    colo: rec?.colo ?? null,
    days,
    checks,
  }
}

/**
 * WHERE THIS SCHEDULED RUN IS EXECUTING. A scheduled invocation has no request, so no `request.cf.colo`;
 * Cloudflare's trace endpoint reports the location that served it, which for a subrequest is the one the
 * Worker runs in. Recorded because the 2026-10-14 reading suggested TikTok refuses the location the cron
 * runs from and not the readers' (a live run elsewhere passed), and only the colo can confirm or refute
 * that. Best effort: two seconds, and a miss records `null` rather than costing the run.
 */
export async function cronColo(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchImpl('https://cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(2000) })
    const m = /^colo=([A-Z]{3})$/m.exec(await res.text())
    return m ? m[1] : null
  } catch {
    return null
  }
}

/**
 * Read, fold and write. Never throws.
 *
 * A READ THAT FAILS SKIPS THIS TICK; it never starts the week over. Writing after a failed read would
 * replace up to eight days and every streak with this one run, and for the hours until MIN_RUNS and
 * STREAK are reached again nothing could fire (review of PR #105, 2026-10-14). Only an absent object, or
 * one whose bytes are not JSON, starts a fresh week: the first is the first run ever, the second cannot
 * be recovered by waiting.
 */
export async function recordSmoke(
  bucket: R2Bucket, results: readonly SmokeResult[], at: Date, colo: string | null, pools: readonly PoolResult[] = [],
): Promise<void> {
  let prev: unknown = null
  try {
    const obj = await bucket.get(HEALTH_KEY)
    if (obj) {
      const text = await obj.text()
      try { prev = JSON.parse(text) } catch { prev = null }
    }
  } catch {
    return
  }
  try {
    await bucket.put(HEALTH_KEY, JSON.stringify(foldSmoke(prev, results, at, colo, pools)), {
      httpMetadata: { contentType: 'application/json' },
    })
  } catch {
    // Nothing to do: the counters in Analytics Engine still have this run.
  }
}

/**
 * The stored record for `/_health`: `{ raw }` (null raw when no run has been recorded yet), or null when
 * the week COULD NOT BE READ. The two must not look alike: an unread week summarised as zeros reads as a
 * clean one, and the twice-weekly report would close every open check issue as passed.
 */
export async function readHealth(bucket: R2Bucket): Promise<{ raw: unknown } | null> {
  try {
    const obj = await bucket.get(HEALTH_KEY)
    return { raw: obj ? JSON.parse(await obj.text()) : null }
  } catch {
    return null
  }
}

/**
 * WHICH OF `set` THIS TICK MAY PROBE, CLAIMED IN THE RECORD BEFORE ANY ACCOUNT IS SPENT. Returns the pools
 * whose stamp it wrote, or none.
 *
 * CLAIM FIRST, THEN SPEND. The six-hour cadence lives in this record, and until review on 2026-12-05 the
 * stamp was written only at the END of the tick, by recordSmoke in scheduled()'s waitUntil, which swallows a
 * failed put. So any tick whose write did not land (R2 refusing puts, the runner's reply lost on the way
 * back to the cron) left the old stamp in place, and the next tick probed again: measured by that review at
 * 24 X reads in 12 hours with puts failing, against 2 when healthy. Writing the stamp here, before the
 * probes, makes the claim the thing that must succeed:
 *   - a read that throws, or bytes that are not JSON, claims nothing. The record is the only memory of
 *     when an account was last spent, and "unreadable" must not read as "never probed";
 *   - a put that throws claims nothing either, so the probes are not made;
 *   - a claim that lands holds for six hours whatever happens to the rest of the tick.
 * An ABSENT record is the first run ever, so every pool in `set` is due.
 *
 * THE STAMP SAYS `unknown` until recordSmoke folds the real verdict over it at the same time, so a probe
 * whose result was never recorded shows in `/_health` as an attempt that learned nothing, which is what it
 * is from the record's point of view. It touches nothing else: no day counts, no `last`, no `updated`.
 *
 * ONE WRITER AT A TIME still holds: this runs at the start of the scheduled run and recordSmoke at its end,
 * in sequence, and `/_smoke` writes neither.
 */
export async function claimDue(bucket: R2Bucket | undefined, set: readonly PoolProbe[], at: Date): Promise<PoolProbe[]> {
  if (!bucket || !set.length) return []
  const read = await readHealth(bucket)
  if (!read) return []
  const rec = readRecord(read.raw) ?? { v: 1, updated: '', colo: null, days: {}, last: {} }
  const last: Record<string, string> = {}
  for (const [name, p] of Object.entries(rec.probed ?? {})) last[name] = p.at
  const due = poolsDue(last, at.getTime(), set)
  if (!due.length) return []
  const probed = (rec.probed ??= {})
  for (const p of due) probed[p.name] = { at: at.toISOString(), verdict: 'unknown' }
  try {
    await bucket.put(HEALTH_KEY, JSON.stringify(rec), { httpMetadata: { contentType: 'application/json' } })
  } catch {
    return []
  }
  return due
}
