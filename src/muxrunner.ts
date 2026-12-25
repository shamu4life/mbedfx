import { DurableObject } from 'cloudflare:workers'
import type { Env } from './analytics.ts'
import type { MuxJob } from './types.ts'
import { clearMuxGiveUp, recordMuxGiveUp, runMuxJob, type MuxReport } from './worker.ts'
import {
  claimIsLive, firstMuxDelayMs, muxPaused, newMuxRun, nextMuxDelayMs, standingOf,
  type MuxFailure, type MuxRun, type MuxStanding,
} from './muxpolicy.ts'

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
/** How the last run failed (MuxFailure), which is what `start` decides on. */
const FAILED = 'failed'
/** When the schedule's next attempt is due (ms epoch). Apart from the alarm, which a reader can bring forward. */
const DUE = 'due'

export class MuxRunner extends DurableObject<Env> {
  /**
   * THE RUN THAT IS ON, or has been asked for and is about to be. A field and not storage: it exists for whoever is
   * waiting on it here, and an object with an alarm in progress is not evicted. Requests do reach this object
   * meanwhile: Cloudflare runs an alarm concurrently with them.
   */
  #run: MuxRun | null = null

  /**
   * A READER WANTS THIS VIDEO: MUX IT NOW, HERE (2026-12-25). YouTube only; see muxByRunner in worker.ts.
   *
   * WHY HERE. A request's own mux is cut 30 s after its response. Measured on production that day, 28 new videos
   * pasted once each: a container that had just woken took 23 to 29 s, so first tries sat on the edge of the cut
   * and 5 went over it, and not one of the 3 second tries that followed a refusal finished, because each usually
   * woke another container. All 8 waited for the alarm at 35 s and were ready at 53 to 63. An alarm handler has
   * fifteen minutes, so the mux runs in one from the start.
   *
   * AN ALARM SET TO NOW, and not work left running after this call returns: the alarm is what is documented to
   * finish with nobody connected, and it is retried if the object is reset under it. It goes off within a
   * millisecond in workerd. Production is documented as "usually within a few milliseconds", and up to a minute
   * during a failover; `stage_times` double6 records what it really is.
   *
   * ONE OWNER, so there is nothing to claim, join or time out: `busy` is a run that is on, for everyone.
   *
   * `rest` is how long the caller wants left after ANY failed run, for /_media, which some clients ask again the
   * moment it fails. After a refusal by the bot check everybody waits MUX_REFUSED_PAUSE_MS.
   */
  async start(job: MuxJob, rest = 0): Promise<'started' | 'busy' | 'paused'> {
    if (this.#run) return 'busy'
    // TAKEN BEFORE THE FIRST AWAIT, so two callers cannot both find it free.
    const run = this.#run = newMuxRun()
    let told: 'started' | 'paused' = 'paused'
    try {
      if (!muxPaused(await this.ctx.storage.get<MuxFailure>(FAILED), rest, Date.now())) {
        // The schedule starts with the first reader and stays where it is for every later one.
        if (await this.ctx.storage.get(JOB) === undefined) {
          await this.ctx.storage.put(JOB, job)
          await this.ctx.storage.put(DUE, Date.now() + firstMuxDelayMs(!!job.source?.page))
        } else {
          // THE ALARM THAT IS ARMED IS THE SCHEDULE, whatever `due` says. A job the code before this one left behind has
          // none, or after a rollback an old one, and this run was then counted as the attempt it came ahead of: a
          // video waiting for its last one got the give-up mark instead. NOT ONE IN THE PAST, which is a start() that
          // brought the alarm forward and lost its object before the alarm went off.
          const armed = await this.ctx.storage.getAlarm()
          if (armed !== null && armed > Date.now()) await this.ctx.storage.put(DUE, armed)
        }
        await this.ctx.storage.setAlarm(Date.now())
        told = 'started'
      }
      return told
    } finally {
      // Paused, or the storage threw: no run is coming, so nobody may be left waiting for one.
      if (told === 'paused') {
        this.#run = null
        run.end()
      }
    }
  }

  /** Answers when the run that is on has ended, whichever way, and at once when there is none. */
  async over(): Promise<void> {
    await this.#run?.over
  }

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
   * THE GLOBAL CLAIM (1.15.1), for the platforms whose requests still mux themselves. One object per video,
   * single-threaded, so this is the mutex `muxInflight` could never be. True = you run the mux; false = another
   * isolate is already running it, poll the bucket for its bytes. See MUX_CLAIM_TTL_MS for why a stale claim is
   * ignored, and why the alarm never calls this.
   */
  async claim(): Promise<boolean> {
    if (claimIsLive(await this.ctx.storage.get<number>(CLAIM), Date.now())) return false
    await this.ctx.storage.put(CLAIM, Date.now())
    return true
  }

  async release(): Promise<void> {
    await this.ctx.storage.delete(CLAIM)
  }

  /** Who is on this video, for a request that lost the claim (muxStanding). standingOf has the rules. */
  async standing(): Promise<MuxStanding> {
    return standingOf(await this.ctx.storage.get<number>(CLAIM), this.#run !== null, Date.now())
  }

  /**
   * NEVER THROWS, and that is not defensiveness — it is the retry policy.
   *
   * The Durable Object runtime retries an alarm that throws, with its own backoff and its own limit,
   * which would layer an invisible second retry loop under the explicit one below and make the real
   * number of container calls per video unknowable. So every failure is caught, counted as an
   * attempt, and either re-armed here or given up on here. One policy, written down, in one place.
   */
  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const run = this.#run ??= newMuxRun()
    try {
      await this.#attempt(info)
    } finally {
      // Only now, with the pause and the next alarm stored: whoever waited may ask for the next run at once.
      this.#run = null
      run.end()
    }
  }

  async #attempt(info?: AlarmInvocationInfo): Promise<void> {
    const job = await this.ctx.storage.get<MuxJob>(JOB)
    if (!job) {
      await this.ctx.storage.deleteAll()
      return
    }
    // BEFORE THE SCHEDULE'S OWN TIME, SO A READER ASKED. Read off the clock and not off a flag, which a reset would
    // lose. A job with no due time is another platform's, or from before there was one: its alarm is the schedule's.
    const due = await this.ctx.storage.get<number>(DUE)
    const asked = due !== undefined && Date.now() < due
    // 'gone' ends the job as finished: YouTube confirms there is no video to make (see runMuxJob).
    let done: boolean | 'gone' = false
    let threw = false
    // How late the alarm went off, off the runtime's own record: a reader waits for it now.
    const report: MuxReport = info ? { lagMs: Date.now() - info.scheduledTime } : {}
    try {
      done = await runMuxJob(this.env, job, report, { asked })
    } catch {
      // A throw here is our own bug, a binding that vanished, or runMuxJob declining to mux an id YouTube
      // denied without confirmation; none of them is evidence about the video, and each is handled
      // exactly like a failed mux — see the docstring. It is remembered only so a final throw leaves no
      // give-up mark (see recordMuxGiveUp).
      done = false
      threw = true
    }
    if (done) {
      // FINISHED, so this object has nothing left to remember, and a DO that keeps storage keeps costing —
      // `deleteAll` is what lets it be collected. The pause goes with the rest.
      await clearMuxGiveUp(this.env, job.key)
      await this.ctx.storage.deleteAll()
      return
    }
    const now = Date.now()
    await this.ctx.storage.put(FAILED, { at: now, refused: report.refused === true } satisfies MuxFailure)
    // A READER'S RUN THAT ENDED BEFORE THE DUE TIME LEAVES THE SCHEDULE WHERE IT WAS: `start` only brought the one
    // alarm forward. One that ran past it WAS the due attempt, and is not followed by a second one straight away.
    if (due !== undefined && now < due) {
      await this.ctx.storage.setAlarm(due)
      return
    }
    const attempt = (await this.ctx.storage.get<number>(ATTEMPT)) ?? 0
    const next = nextMuxDelayMs(attempt)
    if (next === null) {
      // OUT OF ATTEMPTS LEAVES A MARK IN R2, not here (muxpolicy.ts muxFailKey). Forgetting the
      // verdict along with the job is what let the next render arm a fresh one and report "still
      // muxing" for as long as anyone kept pasting. R2 rather than this object's storage so the
      // render path can read it beside the bytes it already heads, with no RPC. A success clears it.
      // Which give-ups leave no mark is decided in recordMuxGiveUp, where the tests can reach it.
      await recordMuxGiveUp(this.env, job, threw)
      await this.ctx.storage.deleteAll()
      return
    }
    await this.ctx.storage.put(ATTEMPT, attempt + 1)
    await this.ctx.storage.put(DUE, now + next)
    await this.ctx.storage.setAlarm(now + next)
  }
}
