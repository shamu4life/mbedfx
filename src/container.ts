import { Container } from '@cloudflare/containers'
import { countContainerAgain, type Env } from './analytics.ts'

/** Seconds a container stays awake with nothing to do. See MediaResolver.sleepAfter for the number. */
const IDLE_S = 300

/**
 * The media-resolver container's Durable Object. The `Container` base (from @cloudflare/containers)
 * owns the lifecycle: boot on first request, block until `defaultPort` is listening, sleep when idle.
 * The Worker never touches this class directly — it calls env.MEDIA_RESOLVER.getByName(key).fetch(),
 * a standard Durable-Object-namespace call, so worker.ts stays dependency-free (see serveMuxed).
 *
 * THE ONLY FILE THAT IMPORTS @cloudflare/containers. That package pulls in `cloudflare:workers`, a
 * module that exists only in the Workers runtime, so importing it under `node --test` throws. Keeping
 * it here — reached solely through the deploy entry src/index.ts, never through the test-imported
 * worker.ts — is what lets the suite keep running in plain Node.
 */
export class MediaResolver extends Container<Env> {
  defaultPort = 8080   // matches container/server.py; requests block until the port is listening
  /**
   * HOW LONG AN IDLE CONTAINER STAYS AWAKE. It bills for wall-clock time awake, on the memory and disk it was given and
   * not on what it uses, and once more as Durable Object time, because its object stays up with it.
   *
   * UNTIL 2026-12-26 THIS DID NOTHING, at '10m' or at '5m'. No container could sleep (container/server.py, LEAVING). In
   * the month before, four of them were awake 94 hours a day out of 96 and worked for about five minutes of CPU. The
   * note that stood here read the bill of July and August as traffic that kept resetting the timer. It was a timer
   * nobody listened to.
   *
   * WHY 300 SECONDS. Production's own requests of 2026-11-26 to 12-22 replayed against other values, with the half-hourly
   * check among them, which wakes three containers most times:
   *
   *   seconds   awake, hours a day   dollars a month   reader requests a day that wake one, of 59
   *     120             9                  16                     44
   *     300            17                  30                     40
   *     600            31                  53                     34
   *    1800            74                 128                      8
   *   always           94                 163                      0
   *
   * Readers are too far apart for any short value to spare them the wake, so it is the cheap end that is worth having.
   *
   * WHAT A WAKE COSTS THE READER WHO CAUSES IT, in a Preview on 2026-12-26 (Frankfurt, London, Ashburn, Singapore). Over
   * the 15 that a mux timed: 1.1 s in the median from the request to the work starting, 1.8 s at most in 14, and 6.5 s in
   * one. Of all 50 wakes that day, one had not finished after 12 s, when the request that waited for it was cut. yt-dlp
   * then starts 0.4 s slower than it does in a container that has run it before. A Facebook card that runs out of time
   * falls back to the page or the embed plugin. A Dailymotion, Streamable or Imgur one has no fallback and is the failure
   * card: 1 of 12 cold Dailymotion heads, and those three get at most a few pastes a month.
   *
   * A WAKE CAN ALSO MOVE THE CONTAINER to another part of the world (developers.cloudflare.com/containers/concepts/
   * placement). TikTok gives no video address to one in Europe (`refused` in docs/METRICS.md), so production's stay in
   * North America: `constraints` in wrangler.production.jsonc.
   *
   * TWO TIMERS, ONE NUMBER. The library's `sleepAfter` stops counting when a request is cut, so the process keeps the
   * time itself: IDLE_EXIT_S tells it how long.
   *
   * TO UNDO IT if waking turns out slow: IDLE_S = 86_400. Draining on a deploy does not depend on it.
   */
  sleepAfter = IDLE_S
  envVars = { IDLE_EXIT_S: String(IDLE_S) }

  /** How often a container was started, so that fetch() can tell a new one from the one it lost. */
  private starts = 0
  override onStart(): void { this.starts++ }

  /**
   * ONE MORE TRY WHEN THE CONTAINER WENT AWAY UNDER A REQUEST. One can arrive in the moment between the SIGTERM and the
   * container being gone, or be running in a container that a rollout or a crash takes, and the library answers both
   * with a 500 of its own: `Container suddenly disconnected, try again`. So this does. Every caller passes here, so a
   * metadata call and another platform's mux get it too.
   *
   * ONLY FOR THE LIBRARY'S OWN 500, which is plain text. server.py's errors are JSON, and one of those is an answer.
   * And not for `Failed to start container`: the library has made its own tries (for up to 20 s when the port never opens),
   * and the runner's schedule asks again.
   *
   * WHAT IT CAN COST: a mux that was cut is a second download, and on YouTube a second use of the account. Without it
   * the runner's schedule makes the same second download 35 s later. One that works is a `container_again` row.
   */
  override async fetch(request: Request): Promise<Response> {
    const again = request.clone()
    const res = await super.fetch(request)
    if (res.status !== 500 || res.headers.get('content-type')?.startsWith('application/json')) return res
    const why = await res.text()
    if (why.startsWith('Failed to start container')) return new Response(why, res)
    // Until it is really gone: before that, the same dying container would be asked. Or until another request that lost
    // it has started the next one, which looks just as `running`.
    const lost = this.starts
    for (let i = 0; i < 10 && this.ctx.container?.running && this.starts === lost; i++) await scheduler.wait(300)
    const second = await super.fetch(again)
    if (second.ok) countContainerAgain(this.env)
    return second
  }
}
