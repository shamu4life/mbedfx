import { DurableObject } from 'cloudflare:workers'
import type { Env } from './analytics.ts'
import type { MuxJob } from './types.ts'
import { clearMuxGiveUp, recordMuxGiveUp, runMuxJob } from './worker.ts'
import { claimAnswer, firstMuxDelayMs, nextMuxDelayMs, standingOf } from './muxpolicy.ts'

/**
 * THE MUX RUNNER — one Durable Object per video, whose ALARM does the work a request is not allowed
 * to finish.
 *
 * THE DEFECT IT CLOSES, measured 2026-08-23 and confirmed against Cloudflare's own limits page. Every
 * mux in this service was dispatched through `ctx.waitUntil`: settleMux, the prewarm in
 * renderPostRoute, and the site's own warm button `/_prep`. Cloudflare documents that as a HARD
 * 30-second ceiling — "`waitUntil()` can extend execution for up to 30 seconds after the response is
 * sent or the client disconnects. This time limit is shared across all `waitUntil()` calls within the
 * same request. If any Promises have not settled after 30 seconds, they are canceled." An alarm
 * handler gets FIFTEEN MINUTES, the same budget as a cron trigger or a queue consumer.
 *
 * AND A CANCELLED ATTEMPT LEFT NOTHING BEHIND, which is what turned "slow" into "never". The
 * container buffers the whole file before it sends a byte (container/server.py), writes to a fresh
 * `tempfile.mkstemp` with `--force-overwrites`, and removes it in a `finally` — so there is no
 * partial R2 object and no resumable `.part` for the next attempt to find. `/_prep` returns in 23ms
 * and then gets exactly 30 seconds; the reported "a 10-minute video took nearly ten minutes to warm"
 * was that lottery being re-rolled by hand, each losing roll discarding 100% of its bytes.
 *
 * WHY A DO ALARM RATHER THAN A QUEUE. Cloudflare's docs recommend a Queue for exactly this, and that
 * remains the eventual answer — this ships first because it needs no new product, no new bill line
 * and no consumer config, and the 15-minute budget is identical. What a Queue would add on top is
 * retries with backoff and a dead-letter queue; the bounded retry below is the small hand-rolled
 * version of the first, and there is deliberately no equivalent of the second.
 *
 * IT IS ALSO THE FIRST GLOBAL MUTEX THIS PATH HAS EVER HAD. `muxInflight`/`muxOnce` are isolate-local
 * and their own comment says so ("two isolates can still double-mux one video"). A DO addressed by
 * the mux key is one object worldwide, so `schedule` collapses every isolate's request for one video
 * onto one alarm.
 */

/** How many alarm attempts have been spent. Storage, not the job — the Worker never sends it. */
const ATTEMPT = 'attempt'
const JOB = 'job'
/** When the isolate currently muxing this video claimed it (ms epoch). See MUX_CLAIM_TTL_MS. */
const CLAIM = 'claim'
/** When a dispatch of this video that YouTube's bot check refused last came to nothing (ms epoch). See MUX_REFUSED_PAUSE_MS. */
const REFUSED = 'refused'

export class MuxRunner extends DurableObject<Env> {
  /**
   * THE ALARM IS MUXING RIGHT NOW. A field and not a stored claim, because the claim's 40 s is far shorter than
   * the 360 s an alarm's mux may take, and because an object with an alarm in progress is not evicted. Requests
   * do reach this object meanwhile: Cloudflare runs an alarm concurrently with them.
   */
  #running = false

  /**
   * ARM THE ALARM, ONCE. Called from every dispatch site, so it is called MANY times for one video —
   * the prewarm, the HTML render and the activity render all inside ~2s of a single paste. An
   * already-armed alarm is left exactly as it is: re-arming would push the deadline further out on
   * every duplicate call, so a popular video would have its mux postponed indefinitely by its own
   * popularity. First caller wins, and the rest are free.
   */
  async schedule(job: MuxJob): Promise<void> {
    if (await this.ctx.storage.getAlarm() !== null) return
    await this.ctx.storage.put(JOB, job)
    // The delay depends on the SOURCE, not on the caller: a {page} job's inline attempt dies at the
    // waitUntil ceiling, a {video} job's runs to the container's own 120s wall. firstMuxDelayMs holds
    // both derivations so neither call site has to remember which ceiling it is under.
    await this.ctx.storage.setAlarm(Date.now() + firstMuxDelayMs(!!job.source?.page))
  }

  /**
   * THE GLOBAL CLAIM (1.15.1). One object per video, single-threaded, so this is the mutex
   * `muxInflight` could never be. True = you run the mux; false = another isolate (or this object's own
   * alarm) is already running it, poll the bucket for its bytes; 'paused' = YouTube's bot check has just
   * refused it and nobody is running it, so answer now. See MUX_CLAIM_TTL_MS for why a stale claim is
   * ignored, and why the alarm never calls this; and MUX_REFUSED_PAUSE_MS for the pause.
   *
   * THE PAUSE LIVES HERE because every dispatch already asks this object, so it holds in every isolate and
   * every colo for nothing extra, and needs no Cache API, which does nothing on *.workers.dev.
   */
  async claim(): Promise<boolean | 'paused'> {
    const answer = await this.#answer()
    if (answer === true) await this.ctx.storage.put(CLAIM, Date.now())
    return answer
  }

  /**
   * Who is on this video, for a reader that waits (muxStanding). What a claim would be told, except beside the
   * alarm: a claim there is still granted for a video that was never refused, and yet the alarm IS making it, so
   * nobody waiting for its bytes should be sent away.
   */
  async standing(): Promise<'busy' | 'paused' | 'free'> {
    return this.#running ? 'busy' : standingOf(await this.#answer())
  }

  async #answer(): Promise<boolean | 'paused'> {
    const claimedAt = await this.ctx.storage.get<number>(CLAIM)
    const refusedAt = await this.ctx.storage.get<number>(REFUSED)
    return claimAnswer({ claimedAt, refusedAt, alarmRunning: this.#running }, Date.now())
  }

  /**
   * `refused`: the bot check refused this dispatch and nothing came of it, which starts the pause. ONLY WITH AN ALARM TO
   * COME: a pause means "the alarm has it", and after the last attempt that is not true. It would also leave
   * a stored value in an object nothing will ever clean up.
   */
  async release(refused = false): Promise<void> {
    await this.ctx.storage.delete(CLAIM)
    if (refused && (this.#running || await this.ctx.storage.getAlarm() !== null)) {
      await this.ctx.storage.put(REFUSED, Date.now())
    }
  }

  /**
   * NEVER THROWS, and that is not defensiveness — it is the retry policy.
   *
   * The Durable Object runtime retries an alarm that throws, with its own backoff and its own limit,
   * which would layer an invisible second retry loop under the explicit one below and make the real
   * number of container calls per video unknowable. So every failure is caught, counted as an
   * attempt, and either re-armed here or given up on here. One policy, written down, in one place.
   */
  async alarm(): Promise<void> {
    // Down again only once the pause and the next alarm are stored, or the storage is gone: between the mux
    // ending and that, a request must not find the video both unclaimed and unpaused.
    this.#running = true
    try {
      await this.#attempt()
    } finally {
      this.#running = false
    }
  }

  async #attempt(): Promise<void> {
    const job = await this.ctx.storage.get<MuxJob>(JOB)
    if (!job) {
      await this.ctx.storage.deleteAll()
      return
    }
    const attempt = (await this.ctx.storage.get<number>(ATTEMPT)) ?? 0
    // 'gone' ends the job as finished: YouTube confirms there is no video to make (see runMuxJob).
    let done: boolean | 'gone' = false
    let threw = false
    const report: { refused?: true } = {}
    try {
      done = await runMuxJob(this.env, job, report)
    } catch {
      // A throw here is our own bug, a binding that vanished, or runMuxJob declining to mux an id YouTube
      // denied without confirmation; none of them is evidence about the video, and each is handled
      // exactly like a failed mux — see the docstring. It is remembered only so a final throw leaves no
      // give-up mark (see recordMuxGiveUp).
      done = false
      threw = true
    }
    // REFUSED AGAIN, so the pause starts again. A success ends it at once, with everything else, in the
    // deleteAll below.
    if (report.refused) await this.ctx.storage.put(REFUSED, Date.now())
    const next = nextMuxDelayMs(attempt)
    if (done || next === null) {
      // FINISHED, or out of attempts. Either way this object has nothing left to remember, and a DO
      // that keeps storage keeps costing — `deleteAll` is what lets it be collected.
      //
      // OUT OF ATTEMPTS LEAVES A MARK IN R2, not here (muxpolicy.ts muxFailKey). Forgetting the
      // verdict along with the job is what let the next render arm a fresh one and report "still
      // muxing" for as long as anyone kept pasting. R2 rather than this object's storage so the
      // render path can read it beside the bytes it already heads, with no RPC. A success clears it.
      // Which give-ups leave no mark is decided in recordMuxGiveUp, where the tests can reach it.
      if (done) await clearMuxGiveUp(this.env, job.key)
      else await recordMuxGiveUp(this.env, job, threw)
      await this.ctx.storage.deleteAll()
      return
    }
    await this.ctx.storage.put(ATTEMPT, attempt + 1)
    await this.ctx.storage.setAlarm(Date.now() + next)
  }
}
