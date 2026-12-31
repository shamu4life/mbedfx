# Reading the counters

`src/worker.ts` calls `count()` from 87 sites and `countMux()` from 3 more, writing into the
`mbedfx_counters` Analytics Engine dataset. Nothing in the Worker reads it back. The queries below
do that, run by hand from a laptop or a cron box against Cloudflare's account-level SQL API. (This
file said 49 until 2026-08-29, and 62 until 2026-12-05, when the grep below already returned 96;
`grep -c 'count(env' src/worker.ts` checks the number. Since 2026-12-05 the Instagram and X logged-in
reads count through one `tally` helper each, which the grep sees once.)

The queries were written from this repo's source and from Cloudflare's documentation (fetched
2026-08-03, its pages reading `Last updated Apr 23, 2026`), and first run against the live account on
2026-08-29. That run turned up three things the documentation did not say, and the queries here now
account for them:

- the table is `mbedfx_counters`, matching the binding in `wrangler.production.jsonc`. Every query
  here said `FROM mbedfx` at the time and errored. A deployment of the generic `wrangler.jsonc`
  writes to `mbedfx_selfhost_counters` instead, so put that name in the `FROM` clauses;
- a backslash in a string literal is rejected outright (HTTP 422), so `LIKE 'mux\_%'` never ran;
- **the data is sampled.** `_sample_interval` took values from 1 to 12 in the first window read, so
  a bare `COUNT()` under-reports badly. Every query below weights by it, and in a ratio of two such
  sums the sampling largely cancels out.

`toDateTime('YYYY-MM-DD HH:MM:SS')` pins an absolute window. `NOW() - INTERVAL 'N' HOUR`,
`toStartOfHour()` and `quantileExactWeighted()` all work; `toStartOfInterval(timestamp, INTERVAL 30
MINUTE)` does not. If a query here comes back wrong, correct it.

**Conditional sums are written `sumIf(_sample_interval, blob2 = '…')`.** They were
`SUM(_sample_interval * (blob2 = '…'))` until 2026-12-23. Some time after 2026-08-29 the SQL API began
to answer that form with HTTP 422, `cannot combine the Integer and Boolean types with the * operator`.
Every query in this file was run against the live dataset after the change.

---

## Cloudflare's observability surfaces

Cloudflare has seven of them, and no single screen covers all seven. Each one is switched on, billed
and retained separately. Below, per-request means one record per request, including what the request
was, and streamed means the events are kept nowhere.

- Workers Logs (stored, per-request, off): one invocation log per request plus every
  `console.log`/`console.error`, indexed and queryable in the dashboard for 7 days. It is the only
  surface `observability.enabled` (`wrangler.production.jsonc:44`) controls.
- Real-time logs / `wrangler tail` (streamed, per-request, always available, no setting): the same
  events in a terminal or the dashboard's Live tab, stored nowhere. Four of the five `console.error`
  calls in `worker.ts` were written for it. Each is commented `SERVER-SIDE ONLY`, and three of them
  read `SERVER-SIDE ONLY (wrangler tail)`.
- Workers Metrics (stored, aggregate, automatic): request / error / CPU / wall-time charts on the
  Worker's dashboard page, with three months of history and no per-request detail. It needs no
  configuration and costs nothing.
- Analytics Engine (stored, aggregate, on): the `mbedfx_counters` dataset that `src/analytics.ts`
  writes into (`analytics_engine_datasets` in `wrangler.production.jsonc`). It has its own config
  key, its own write and read APIs and three months of retention, and `observability.enabled` does
  not reach it.
- Workers Logpush (export, off, own flag): ships the same trace events off Cloudflare to R2, S3 or a
  log vendor.
- Tail Workers (export, off, own config key): a second Worker that receives the telemetry stream and
  can filter or transform it before anything is stored.
- Workers Traces (stored, per-request, beta, off): spans showing where the time went inside one
  request, behind `observability.traces.enabled`. Turning on `observability.enabled` does not turn
  this on.

Dashboard → Workers & Pages → Overview → mbedfx reaches every surface except Analytics Engine, which
has no dashboard page. Metrics are on that page, Workers Logs under Observability, and real-time logs
under Logs → Live.

### Why Workers Logs are off

`observability: { enabled: false }` at `wrangler.production.jsonc:44` is there for privacy. It read
`true` until 2026-08-04 (`398f971`). Measured against this account that day, a stored invocation log
carries the full request URL including the query string, the client IP (`cf-connecting-ip`), the
verbatim user agent, the referer, and Cloudflare's geolocation block (city, latitude/longitude, ASN,
timezone). On this Worker that url is the post somebody pasted, and the log keeps it for seven days.
`count()` in `src/analytics.ts` refuses to put any of it in a counter, and records the precedent:
TwitFix shut down in 2022 over a public log of processed urls, with zero legal contact.

The cost is that a request that has already failed cannot be searched for afterwards. The five
`console.error` calls still run, but nothing stores them, so reproduce the problem with
`npx wrangler tail mbedfx` running. The dashboard charts and everything in this document work the
same with logs on or off.

`wrangler tail` still works with `observability.enabled` off, because streaming and storage are
independent consumers of one trace-event stream. Cloudflare's docs don't say either way, so this was
an inference until 2026-08-05 (`64ff6f8`). That day `npx wrangler tail mbedfx --format json` ran
against the live Worker with `observability: { enabled: false }` deployed while three uncacheable
requests went through, and it returned trace records carrying `scriptName: mbedfx`, `outcome: ok`
and the request url. Their `logs` array was empty because those requests missed every
`console.error` path, so the run shows the tail session delivering, not `console` output reaching it.
To check that, tail a failing path once. A cached response never invokes the Worker and produces no
record, which looks like a broken tail, so test with an uncacheable request.

A middle setting exists and was not taken: `observability.logs.invocation_logs = false` drops the
url/IP/user-agent record and keeps `console` output stored and searchable. Turning logs fully off is
stricter, and it stays strict if Cloudflare changes which fields the record carries.

---

## What the Worker writes

```ts
// count(), src/analytics.ts. `mark` is blob4: set on the account-pool probe's reads and the translate rows.
env.AE?.writeDataPoint({ blobs: mark ? [platform, outcome, client, mark] : [platform, outcome, client], doubles: [1] })
```

| Column | Holds | Values |
|---|---|---|
| `blob1` | platform | `x` `tt` `ig` `th` `rd` `bs` `yt` `fb` `dm` `st` `im` `tw` `lm` `pn` `ms` `mk` `pt`, or `none` |
| `blob2` | outcome | one of the values in the `Outcome2` union (`src/analytics.ts`) |
| `blob3` | client class | `discord` `telegram` `other-bot` `human`, or `none` on a `mux_*` row (`card_degraded` carries a real one; see below) |
| `blob4` | the account-pool probe's mark | `pool_probe` on a `login_*` row the probe made (since 2026-12-05, `src/poolprobe.ts`); empty on a reader's. A `translate*` row puts the render that asked there since 2026-12-23: `head`, `activity` or `card` ([below](#reading-translate_pending)). Since 2026-12-26 a `tt_onehop` or `tt_twohop` row says how the container answered for the video's address: `found`, `refused` (TikTok gave no address we use, which depends on where the container runs: on 2026-12-26 all nine from Frankfurt and London, none of three from Singapore), `neterr` (the container couldn't reach TikTok), `late` (nothing within 3 s, which a slow wake can cause) or `down` (the container call failed). The `stage_times` row uses it for its route ([below](#stage_times)), and `phase_times` for the container slot ([below](#phase_times)) |
| `double1` | the literal `1` | always |
| `double2` | elapsed milliseconds, a code, or a duration | `mux_*` rows carry milliseconds; `wait_users`/`wait_api` rows carry the digits between the wait id's `9` and the real id (`105` = a/5, `50406` = p/4/6; `600`/`601` were d's control and variant, used once on 2026-11-25 for issue #49 and retired that day; `700`/`701` were e's control and component-embed variant, used once on 2026-11-26 and retired that day, [below](#the-component-embed-paste-_waite-2026-11-26)); `wait_media` rows carry the slot digit × 100 + n (`206` = media/6, `506` = mediap/6); since 1.15.0 `card_promised` carries the video's duration in seconds, `video_wait` a join code (3 warm, 0 held here, 1 neither; a YouTube video is never 0 since 2026-12-25), `video_ok`/`video_fail` the milliseconds the client waited; `0` on every other row |
| `timestamp` | set by the runtime | `DateTime`, always UTC |

Columns are 1-based: the first `blobs` element is `blob1`, and there is no `blob0`. `writeDataPoint`
passes no `indexes` array, so there is no `index1` to filter or group on, and `blob1`/`blob2`/`blob3`
are the only dimensions on almost every row. `stage_times` adds three more (five on a YouTube page mux),
`phase_times` five, and a pool probe's read adds `blob4`. The dataset holds no urls, post ids, IPs or verbatim user agents
(`count()`, `src/analytics.ts`), and adding a url column would undo what that rule protects.

`double1` is always 1. `double2` is the one exception to "there are no durations here". It was added
on 2026-08-23 with the `mux_*` outcomes and carries the elapsed milliseconds of a video mux. Before
that, nothing recorded how long a mux took even when it succeeded, so a report that a ten-minute video
took ten minutes to warm could only be answered with arithmetic. Since 1.14.6 the `wait_*` rows use it
too, for the wait experiment's surface-and-hold code rather than a duration (`countWait`). Every other
row leaves it unset, which reads as `0`, so filter to the mux rows before averaging it or the zeros
will drag every average toward zero. **Not with `LIKE 'mux\_%'`**: Analytics Engine SQL rejects a
backslash in a string literal outright (HTTP 422,
`backslash and single-quote characters in strings are unsupported`), so the escape that makes the
underscore literal is not available. Enumerate the ten outcomes instead, as the query below does.

### The mux rows

`blob3` is `'none'` on every mux row, deliberately. Within ~2s of a single paste, the prewarm, the
HTML render and the activity render all ask for a cold video, and `muxOnce` collapses the three onto
one piece of work. No single client owns the mux, so naming one would be arbitrary.

The ten outcomes are documented at their definition (`src/analytics.ts`). For deciding whose problem a
failure is, `mux_timeout` is ours and `mux_gate` is usually the platform's. The container answers 502
for a non-zero exit, for an empty result, and since 2026-10-05 for a file its box walk refuses. Those
three are counted separately, as `mux_gate`, `mux_empty` and `mux_incomplete`, because one combined
number would point at the wrong system.

The rows `mux_incomplete` counts were not failures before it existed. A download that exited 0 with a
short file answered 200, was counted `mux_ok`, and was stored for good. Measured 2026-10-05 from a dev
sandbox (not a Worker), production's `mux/yt:txqiwrbYGrs/0` is 59,576 bytes of an mp4 whose mdat
declares 4,398,607. So `mux_ok` from before that date can include videos that never play, and a
`mux_incomplete` count after it is a rate that was invisible before, not a new regression. `mux_ok`
after that date can still include a short video. The walk refuses a file cut off inside a box, or one
with no moov or no media, but a short input that ffmpeg rewrites (a merge, a tracks mux, the HLS
fixup) comes out as whole boxes. The full rule list is at `_mux_result_verdict` in
`container/server.py`, and one of its refusals, the box cap, has nothing to do with length. Whose
fault a short download is was not determined.

It is only "usually" because `mux_gate` means the process exited non-zero, and on a `{video}` source
that process is the container's own ffmpeg. Until 2026-10-04, every Reddit video with audio uploaded
between about 2024-05 and 2025-11 would have counted here: the image's ffmpeg refused Reddit's
MPEG-TS-in-`.aac` audio, and Reddit had changed nothing. (That count is read from the code path; the
dataset was not queried, and those `/_media/` 503s took 1.4-3.0 s as Discordbot.) Before blaming the platform
for a steady `mux_gate` on `rd` or `bs`, reproduce it against the image's ffmpeg.

```sql
-- Which half of the video pipeline is failing, per platform, and how slow the good ones are.
SELECT blob1 AS platform, blob2 AS outcome,
       SUM(_sample_interval) AS n,
       SUM(_sample_interval * double2) / SUM(_sample_interval) AS avg_ms
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '24' HOUR
  AND blob2 IN ('mux_ok','mux_gate','mux_timeout','mux_empty','mux_incomplete','mux_pool','mux_badsource','mux_error','mux_refused','mux_joined')
GROUP BY platform, outcome ORDER BY platform, n DESC
```

`mux_joined` isn't an attempt. It's a request that waited for a mux somebody else had started, and its
`avg_ms` is the wait. Since 2026-12-25 a cold YouTube paste can write several, one for each request that
found the download running, so leave it out when you count muxes.

An average hides the shape of the distribution, and the shape decides whether a crawler budget can
ever be met. Use `quantileExactWeighted`, which works here:

```sql
-- How long a SUCCESSFUL YouTube mux takes, weighted for sampling. Compare against the budget.
SELECT quantileExactWeighted(0.10)(double2, _sample_interval) AS p10,
       quantileExactWeighted(0.50)(double2, _sample_interval) AS p50,
       quantileExactWeighted(0.90)(double2, _sample_interval) AS p90,
       MIN(double2) AS fastest, SUM(_sample_interval) AS n
FROM mbedfx_counters
WHERE blob1 = 'yt' AND blob2 = 'mux_ok'
```

Read on 2026-08-29 over the counter's whole history (n=139): p10 6922 ms, p50 18219 ms,
p90 41254 ms, fastest 4200 ms. None of the 139 finished inside `MUX_WAIT_BOT_MS` (1500 ms), which
was the crawler budget for three weeks. This is the measurement `YT_MUX_BOT_MS` was sized against.
It is a better instrument than the `card_degraded` ratio below because the traffic mix does not
affect it.
The full working is in `docs/research/2026-08-29-the-1500ms-crawler-cut.md`.

### When `mux_gate` rises on `yt`: `/_clients`

The counters say which half of the pipeline failed. They cannot say which player client failed, and
on YouTube that is usually the question. `/_clients` answers it. It is also the only instrument here
that measures player clients from the container's own egress: every earlier argument in this project
about `player_client` was settled on a laptop, and a laptop has a residential IP.

```sh
curl -s 'https://mbedfx.app/_clients' | jq '{ok, ms, ytdlp, ffmpeg, hlsExtensionPicky, muxCheck, metaGate, muxPhases, deno, serving, clients}'
```

`ffmpeg` and `hlsExtensionPicky` (since 2026-10-04) say which image the probed instance is running:
the ffmpeg version, and whether its hls demuxer has the extension check that Reddit's playlists are
opened without. If both keys are missing, the instance predates that change, which is the stale-image
state `RESOLVER_GENERATION` exists to end. `muxCheck: "boxes"` (since 2026-10-05) says the instance
walks every mux result's boxes and refuses a short file instead of handing it to R2. If that key is
missing, the image would still store one. `metaGate: "format_selected"` (since 2026-11-29) says the
instance's meta call reports whether its format selection picked anything, which the YouTube age gate
waits for. Without it, an old image and a jar that can't play look the same: both keep the 🔞 note.
`muxPhases: "x-mux-phases"` (since 2026-12-26) says the instance times its YouTube muxes by phase, which
is where the [`phase_times`](#phase_times) rows come from.

`deno` (since 2026-12-26) is the version of the Deno that yt-dlp runs, or `none`. Look at it even when `ok`
is `true`. With no Deno the `default` client still serves bytes, but every YouTube mux fails with
`Requested format is not available`. `container/README.md` ("Running it standalone") has the setups
known to cause it.

It takes no input. The video id and the client list are constants in `container/server.py`, which is
also what makes `/_smoke` comparable from run to run. It rides the existing authenticated `/resolve`,
so it opens no new container surface, and its range fetch goes through the same `_safe_url` SSRF gate
as everything else the container fetches. It runs on a fixed resolver slot (`client-probe`) so that
two runs are comparable, instead of each landing on whichever instance was warm.

It checks for bytes, not for a format count. Each client extracts, and then the chosen format url is
range-fetched, so a client that lists formats and is then refused by googlevideo reports
`gvs: "http-403"` instead of looking healthy. The first run caught exactly that: `android_vr` reported
`extracted: true, formats: 1` and served zero bytes.

It costs a real extraction per client on a shared container slot, so the Worker's own cron never
runs it. `.github/workflows/health-check.yml` asks it every Monday and Thursday at 13:23 UTC, and once
more a minute later when the first answer is not serving
([The week it keeps, and who is told](#the-week-it-keeps-and-who-is-told)). Otherwise it is run by
hand. Use it when the mux counters show `mux_gate` on `yt` while `/_smoke` says everything is fine.
Every YouTube incident this project has had looked like that.

When it cannot do its job it says so: 503 when there is no container binding, 502 when the container
is unreachable or answers non-ok. It never 500s, because a diagnostic that crashes tells an operator
less than one that says it could not reach what it was asked about.

Its first run, on 2026-08-28, closed the PO token question. Five of six clients served bytes from
Cloudflare egress with no token at all, including `tv_simply` and `mweb`, the two that yt-dlp's own PO
Token Guide lists as requiring one. See `CLAUDE.md`.

### Reading `yt_innertube_ok` / `yt_innertube_fail`

The YouTube date, description, duration and age status come from `POST youtubei/v1/player`, not from
the media container (see `src/platforms/youtube/innertube.ts`). Every timing behind that change was
taken residentially. Nobody can measure what that endpoint does from a Cloudflare Worker's egress
without shipping it, because Access fronts the preview hosts and `npm run deploy` refuses on purpose.

It has since shipped and been measured. On ten ids the service had never seen, WEB alone answered 5
of 10, and hits and misses both returned near 1700 ms, which is why MWEB was added as a second client
instead of raising the timeout. Compare against 40 to 50% egress refusal, and treat a sustained move
away from that as news.

If the change fails, the cards look exactly as if it had never shipped, and this pair is how you find
out which happened. Read it as a ratio, as with `translate_*` and `smoke_*`:

```sql
SELECT SUM(IF(blob2 = 'yt_innertube_ok', _sample_interval, 0)) AS ok,
       SUM(IF(blob2 = 'yt_innertube_fail', _sample_interval, 0)) AS fail
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' HOUR AND blob1 = 'yt'
```

`ok` counts a usable date, not merely a 200. A sibling client (ANDROID_VR) already answers 200 with an
empty `videoDetails`, and counting that as success would hide the one failure worth watching. `fail`
climbing toward the total is the state this counter exists to make loud: the cards have silently lost
their dates (1 January 1970 until 2026-11-25, no date at all since).

### Reading the promise funnel (1.15.0)

This funnel only fills where the promise is on, meaning `YT_PROMISE` is set to exactly `on`. Without
the var it is off. mbedfx.app has run with it off since 2026-11-24, so there `card_promised` stays at
zero.

Since 1.15.0, a cold YouTube paste whose duration is known and under `YT_PROMISE_MAX_SECONDS`
(`src/muxpolicy.ts`) is promised: the head stands the stock player down and keeps the activity
link, the activity document keeps `type:'video'`, and `/_media` waits for the mux. Discord gives
the whole card one ~10 s budget and downloads the whole video inside it (measured 2026-09-02; see
[Reading a hang-up](#reading-a-hang-up-the-invocation-analytics) below), so the conversion rate is
the share of promises whose bytes were served in time:

```sql
-- The cold-paste conversion rate on YouTube, and where the misses went.
SELECT SUM(IF(blob2 = 'card_promised', _sample_interval, 0)) AS promised,
       SUM(IF(blob2 = 'video_wait',    _sample_interval, 0)) AS asked,
       SUM(IF(blob2 = 'video_ok',      _sample_interval, 0)) AS served,
       SUM(IF(blob2 = 'video_fail',    _sample_interval, 0)) AS refused,
       SUM(IF(blob2 = 'video_dispatch', _sample_interval, 0)) AS dispatched_here
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '24' HOUR AND blob1 = 'yt'
  AND blob2 IN ('card_promised', 'video_wait', 'video_ok', 'video_fail', 'video_dispatch')
```

`served / promised` is the conversion rate. `promised - asked` counts documents Discord read without
asking for the video. `asked - served - refused` counts hang-ups, and each one pairs with a
`clientDisconnected` invocation row at the same second (below) whose wall time is how long Discord
waited. That pairing is why `video_wait` is written before the wait starts. `dispatched_here` counts
the videos nobody was fetching until `/_media` asked for them. Until 2026-12-25 it also counted requests
that went on waiting because another isolate had the video. `blob3` is `human` on the `video_*` rows, because Discord's
media proxy sends a browser UA on purpose (`src/classify.ts`). `card_promised` carries the duration in
`double2`, so the ceiling can be widened per length, from data instead of argument:

```sql
SELECT quantileExactWeighted(0.5)(double2, _sample_interval) AS wait_p50_ms,
       quantileExactWeighted(0.9)(double2, _sample_interval) AS wait_p90_ms
FROM mbedfx_counters WHERE blob1 = 'yt' AND blob2 = 'video_ok' AND timestamp > NOW() - INTERVAL '24' HOUR
```

### `stage_times`

Since 2026-11-24 one of these rows is written per attempt at a video, failed ones included, to find
where a cold mux's seconds go. Cold Reddit muxes ran 8-11 s and YouTube ones about 11 s, while
Discord stops waiting for the video about 10 s after it reads the card. It is not one of the `mux_*`
rows, so it never affects their average.

| Column | Holds |
|---|---|
| `blob4` | `tracks` (ffmpeg from URLs), `page` (yt-dlp) or, since 2026-12-31, `file`: the Worker copied a finished Facebook video itself and no container was involved. A `page` row right after a failed `file` row is the fallback |
| `blob5` | `ok`, `fail`, `refused` (bytes not stored), or `error` (a second try that never got an answer) |
| `blob6` | `reuse` or `fallback` (Reddit's connection reuse, and whether it had to retry without it), `default`, `page`, or `unknown` from an older container image |
| `blob7` | YouTube `page` rows since 2026-12-25 and Facebook ones since 2026-12-31: `first`, or `retry` for the extra try after a refusal (on YouTube, only a bot-check one) |
| `blob8` | the same rows: why it failed. `bot` is "Sign in to confirm you're not a bot", `download` means YouTube refused the bytes, `format` means nothing it listed could be picked, and `gate`, `empty`, `incomplete`, `timeout`, `pool`, `badsource` and `error` are the `mux_*` outcomes. `none` when it worked |
| `double2` | ms from the Worker's request to the container's answer: boot, queueing and the run |
| `double3` | the container's own run time in ms, or `-1` when unknown |
| `double4` | ms to stream the file into R2 and check it |
| `double5` | seconds the container process had been up, or `-1`. A small number means a cold boot |
| `double6` | YouTube `page` rows with `first` in `blob7`, since 2026-12-25: ms between the time the video's Durable Object alarm was set for and the moment it ran. A reader waits this long before the download starts. Cloudflare says it is usually a few milliseconds and can be up to a minute |

`double2 - double3` is the time spent before the run started.

```sql
SELECT blob1 AS platform, blob4 AS route, blob6 AS variant,
  SUM(_sample_interval) AS n,
  SUM(double2 * _sample_interval) / SUM(_sample_interval) AS fetch_ms,
  SUM(double3 * _sample_interval) / SUM(_sample_interval) AS run_ms,
  SUM(double4 * _sample_interval) / SUM(_sample_interval) AS r2_ms
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' DAY AND blob2 = 'stage_times' AND blob5 = 'ok'
GROUP BY platform, route, variant
```

A YouTube mux that YouTube's bot check refuses is tried once more at once, on another container
(`MuxTurn`, `src/muxpolicy.ts`), so one mux can leave two `stage_times` rows. Since 2026-12-31 a refused Facebook
mux is too, whatever the refusal said, but without the pause described below. The `mux_*` rows still
count it once, by how it ended, and `mux_ok`'s milliseconds include the refused try. If the
second try fails too, the video is paused for 45 seconds (`MUX_REFUSED_PAUSE_MS`). Its cards still count
`card_degraded`, with no `mux_*` or `stage_times` row beside them, because nothing was started.

A mux that runs in a request is cut off by Cloudflare 30 seconds after the response, and then it writes no
row at all. Bluesky, Reddit and the other platforms are still muxed that way. YouTube was until 2026-12-25,
so the slowest tries are missing from its earlier rows.

```sql
-- How often YouTube's bot check refuses, and how often the second try gets through.
SELECT blob7 AS turn,
  SUM(_sample_interval) AS tries,
  sumIf(_sample_interval, blob5 IN ('ok', 'refused')) AS worked,
  sumIf(_sample_interval, blob8 = 'bot') AS bot_check
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob1 = 'yt' AND blob2 = 'stage_times' AND blob7 IN ('first', 'retry')
GROUP BY turn
```

### `phase_times`

Since 2026-12-26 a YouTube mux writes one of these beside each `stage_times` row, a refused try included. It
splits the container's run time by what yt-dlp was doing. On 2026-12-25 containers less than two minutes old
took 22 to 31 s a mux where older ones took 8 to 16 s, and `stage_times` couldn't say on what. A mux whose
container never answered, timed out or gave back a broken file writes only the `stage_times` row. So does one
from an image that doesn't send the `x-mux-phases` header yet.

| Column | Holds |
|---|---|
| `blob4` | the container slot, `s0` to `s3` |
| `blob5` | `ok`, or `fail` when yt-dlp gave up |
| `blob6` | the Cloudflare location the container runs in, such as `ewr14`, or `none` |
| `blob7`, `blob8` | the turn and the reason, as in `stage_times` |
| `double2` | the whole run in ms. `double4` to `double9` add up to it |
| `double3` | seconds the container process had been up when the run ended |
| `double4` | starting yt-dlp, up to its first line |
| `double5` | YouTube's page and player requests |
| `double6` | solving the JS challenge |
| `double7` | waiting for the ad in front of the video: what is left of it when the download is ready to start, not its length (see below) |
| `double8` | connecting to the video servers and downloading |
| `double9` | ffmpeg putting the file together |
| `double10` | bytes in the finished file, `0` on a `fail` |
| `double11` | a fixed CPU loop just before the run, in microseconds. Higher is a slower CPU |
| `double12` | microseconds to read 1 MB of the image from disk, as the run starts. A read that stalls gives a very high one, and `-1` means it wasn't back by the end. In a new container it can share the disk with Deno being put together |
| `double13`, `double14`, `double15` | ms of CPU time spent working, waiting for the disk, and taken by the host for others, over the run and the whole container |
| `double16` | ms the container was held back by its CPU limit during the run |
| `double17` | that limit, in percent of one CPU |
| `double18` | the most jobs that ran in the container at once during this one, itself included: muxes of any platform, metadata calls and `/_clients` |

yt-dlp fixes the moment a download may start when YouTube's player answers: after the ad, or once it can be
skipped. It then solves the JS challenge and sleeps through what is left, so a slower challenge shortens
`double7` without making the run any faster. With the challenge slowed by 6 s in a test, the wait went from 3 s to 0
and the run from 9.4 to 13 s. Read `double7` next to `double6`. A `0` can mean no ad, or one that was already over.

A number the container couldn't read is `-1`, and `double18` above `1` means the mux shared its CPU.

Two queries show whether slow runs are ads. The first lists every run over 20 seconds and how much of it was the
wait. The second puts them beside all the others:

```sql
SELECT timestamp, blob4 AS slot, blob6 AS location, double2 AS run, double7 AS wait,
  round(100 * double7 / double2) AS wait_percent, double6 AS js, double8 AS dl,
  double10 / 1000000 AS mb, double18 AS jobs
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob1 = 'yt' AND blob2 = 'phase_times' AND blob5 = 'ok' AND double2 > 20000
ORDER BY timestamp
```

```sql
SELECT if(double2 > 20000, '4: over 20 s', if(double2 > 15000, '3: 15-20 s',
    if(double2 > 10000, '2: 10-15 s', '1: under 10 s'))) AS runs,
  SUM(_sample_interval) AS n,
  sumIf(_sample_interval, double7 >= 7000) AS long_waits,
  sumIf(_sample_interval, double18 > 1) AS shared_cpu,
  quantileExactWeighted(0.5)(double7, _sample_interval) AS wait,
  quantileExactWeighted(0.5)(double6, _sample_interval) AS js,
  quantileExactWeighted(0.5)(double8, _sample_interval) AS dl,
  quantileExactWeighted(0.5)(double2 - double7, _sample_interval) AS run_without_wait
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob1 = 'yt' AND blob2 = 'phase_times' AND blob5 = 'ok'
GROUP BY runs ORDER BY runs
```

In a Preview without an account on 2026-12-26, six of 54 runs took over 20 seconds. Four of them had waited 12 to
14 s, and the other two were slow downloads. In North America 37 of 42 muxes waited 2 to 5 s and five waited 12 to
14. In Taipei all 12 waited `0`, and their downloads were slower. 7 seconds sits in that gap, low enough that a
long ad still counts after a slow JS challenge.

The third query compares new containers with old ones. The container's age when the run began is
`double3 - double2 / 1000`. Expect `old` to be nearly empty: containers stop after five idle minutes since
2026-12-26, so one only gets past ten if requests keep coming.

```sql
-- Containers under two minutes old and over ten. Long waits are counted, because a median would hide them, and
-- per location, because some get no ads.
SELECT if(double3 - double2 / 1000 < 120, 'young', 'old') AS age, blob6 AS location,
  SUM(_sample_interval) AS n,
  sumIf(_sample_interval, double7 >= 7000) AS long_waits,
  quantileExactWeighted(0.5)(double2, _sample_interval) AS run,
  quantileExactWeighted(0.5)(double2 - double7, _sample_interval) AS run_without_wait,
  quantileExactWeighted(0.5)(double4, _sample_interval) AS start,
  quantileExactWeighted(0.5)(double5, _sample_interval) AS api,
  quantileExactWeighted(0.5)(double6, _sample_interval) AS js,
  quantileExactWeighted(0.5)(double8, _sample_interval) AS dl,
  quantileExactWeighted(0.5)(double9, _sample_interval) AS ffmpeg,
  quantileExactWeighted(0.5)(double10, _sample_interval) / 1000000 AS mb
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob1 = 'yt' AND blob2 = 'phase_times' AND blob5 = 'ok' AND double18 = 1
  AND (double3 - double2 / 1000 < 120 OR double3 - double2 / 1000 > 600)
GROUP BY age, location ORDER BY age, location
```

The fourth is for watching the containers with two vCPUs, which mbedfx.app has had since 2026-12-27.
YouTube's bot check goes by place. It refuses some places nearly every time, and in the test below a
stopped container was always replaced in the same place.

That day each of 32 videos went to a fresh container with one vCPU and to a fresh one with two, in two
Previews. Both results are known for 31 of them: two vCPUs met the bot check in 9 and one vCPU in 8. By
place it was 2 against 2, and each size had one place that was refused every time, ord14 with two and
iad14 with one. The places differ, and no difference between the sizes showed. A moderate one could have
been missed, because the test saw only nine places, five with two vCPUs and four with one. Two more videos
failed with two vCPUs only, in dfw17 and dfw20, and these rows don't say why. If those were refusals too,
it was 11 against 8.

```sql
-- YouTube's failures by place and CPU limit: 100 is one vCPU, 200 is two.
SELECT blob6 AS location, double17 AS cpu_limit,
  SUM(_sample_interval) AS tries,
  sumIf(_sample_interval, blob8 = 'bot') AS bot_check,
  sumIf(_sample_interval, blob5 = 'fail' AND blob8 != 'bot') AS other_failures
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY AND blob1 = 'yt' AND blob2 = 'phase_times'
GROUP BY location, cpu_limit ORDER BY location, cpu_limit
```

Go back to `standard-2` if 15 or more of the first 50 tries at `200` are bot checks and they come from at
least two places. All of them in one place can be one bad address, and one vCPU gets those too. Cloudflare
keeps five instances placed, so one such place is about a fifth of the tries. Two can be bad luck at
either size, so compare afterwards: if the rate stays high on `standard-2`, the size wasn't the cause.
Refusals come in waves, and one vCPU has had bad days. On 2026-12-23, 56 of 96 YouTube muxes failed, and
26 of 59 the day after, for reasons that weren't recorded yet. A container that never started or timed out
isn't in this query. It is a `pool` or `timeout` in `blob8` of `stage_times`.

There is little to compare with. With one vCPU these rows cover only the first hours of 2026-12-27: 16 tries and 3
bot checks, all in yyz04. `stage_times` has the reason since 2026-12-25, without the place: 117 tries, 21
bot checks and 6 other failures, most of them before the containers were kept in North America.

### `card_gave_up`

A render drew the poster because the mux alarm had already used every attempt on this video in the
last six hours (`MUX_GIVE_UP_WINDOW_MS` in `src/muxpolicy.ts`). It is counted per render, with a real
client in `blob3` and `0` in `double2`, the same shape as `card_degraded`. These renders used to be
`card_degraded` rows, so read the two together; `card_degraded / ok` alone would improve without
anything getting better:

```sql
SELECT blob1 AS platform,
  SUM(IF(blob2 IN ('card_degraded', 'card_gave_up'), _sample_interval, 0)) AS still,
  SUM(IF(blob2 = 'ok', _sample_interval, 0)) AS ok
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY AND blob3 = 'discord'
GROUP BY platform
```

### Reading `card_degraded`

**`mux_ok` can be high while every card is still a picture.** The two counters answer different
questions, and this row exists so that nobody can confuse them.

**Since 1.15.0 the yt head still degrades by design while the document promises the player**, so on
`blob1='yt'` the `card_degraded / ok` ratio below no longer reads as the first-paste failure rate.
For YouTube, read the funnel above; this section still holds for every other platform.

`mux_ok` says the container produced bytes and R2 stored them. `card_degraded` says the render gave up
waiting and served the poster still instead of the player. A mux that finishes at T+40s is both: a
`mux_ok`, and a card that has already been frozen. Discord caches an embed permanently in the message
it was pasted into, so that reader never sees the video, whatever happens afterwards.

Before this row existed the degrade was counted nowhere, and the render that produced it went on to
fire `ok`, so the dataset reported the first-paste failure as a success.

It is deliberately not a `mux_*` row. Unlike a mux, a degrade belongs to exactly one render for exactly
one audience, so it carries a real `blob3`. It also leaves `double2` unset. A `mux_`-prefixed name
would have falsified both columns and silently poisoned the `avg_ms` average in the mux query above.

Two rewrites are deliberately excluded: a video past `MUX_MAX_SECONDS`, and a live or scheduled
broadcast (added 2026-08-29). Neither ever calls the container and neither can ever succeed.
Counting them would put a permanent floor under the ratio, made entirely of videos that are too long
and of news channels that stream around the clock.

```sql
-- The first-paste failure rate, per platform. This is the number the mux alarm has to move.
SELECT blob1 AS platform,
       SUM(IF(blob2 = 'card_degraded', _sample_interval, 0)) AS degraded,
       SUM(IF(blob2 = 'ok', _sample_interval, 0)) AS ok
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '24' HOUR
  AND blob3 = 'discord' AND blob2 IN ('card_degraded', 'ok')
GROUP BY platform ORDER BY degraded DESC
```

The first time anyone ran it, on 2026-08-29, it read 336 degraded against 583 ok over all time for
`blob1='yt'`, `blob3='discord'`. Every other platform together contributed 5 degrades.
`docs/research/2026-08-29-the-1500ms-crawler-cut.md` sets this ratio beside the `mux_*` distribution
above, with the queries for both. Three caveats apply before the number is quoted anywhere.

*The smoke cron is in the `ok` denominator.* `SMOKE_CLIENT` is `'other-bot'` so that a monitor never
dilutes reader traffic, but that covers only the outer `smoke_ok`/`smoke_fail` pair. The inner render
is driven with a Discordbot user-agent, so every tick fires `ok` with `blob3='discord'`. At two ticks
an hour that was roughly 38 of the 144 `ok` rows in one measured day, and the YouTube check runs off a
warm R2 object, so it can never contribute a degrade. The cron biases the published ratio downward,
and more so when traffic is thin. Before quoting a ratio, either give the inner render a client class
of its own or subtract the cron's known rate.

*Two interventions now move it*: the MuxRunner alarm (2026-08-23) and the raised YouTube crawler
budget (2026-08-29). The alarm heals a later paste and the budget aims at the first, but the ratio
moves for either, so on its own it cannot say which one worked. Cut it by day and read it beside the
deploy dates.

*It cannot see the failure a raised budget risks.* A degrade is a card we rendered; an abandon is
Discord hanging up before we answer. Only degrades are countable here, so a budget that loses more
cards than it wins would look like an improvement. Pair the ratio with client disconnects on the
activity route. To decide whether a budget can win, read the `mux_*` distribution above instead of
this ratio.

### The component-embed paste (`/_wait/e`, 2026-11-26)

This experiment is over and its route is gone. It ran for one day, to learn what Discord draws when a
head carries a component embed beside the activity link. The owner pasted an X video post and a
Bluesky post with four pictures in the Discord mobile app, each as today's head (`v=0`), today's head
with a component embed (`v=1`), and the component embed without the activity link (`v=2`).

Discord drew the component card for `v=1` and `v=2` on both posts. The rows showed three `700`
fetches for the X post at 23:13 UTC and no `701` row at all, so with a component embed in the head
Discord never fetched the activity document. The component embed replaces the activity card. On the
video it showed a blank tile with a play button instead of the poster frame (the video still played
when tapped), and the footer with the site name and date was gone. The Bluesky `v=0` paste drew its
card from the document but left no `700` row, and nobody has worked out why.

Since that paste, the Discord head of a post with more than four pictures and no video carries a
component embed built to look like the activity card, with up to nine pictures in a 3x3 grid, and
every other head is unchanged (`src/render/componentembed.ts`). Nothing writes `700` or `701` any
more.

Those rows carry the post's platform (`x` or `bs`) in `blob1`, where every other wait row has `none`.
To read them, write the codes as floats. `double2` is a Float64 column, and Analytics Engine refuses
`double2 IN (700, 701)` with "IN expression types must be consistent". This form works:

```sql
SELECT blob1 AS platform, blob2 AS path, double2 AS code,
       intDiv(toUInt32(timestamp), 60) * 60 AS minute, SUM(_sample_interval) AS fetches
FROM mbedfx_counters
WHERE blob2 IN ('wait_api', 'wait_users') AND double2 IN (700.0, 701.0)
GROUP BY platform, path, code, minute
ORDER BY minute
```

Analytics Engine keeps three months of rows, so these run out around the end of February 2027.

---

## Connecting to the SQL API

Reads go through the account-level Analytics Engine SQL API, separate from the write-only `AE`
Worker binding.

```sh
CF_ACCOUNT_ID="<the 32-character account id from the dashboard>"
CF_API_TOKEN="<a Custom Token: Account | Account Analytics | Read>"
API="https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql"
```

The query text is the POST body, with no JSON wrapper and no `query` field. Every POST is billed as
one read query, whatever its complexity and however many rows come back, so a dashboard polling every
10s costs about 8,640 queries a day. A 200 does not distinguish a query that matched nothing from one
that failed; read `rows` in the JSON envelope.

Run `SHOW TABLES` before any `SELECT`. A dataset does not exist as a table until the first data point
lands, and the docs don't say what a `SELECT` against a table that was never created returns.

```sh
curl -s "$API" -H "Authorization: Bearer ${CF_API_TOKEN}" --data "SHOW TABLES"
```

Cloudflare's SQL reference leaves these undocumented:

- the write-to-query visibility lag. Write a test point, query it immediately, and nothing may come
  back even though the binding is fine;
- the default row limit. Put an explicit `LIMIT` on exploratory queries, or an undocumented one
  decides where results stop;
- quoting syntax for table or column names. It is irrelevant for `mbedfx_counters`, a plain
  identifier, and unknown for any dataset named with a hyphen or a dot;
- the accepted `Content-Type`, whether `GET` works, a body size limit, a query timeout, rate limits
  distinct from the billed quota, and the error-response shape.

The docs show `--data` with an `Authorization` header and say success is a 200.

---

## Traps that make a query wrong

Each of these returns a wrong number instead of an error.

### Sampling

`COUNT()` counts stored rows, not events. Analytics Engine samples twice: at write time when points
arrive too fast into one index, and again at read time when a query is too complex. Each stored row
carries `_sample_interval`, the number of original rows it stands for.

| Do not write | Write |
|---|---|
| `SELECT COUNT()` | `SELECT SUM(_sample_interval)` |
| `SELECT SUM(double1)` | `SELECT SUM(_sample_interval * double1)` |
| `SELECT AVG(double1)` | `SELECT SUM(_sample_interval * double1) / SUM(_sample_interval)` |
| `quantile(0.5)(col)` | `quantileExactWeighted(0.5)(col, _sample_interval)` |

The interval varies per row, and Cloudflare's docs say explicitly that multiplying a `COUNT()` by a
constant factor does not work. Read-time sampling responds to query cost, so a longer window makes a
naive `COUNT()` under-report more, and on a chart that looks exactly like a traffic decline.

mbedfx rows have been seen sampled: `_sample_interval` read 1 to 12 in the first window queried on
2026-08-29, and 2-5 on the half-hourly smoke burst. What `index1` holds when no `indexes` array is
passed has not been checked; Cloudflare's docs only ever describe the index as present. The query
under [Is any of this being sampled](#is-any-of-this-being-sampled) shows the current intervals and
answers the `index1` question too. At low volume
`_sample_interval` may be uniformly `1`, which agrees with `COUNT()`. Use `SUM` anyway, because that
agreement can stop holding without any change to the written data.

### The dataset rename

The dataset was renamed from `fxeverything_counters` to `mbedfx_counters` on 2026-08-01 (commit
`99e88f8`), and a rename doesn't migrate rows. As of 2026-08-03 `mbedfx_counters` holds at most about
two days of data, so every `INTERVAL '7' DAY` example below returns a partial window that looks like a
traffic collapse.

The comment on `analytics_engine_datasets` in `wrangler.production.jsonc` records that the historical
counters "stay in `fxeverything_counters` and are still queryable there". Neither table has been
confirmed to exist, and one `SHOW TABLES` call settles both. The Worker was renamed in the same
commit, and the repo has no evidence that the old script ever deployed and wrote a point. Retention
is three months either way, so anything before 2026-05-03 is gone whichever table held it.

Cloudflare's limits page says, verbatim, "Data written to Workers Analytics Engine is stored for three
months". It does not say whether that means 90 days, 92, or calendar months, whether expiry is exact
or lazy, or what a query reaching past the window returns, so don't convert it into a day count.

### Stacked counters

`fetch_fail` is a superset. Every gate counter and every `assert_fail` is counted on top of it by
design (the `Outcome2` docstring, `src/analytics.ts`), so one age-gated Instagram request can emit
five points: `assert_fail`, `age_restricted`, `pool_unused`, one `login_` outcome, and
`fetch_fail`. A total across `blob2`
is therefore not a request count; compare named pairs instead.

Two counting rates also mix. Counters inside `liveFetchPost` (`src/worker.ts`) fire once per
post-cache miss. The route-level ones (`ok`, `media_hit`/`media_miss`, `api_hit`/`api_miss`,
`fetch_fail`, `ambiguous`, `notfound`, `api_bad_id`) fire once per request, from `renderPostRoute`,
`serveDirectMedia` and `handle()`. A ratio across the two groups compares unlike things. (Those three
functions used to be cited by line range, but `src/worker.ts` gained 460 lines on 2026-08-29 and the
range stopped pointing at any of them, so this file cites `src/` symbols by name throughout.)

---

## The counters

Most of these mean nothing as absolute numbers, and several mislead when read alone.

| Counter | What a rise means | Read against |
|---|---|---|
| `ok` | A card was rendered and served. The health denominator. | nothing |
| `assert_fail` | The page didn't answer: upstream changed shape, blocked mbedfx, or served a decoy. Not "the post is gone". On `ig`, the only way to see the HTTP-200 decoy (599 KB in July 2026, 538 KB on 2026-11-26). On `pn` it has two sources since 2026-11-25: the pin fetch, and the pin.it shortener giving no redirect at all. If pasted `/pin/…` links still draw cards, the rise is the shortener's. | `fetch_fail`; on `yt`, `ok` (the ratio is the oembed-miss rate); on `dm`/`st`/`im`, `meta_timeout`; on `ig`, `embed_ok` |
| `embed_ok` | An Instagram post read whole from its `/embed/captioned/` page, the first stage, once per post-cache miss (since 2026-11-26). Every other `ig` counter is a failure or a recovery, so this is the one direct count of posts the embed page carries. `copyright_recovered` and `copyright_remux` fire only after it, and so does `copyright_gql`, except on the full-page path. The scheduled check's Instagram post never writes it, because its embed is broken, but it adds an `assert_fail` on every tick. | `ig` `assert_fail`: `embed_ok / (embed_ok + assert_fail)` is the embed's share. Not `ok`, which counts per request |
| `meta_timeout` | Our fault, not the upstream's: the container metadata call was still extracting when our budget ran out. Fires on `dm`/`st`/`im`, where that call is the card, so the reader got the generic "couldn't load" for a post that is fine. The result lands in R2 under `waitUntil` a moment later, so the next unfurl is a warm hit and a re-paste heals; a first paste does not. | `assert_fail` on the same platform: this one is a budget to fix, that one an upstream that moved |
| `fetch_fail` | The generic failure card was served. Subtract the named failures to leave the ones with no name. | everything below that stacks on it |
| `age_restricted` | An age wall (🔞). Every emitter reads a positive signal out of the platform's payload; none infers a wall from missing tags. | `pool_unused`, same platform |
| `private` | A login or private wall (🔒). Instagram's is the one inferential emitter, and has produced a false 🔒 from datacenter egress once. | `fullpage_recovered`, which must move the opposite way |
| `pool_unused` | A credential pool is set and the gate held anyway. Means something different on each of three platforms, below. | `age_restricted`/`private`, same platform |
| `login_recovered` / `login_dead` / `login_miss` | A logged-in read on `ig` or `x`, one point per read made (since 2026-11-29, `igLoggedIn` and `xLoggedIn` in `src/worker.ts`). A read is due only after the platform itself called a post age-restricted (on `x`, the guest query's "Age-restricted adult content" or `NsfwLoggedOut`), and only while the pool holds an account. Each Worker instance reads a post at most once every 15 minutes, and on a custom domain the colo shares that limit through the Cache API. `login_recovered`: the post was drawn as an ordinary card, and no gate counter or `pool_unused` was written for it. `login_dead`: the answer says the session ended, so an account needs replacing. On `ig` that is a redirect to the login page, a checkpoint or a suspension, `login_required`, `challenge_required`, or `require_login` without a rate-limit message. On `x` it is error code 32, 64 or 326, or a redirect to the login page. `login_miss`: no card for any other reason, such as a timeout, a rate limit, an HTML page where JSON belongs, a refusal that names no session problem, or, on `ig`, a video post that came back without its video (most likely an account under 25). | `pool_unused` on the same platform, which counts the 🔞 cards the read didn't replace |
| `login_withheld` | `x` only (since 2026-11-29). An X account that works got the age gate back: a reason starting `Nsfw` (yt-dlp names `NsfwViewerHasNoStatedAge`), or the same age tombstone a guest gets. The fix is the account's birth date or its sensitive-media setting, not the secret (`docs/CREDENTIALS.md`). The instance skips that account for 15 minutes. Something wrong with one tweet (a video with no playable file, another tombstone) is `login_miss` instead and skips no one, and a gated tweet with no media of its own is drawn as a card. Nobody has seen this answer yet, so read it as a guess at X's shape. | `x` `login_recovered` and `login_dead` |
| `login_capped` / `login_late` / `login_nojar` / `login_benched` | A logged-in read was due and wasn't made, so the 🔞 card went out without spending an account (since 2026-11-29, `ig` and `x`; `login_benched` on `x` only). `login_capped`: the instance had made 3 reads in the last minute or 20 in the last hour, across all posts. `/_card` and `/_api/v1` are public, so this is someone naming gated posts in bulk, or a viral wave. `login_late`: under half a second of the request's time budget was left when the read came up. `login_nojar`: on `ig`, no account in `IG_ACCOUNTS` has an Instagram `sessionid` in its jar; on `x`, no `X_ACCOUNTS` entry holds both `auth_token` and `ct0` in a form a header can carry. Either way, fix the secret. `login_benched`: the instance had skipped every `X_ACCOUNTS` account, as dead, withheld or resting after a rate limit, so read the `login_dead` and `login_withheld` beside it. | `login_recovered` on the same platform: when it stays flat, whichever of these is climbing says why |
| `media_hit` / `media_miss` | On `/_media/`, cache-hit vs an upstream fetch. The miss/hit ratio is the fetch-amplification alert. | each other |
| `api_hit` / `api_miss` | The same for the Mastodon-spoof callbacks. Separate from `media_*`: a second traffic class in those counters would blind the amplification alert. | each other |
| `api_bad_id` | A spoof-shaped callback whose `{id}` did not decode. Kept out of `notfound`, where domain-wide 404s are noise, because this one says Discord's callbacks are arriving mangled. Always `blob1='none'`. | nothing |
| `ambiguous` | A chooser card was served. `blob1='none'` is the free router-level chooser, `blob1='tt'` one that cost an upstream fetch. The split separates a wave of Threads links from TikTok blocking mbedfx. | nothing |
| `notfound` | `blob1='none'` is a domain-wide 404 (noise). `ms`/`mk`/`pt` is an upstream 404/410, counted here so a deleted post does not inflate `assert_fail`. `yt` (since 2026-12-23) is an id YouTube's oEmbed says has no video, counted when YouTube is asked and not again while a confirmed answer is remembered (15 minutes, per Cloudflare location). It stays out of `assert_fail` and the Innertube pair. A burst of these is usually a scanner trying 11-character paths such as `/credentials`. | nothing; on `yt`, `fetch_fail` where the route counts one |
| `copyright_gql` / `copyright_recovered` / `copyright_remux` | The three Instagram copyright recoveries, cheapest first. The signal is the ratio across all three. | each other, and `ig`/`ok` |
| `fullpage_recovered` | The primary surface failed but the full page carried the whole post. On `ig`, every count is a post that would previously have shown a false 🔒. Since 2026-10-14 it counts only the Instagram posts `graphql_recovered` could not answer. | `private` |
| `reel_age_gated` | An Instagram reel drawn as its cover with "🔞 Age-restricted on Instagram", because no recovery found its video and Instagram's oEmbed gate answer called it age-restricted (`instagramAudienceGate`, since 2026-10-30). Not a gate counter: the card renders, so it does not stack on `fetch_fail`. | `fullpage_recovered`, which counted each of these too |
| `graphql_recovered` | An Instagram post whose embed failed, drawn whole from the shortcode GraphQL query before the full page was asked for. Added because the full page is refused to Cloudflare's egress in bursts (302 then 429), and nothing measured whether the query is refused in the same windows. Since 2026-11-24 two queries can answer, PolarisPostRootQuery first and the logged-out query second. This counts both, and `gql_loggedout` says how many came from the second. | `fullpage_recovered` and `ig` `fetch_fail`, which should fall as it rises |
| `gql_loggedout` | The logged-out GraphQL query gave the answer an Instagram card was drawn from (since 2026-11-26). It's counted on top of `graphql_recovered` or `copyright_gql`, whichever that card counted, so those two still count every GraphQL card. Every `/_igprobe` run since 2026-11-24 has found the old query answering "Rate limit exceeded" to Cloudflare's egress, so expect this to match the other two added together. If it falls below them, the old query is answering again. If all three drop to zero while `fullpage_recovered` climbs, the logged-out query is refused too, which is how the 11-19 outage looked. | `graphql_recovered + copyright_gql`; the difference is the old query |
| `plugin_recovered` / `caption_recovered` | The second and third Facebook post surfaces. `plugin_recovered` is Meta's embed fragment, which measured 33 of 35 sampled post urls on 2026-08-12 and carries every `/photo/?fbid=` url the page surface answers with a login wall. `caption_recovered` is the narrow last resort (a page with a byline and a caption and no `og:image`), answers 2 of those 35 and fires on 1 of them, because the plugin reaches the other first and returns before this read runs. Expect it to stay small. | each other, and `fb`/`ok` |
| `page_video` | A Facebook video drawn from its own page because yt-dlp gave no details (since 2026-12-31). `double2` is 0 when yt-dlp was still working as our budget ran out, and 1 when it refused. Before that date these counted as `fullpage_recovered` or `plugin_recovered`, and the reader got a photo with no video coming. More 0s mean yt-dlp is slow, because of the container or because Facebook answers it slowly, as it does for some reels (7 to 9 s, measured 2026-12-31). More 1s mean Facebook is turning the container away. | `mux_ok` on `fb`: the video itself can still arrive; `meta_timeout`, the same event as a 0 on `dm`/`st`/`im` |
| `body_feed` / `body_crawler` / `body_archive` / `body_cut` / `body_none` / `body_unknown` | Where a Reddit post's body came from when its embed page carried none (picture, gallery, video, link and crosspost posts; `src/platforms/reddit/caption.ts`), once per post-cache miss on `rd`. `feed` and `crawler` are Reddit's whole text, `archive` the Arctic Shift archive completing a body Reddit cut (on the embed path, the one outcome that sent a post id to a third party; on the archive path every card already has, see `embed_refused`), `cut` Reddit's text ending in `…`, `none` a post with no body. Counted on the archive path too, for every card whose body is not `[spoiler]`. `body_unknown` rising means Reddit stopped answering Worker egress on its crawler page, and every such card has quietly lost its caption, and every crosspost of a Reddit video its video (the poster is that page's og:image). | each other; `body_archive` against `body_feed` (the feed's one-request-per-minute ration being spent by other tenants) |
| `embed_refused` | embed.reddit.com refused the request (its block page, or a 403, 429 or 5xx with no post in it) rather than answering about the post, once per post-cache miss on `rd`, so the card went to the archive path: the Arctic Shift archive's record, rendered only when Reddit's live crawler page shows the same title (`src/platforms/reddit/normalize.ts`, "Archive path"). Every such miss sends the post id to that third party. Added 2026-10-25; the block began on 2026-10-22 and only the scheduled check noticed. Falling to zero means Reddit lifted the block and the full embed render is back by itself. | `assert_fail` on `rd` beside it: a refusal the archive could not carry either (no record yet, the archive or the crawler page down, or a title Reddit no longer shows) |
| `container_again` | A container stopped in the middle of a request, or just before it, and the second try worked (`src/container.ts`). Platform and client are `none`. Added 2026-12-26. A failed second try writes no row of its own. | the rollouts list: a few around a deploy are normal, a steady trickle means containers are crashing |
| `relay_ok` / `relay_fallback` | A Reddit request through the owner's relay on Google Cloud Run (`src/platforms/reddit/relay.ts`, `relay/server.mjs`), one per request, on `rd` with client `none`: the embed page, the archive and the feed go through it once `REDDIT_RELAY_URL` and `REDDIT_RELAY_KEY` are set. `relay_ok` is an answer the relay marked as the upstream's; `relay_fallback` one it could not give (a wrong key, the relay down or slower than 2.5 s, Cloud Run's own error page), after which the request went direct. Added 2026-10-26. A failing relay falls back silently by design, so `relay_fallback` rising is the only sign of it: those cards are back on the rate-limited archive path. | each other; `embed_refused` falling once the relay carries the embed page, if Reddit serves that address |
| `link_ok` / `link_fail` / `link_pending` | A Reddit link post's linked post, per render (`linkedFor`, `src/worker.ts`): its media went on the card, it came back empty, or it missed the render's budget. Either of the last two leaves the card uncached unless the linked post is behind a private or age wall, so the next render asks again. A composed card's `card_degraded` is counted under `rd`, beside its `ok`; its `card_promised` under the video's platform, beside `video_ok`. | each other; `link_pending` against `link_ok` is the share of first pastes that lose the video to the extra fetch |
| `translated` / `translate_fallback` | Which engine served a translation, Google or Workers AI as the fallback. One row per engine answer, so one paste can write two. Since 2026-12-23 `blob4` says which render asked. | each other |
| `smoke_ok` / `smoke_fail` | The scheduled self-check: did a known post on this platform still render a real card (and, on `yt` and `th`, one with a player in it)? Read per platform. | each other |
| `translate_pending` | A render whose translation lost its deadline race or, since 2026-12-23, whose engines gave nothing by then. That document went out untranslated and uncached, so every unfurl of that post re-runs the full render until the R2 entry lands. It counts renders, and a paste is two. | [its own section](#reading-translate_pending), split by `blob4` |
| `translate_pending_en` | A `translate_pending` that turned out to have nothing to translate (the post was English, or the model gave the author's words back unchanged), so nothing was missing from its card. Since 2026-12-23. | Subtract it from `translate_pending` on the same `blob4` |
| `translate_none` | An engine call that came back with nothing: the model errored, replied with no text or in a shape the code doesn't read, or Google refused and there is no model. Nothing is stored and the card isn't cached, so the next paste asks again. It counts calls and says nothing about the card. Since 2026-12-23. | `translated` + `translate_fallback`. Before the model stopped reasoning first, 61 of about 290 refused posts ended this way |

### `pool_unused` by platform

| `blob1` | What it means |
|---|---|
| `x` | A real signal since 2026-11-29 (the X arm of `liveFetchPost`, `src/worker.ts`). It counts a 🔞 card served after X's own age verdict while `X_ACCOUNTS` holds an entry with both `auth_token` and `ct0`. A tweet the logged-in read drew doesn't count, so it falls as the pool works, and the `login_` outcomes say why a read failed or wasn't made. 🔒 cards, and the 🔞 card an empty tombstone gets, don't count: no account is spent on those, so `age_restricted` less `pool_unused` is the 🔞 cards no account could have helped. Unlike `ig`, every `pool_unused` here has a `login_` point beside it except a tweet read in the last 15 minutes (memo or marker): an instance with every account skipped writes `login_benched`. Before 2026-11-29 nothing spent the pool, and this row counted every 🔞 and 🔒 card while it was set. |
| `yt` | A real fault (the YouTube arm of `liveFetchPost`, `src/worker.ts`). The jar went with the container extract and the extract still selected no format (`formatSelected: false` on the record, since 2026-11-29): the accounts are signed out, rate-limited, flagged or not allowed to see the video, and need rotating. A jar that plays the video isn't counted. |
| `ig` | A real signal since 2026-11-29 (the Instagram arm of `liveFetchPost`, `src/worker.ts`). It counts a 🔞 card served while `IG_ACCOUNTS` holds an account, on either age wall (`age_restricted` or `reel_age_gated`). A gated post the logged-in read drew doesn't count, so it falls as the pool works. The `login_` outcomes say why a read failed or wasn't made. A `pool_unused` with none beside it is a post already read in the last 15 minutes (by that instance, or in that colo on a custom domain), or a pool whose every account was found dead in the last 15 minutes. Before 2026-11-29 the jar reached only the container, so this row meant the credential was in the wrong place. |

### Zeros that do not mean health

- `rd`/`private` only fires on the Reddit OAuth fallback, which runs only when `REDDIT_CLIENT_ID` and
  `REDDIT_CLIENT_SECRET` are set.
- `pool_unused` needs a non-empty matching account secret, and for `x` an entry carrying both
  `auth_token` and `ct0` (`twitterAccounts`, `src/credentials.ts`). An unparseable secret counts as an empty pool.
- The `login_` outcomes need `IG_ACCOUNTS` or `X_ACCOUNTS` set and that platform's own age verdict to
  fire on. A gated post viewed again within 15 minutes on the same Worker instance, or in the same
  colo on a custom domain, adds nothing to them. On `x` neither does a padded id (`0` before a real
  one), which is never read. The X age verdict is an English string read from a laptop: if X words it
  in another language for Cloudflare's egress, every `x` `login_` column and `x` `pool_unused` stay at
  zero beside a steady `age_restricted`, and the text needs measuring again from a Worker.
- `copyright_gql` depends on a `doc_id` Meta rotates.
- Every counter is zero if the `AE` binding is absent from the deployed bundle.
  `env.AE?.writeDataPoint` is optional-chained inside `count()` and `countMux()`
  (`src/analytics.ts`): a deploy without it writes nothing and neither throws nor logs, so
  "zero rows" can mean "no traffic" or "no binding". `analytics_engine_datasets` in
  `wrangler.production.jsonc` declares the binding, but prod can diverge from `main` here, and the
  deployed bundle has not been checked.

### Known defects in the write shape

No query works around these.

- `media_hit`/`media_miss` carry two meanings. On the `/_media/` arm of `handle()`, cache-hit vs
  upstream-fetch. On a direct-media request (the `d.` host, matched by `DIRECT_MEDIA_HOST`, or since
  2026-10-04 a trailing `.mp4` on the post url on any host, `Route.direct`), `media_miss` instead
  means the post has no usable media at all, the request answering 404 `no media: this post has
  nothing to serve` inside `serveDirectMedia`. Both write identical blobs: no query separates them,
  and direct-media traffic contaminates the fetch-amplification ratio with nothing in the data to
  mark it. The `.mp4` spelling arrives on the ordinary hosts, so not even the host separates it.
- `ambiguous` with `blob1='tt'` carries two answers since 2026-10-04. A short link TikTok does not claim
  serves the chooser on an ordinary request, and on a direct one (the `d.` host or a `.mp4` suffix) the
  plain-text 404 `no media: this short link could not be resolved to a post`, because a direct url
  promises bytes. Both write the same blobs. Kept deliberately: the split this counter exists for (a
  wave of Threads links against TikTok blocking us) means the same thing on both, and folding the 404
  into `fetch_fail` would break that series.
- The `translate*` rows all say `discord`: `withTranslated` takes no
  client class and passes the literal `'discord'` to `count()` itself. Three callers reach it. Two are
  the seams Discord really does read, where the label is accidentally true: `renderPostRoute`, and
  the activity arm of `handle()` by way of `translationFor`. The third is `describeTarget`, serving
  the converter preview and `/_api/v1`, where the label is false. Never split the translation rows
  by client. `blob4` has said which of the three it was since 2026-12-23.

The `Outcome2` docstring in `src/analytics.ts` still calls `fullpage_recovered` Instagram-only. It
fires for Facebook too, from two sites in the Facebook arm of `liveFetchPost` (`src/worker.ts`), and
a query filtered to `blob1='ig'` under-reports it.

---


### Reading `translate_pending`

A TikTok post rendered no Discord card at all on 2026-08-08. By the time anyone looked, its
translation had landed and every url worked. The only measurable difference from a working post was
the pending state, and nothing recorded whether that state had been rare or constant. Workers Logs
would have answered the question, but they are off on purpose: they persist the pasted url, the IP
and the geolocation, the one thing this whole file refuses to collect. That incident is why this
counter exists.

It counts renders. A cold foreign post is rendered at least twice per paste, once for the head and
once for the activity document Discord fetches about 2 s later, and `blob4` says which one wrote the
row: `head`, `activity`, or `card` for the converter preview and `/_api/v1`. For a post with media
the `activity` row is the one that matters, because Discord draws the card from that document. A
head that loses its race in front of a document that finds the answer in R2 is a translated card.

```sql
SELECT
  sumIf(_sample_interval, blob4 = 'activity' AND blob2 = 'translate_pending')
    - sumIf(_sample_interval, blob4 = 'activity' AND blob2 = 'translate_pending_en') AS untranslated,
  sumIf(_sample_interval, blob4 = 'head'
    AND blob2 IN ('translated', 'translate_fallback', 'translate_none')) AS cold_posts,
  sumIf(_sample_interval, blob4 = 'head' AND blob2 = 'translate_none') AS no_answer
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
```

`untranslated / cold_posts` is roughly the share of first pastes that went out in the original
language. `head` counts every crawler, so Telegram's cards are in `cold_posts` with no document behind
them.

Judge a card by `translate_pending` and leave `translate_none` for judging the engines. A document can
pick up the head's answer from R2 while its own call is still running, and if that call then comes back
with nothing, it writes `translate_none` on `activity` for a card that was translated. A document that
goes out missing a translation always writes `translate_pending`.

Whether Discord also draws a post without media from the document isn't settled here. `CLAUDE.md` says
it uses the head for those, and the `v3` note in `src/render/discord.ts` says it prefers the document
whenever the head links one. If the head is right, `head` pending rows are losses for text-only posts.

#### Rows from before 2026-12-23

They have an empty `blob4`, and this section used to say to divide all of them by `translated` +
`translate_fallback`, with a few percent as healthy. That share sat near half from October to
December, and it mixed three cases. One refused paste wrote two rows. English posts wrote rows with
nothing on the other side: 91 of them against 127 foreign ones in the four weeks to 2026-12-23. Pastes
no engine answered did the same. Don't compare the old share with the query above.

The first-paste rate for those four weeks came from Cloudflare's own records instead: the Worker's
requests to `clients5.google.com` (`workersSubrequestsAdaptiveGroups`), its model calls
(`aiInferenceAdaptiveGroups`), and the times of the `xlate/` objects in R2, matched up by time.
Between 20% and 27% of cold foreign posts went out untranslated. That is inferred from posts with no
other translation request within a minute, and nobody looked at the cards. The upper figure counts 61
refused posts that had nothing stored 45 s later, so their language isn't known. By week, Google
refused 41%, 30%, 12% and 43% of first asks.

The R2 writes were fine throughout. 2,592 answers were in the bucket, back to 2026-10-24, all under
the current generation.

## The self-check

Facebook embeds were broken for up to a week when Meta walled the post surfaces from datacenter
egress between 2026-08-01 and 2026-08-08, and the breakage was found when the owner pasted a link.
The counters would have shown it to anyone who went looking, but nobody had a reason to look.

A cron runs every thirty minutes, renders a list of known posts through this worker's own handler,
and counts whether a real card came back. `src/smoke.ts` holds the list and the assertion; `/_smoke`
runs the same checks on demand and answers JSON.

As of 2026-08-29 there are seventeen checks across sixteen of the seventeen platforms. On the first
day there were six, which left eleven platforms with no detector at all, the same position Facebook
had been in, and nobody would have known which eleven without rendering all seventeen by hand. One
platform is deliberately unchecked, and `SMOKE_UNCHECKED` says why. Streamable returns the failure
card on a cold first render (measured 2026-08-12), and `ST_META_TTL_MS` is 1_800_000 ms, exactly the
cron interval, so a scheduled check would find the meta record freshly expired on almost every tick
and sit permanently on that cold path. A row for it would alarm every half hour while the platform
works, and its only reader would learn to ignore the one instrument that has to be believed when the
Facebook row fires. Dailymotion was excluded alongside it until 2026-08-12, on a rationale this repo's
own constants contradicted (`DM_META_TTL_MS` is 86_400_000, a full day). It is checked now, but read
its note in `src/smoke.ts` before treating a red tick there as an outage: one cold tick a day is the
expected rate. A platform that is neither checked nor excused fails the test suite.

The check asserts on content. Every interesting failure on this service answers HTTP 200, whether it
is the failure card, Meta's login wall or TikTok's 404 page, so a monitor watching status codes would
have reported perfect health for the whole week Facebook was down.

```sql
SELECT blob1 AS platform,
       sumIf(_sample_interval, blob2 = 'smoke_ok')   AS ok,
       sumIf(_sample_interval, blob2 = 'smoke_fail') AS fail
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '24' HOUR
  AND blob2 IN ('smoke_ok', 'smoke_fail')
GROUP BY platform
ORDER BY fail DESC
```

### Reading it

One platform failing while the others pass points at either that platform's upstream or a check url
that has rotted, and both need a person to look. Every platform failing at once points at this
service, not the platforms.

Two rows ask for more than a card, and their `no-video` verdicts point in opposite directions. Both
exist because every Discord head this worker emits carries an activity link unconditionally. The
ordinary assertion was satisfied by the head's own boilerplate, so neither row could go red unless
its platform disappeared.

- `yt` reports `no-video` when the head renders without an `og:video`: a real card with no player.
  That is neither of the two causes above. It is the mux path or the crawler's mux budget, which means
  this service. The YouTube row stayed green through the three weeks in which first pastes were
  structurally unable to carry a player. Expect one or two `no-video` ticks roughly every 60 days, when
  R2's `expire-60d` lifecycle rule sweeps the muxed mp4; the MuxRunner alarm re-muxes it and the next
  tick is green.
- `th` (added 2026-10-04) reports `no-video` when its smoke post, a video, came back as a still.
  Threads has no mux, so this points at the upstream: the server-rendered post did not arrive or was
  not read, and the card fell to the OG fallback. Look at `SSR_PRELOADERS` in
  `src/platforms/threads/normalize.ts` (a rename is what put every Threads post on the fallback,
  unseen, until 2026-10-04) and at Threads throttling from Worker egress. How often that throttle
  fires has not been measured yet, so the row's noise rate is unknown. A red tick is still always a
  card that went out without its player.

`smoke_fail` sitting at zero forever is also what "the cron is not running" looks like, and the
counters alone cannot tell the two apart. Check that `smoke_ok` is climbing, not merely that
`smoke_fail` is flat.

`bs` is two checks, the profile route and a post. The query above groups by platform, so a Bluesky
row reading `ok 1, fail 1` per tick means one of the two broke, and the counters cannot say which.
`/_smoke` names them (`bs:profile`, `bs:post`), and so does the cron's `wrangler tail` line. Every
other platform is one check, so its pair is 1 and 0 or 0 and 1.

### What it cannot tell you

It runs inside the worker it is checking, so it cannot report that the worker is unreachable: DNS, the
route binding, a failed deploy and a Cloudflare incident are all invisible to it. It detects platform
breakage. Treating it as an uptime monitor would be a worse mistake than not having it.

**It also cannot see the container.** On 2026-08-28 the resolver answered every request with
`501 Unsupported method` for roughly forty minutes, so every mux on every platform failed, and the
self-check stayed 17/17 green throughout. There were two reasons. Most checks never reach the
container at all, and YouTube's, which used to, now takes its metadata from Innertube in the Worker
rather than from `yt-dlp` in the container, so the platform most likely to expose a dead resolver had
stopped depending on it. And `cardVerdict` passed any card carrying a title and one thing to draw. A
video degraded to its poster still carries both, so a still and a player got the same verdict.

Since 2026-08-29 the `yt` row carries `expect: 'video'`, and `cardVerdict` answers `no-video` on a
playerless card (`src/smoke.ts`). That fixes the second reason but not the first. The pinned video's
mp4 is durable in R2, and a warm mux is one R2 head, so the row goes green whether or not the
container is running. The only tick that reaches this image is the one that finds the mp4 swept by
`expire-60d`, roughly one in sixty days. A green `/_smoke` therefore means the heads render, not that
the resolver is alive. `/_clients` is the check that reaches the container; run it when the counters
point at the mux and this check says fine.

The check urls are a fixed list of real posts. When one is deleted, that platform fails on every tick
until somebody swaps the entry, and the counter names the platform so you know where to look. Each
entry records the date it was last seen working. `src/smoke.ts` notes three of them as likelier than
the rest to disappear (Imgur's anonymous album, a Pinterest pin, a Lemmy post); read that block before
treating one of those as an outage.

### What a run costs

Measured 2026-08-12 by timing production from outside: a `/_smoke` run with every cache cold took
10.4s for the six checks that existed that morning, and 0.10-0.13s once they were warm. The ten checks
added the same day sum to 6.4s cold, 0.14-2.7s each, so a full tick takes fifteen to twenty seconds.
A scheduled tick always pays the cold cost: `POST_TTL` and `RESP_TTL` are 900s against a 30-minute
schedule, and `caches.default` is per-colo besides, so the entries one tick writes are rarely the
ones the next tick would read.

Facebook is the slowest single check at 4.0s cold, which is the number to compare against if one of
these ever needs a budget of its own.

The run is serial and stays serial. `/_smoke` reports its own elapsed `ms`, and each check reports
its own, so whoever next widens the list can read the cost instead of inheriting a number that was
true once. Each check has a 20s budget. A check that overruns it is reported as `timeout` and counted
as `smoke_fail`, which bounds a whole run at 17 x 20s = 340s, under Cloudflare's 15-minute ceiling on
a scheduled invocation. The bound matters because an individual subrequest has no time limit of its
own. Without it, one hung upstream could consume the invocation, and every check behind it would go
uncounted, which looks exactly like the "cron is not running" case above.

### The week it keeps, and who is told

The counters above alert nobody. On 2026-10-14 they showed TikTok failing on almost every tick since
2026-10-06 and Instagram on about half, unread for a week, while a `/_smoke` run from a residential
connection that morning passed all seventeen checks. A single run at report time can be green in the
middle of a red week. (TikTok's red week then turned out to be the cron's location, not a break; see
[Where it runs](#where-it-runs) below.)

So each scheduled run is also folded into one R2 object, `health/smoke.json` in the media bucket
(`src/health.ts`). It holds, per UTC day and per check, the ok/fail counts, the verdicts and the
Cloudflare location (colo) the run executed in, plus each check's last verdict and how many runs in a
row have failed. Eight days are kept. Only the cron writes it; `/_smoke` never does, since it is
public. Like the counters, it holds no url a reader sent, no ip and no user agent.

`/_health` publishes the last seven days of it, per check (`runs`, `fail`, `failRate`, `streak`,
`lastVerdict`, `colos`, `perDay`). It takes no input, answers JSON, is not cached, and is declined on
the guest domains like every other diagnostic.

Since 2026-12-05 it also has a row for each account pool whose secret holds an account: `x-pool`,
`yt-pool` and `ig-pool`, marked `kind: "pool"` and listed after the checks. Every six hours the
scheduled run reads one fixed age-gated item with one account from each, and the row says whether the
account still works (`src/poolprobe.ts`). These rows count only conclusive probes in `runs`, `fail`,
`perDay` and `streak`, so `lastVerdict` is what the account last showed. `inconclusive` counts the
probes that said nothing about it (a timeout, a rate limit, a full ceiling), and `probedAt` and
`probedVerdict` are the latest probe of any kind. `probedPath` is the video that answered on
`yt-pool`, which tries three in turn: YouTube walls some 18+ videos for a working account one video at
a time (measured 2026-12-06), so one video can't judge it. A deployment with no pools has none of
these rows.
`docs/CREDENTIALS.md` ("How you know an account died") has the verdicts and what to do about each.

`.github/workflows/health-check.yml` reads it every Monday and Thursday at 13:23 UTC. It also runs
`/_smoke` twice, a minute apart, from GitHub's network, which catches DNS, routes and a failed deploy
that a check running inside the Worker cannot see. It asks `/_clients` about the container, and
checks both guest domains and their `d.` names.

Anything broken becomes an issue labelled `health-check`, commented on every run while it stays
broken and closed when it passes again. Only a run that was able to check a problem closes its issue.
When `/_health` does not answer, no scheduled check can fail, so the open check issues are left as
they are and the run page lists them. Closing a check's issue also needs evidence that the check
passed: a week recorded within two hours with at least ten runs of that check, plus the live run.
`/_health` answers 503 when the week cannot be read, rather than a summary of zeros, and a scheduled
run whose read of the record fails skips its write rather than starting the week over. Each answer is
judged on what it says, not on its status, since `/_clients` answers 200 with `ok: false` when the
container serves nothing.

What counts as broken lives in `.github/scripts/health-lib.mjs`:

- more than 20% of a check's runs failing over the week (Dailymotion's expected cold tick is about 2%);
- six failures in a row;
- a failure that held across both live runs;
- the cron not having recorded a run for two hours;
- an account pool with two conclusive failures in a row, over a fifth (and at least two) of the last
  two days' conclusive probes failing, or two days without a conclusive probe. The live run never
  repeats a pool probe, because each one spends the account;
- `/_clients` not serving;
- a guest domain answering wrong.

Run it by hand from the Actions tab (`workflow_dispatch`), or locally without filing anything:
`node .github/scripts/health-check.mjs`.

#### Where it runs

A Cron Trigger runs wherever Cloudflare puts it, and the upstreams answer by location. Measured
2026-10-14 from the subrequest analytics (`workersSubrequestsAdaptiveGroups`, which carries the colo,
host, status and body size of every request the Worker makes): the cron ran from LHR, FRA and SIN,
then from Mumbai (BOM) from 2026-10-05 20:30, Osaka (KIX) from 10-06 18:00, BOM again from 10-11
12:00, and LAX for one tick on 10-14. TikTok's row went red on the first BOM tick. From Mumbai, TikTok
answers a 76 KB page with no video in it; from Osaka, the post reads as unavailable. Real Discord
pastes of TikTok, which mostly leave from ATL, failed zero times in the same weeks. Instagram refuses
the full post page from BOM on every request, from KIX in Japanese daytime, and in bursts from ATL.

So the scheduled check runs inside a Durable Object (`SMOKE_RUNNER`, `src/smokerunner.ts`) created with
`locationHint: "enam"`, and its requests leave from eastern North America, where Discord's crawler
meets the same upstreams. A hint is best effort and only the first `get()` places the object, so the
record keeps each run's colo anyway. After a deploy, `colo` in `/_health` should be an eastern US code
(IAD, EWR, ATL and the like). If it is not, the object landed somewhere else, and changing
`SMOKE_RUNNER_NAME` creates a new one with the hint applied again. When the runner cannot be reached,
the tick is not recorded at all, rather than run from the cron's own location, so a runner that stays
unreachable shows up as the check having stopped. `/_smoke`, run by hand, still runs in the caller's
colo, which is why it passed from a residential connection while the cron was red.

The `colos` field answers whether a check fails only from one place. When an issue says the scheduled
run failed and the live run from GitHub passed, the location list says where the scheduled one ran.


## Diagnosing "the card never appeared"

Written 2026-08-08 from a report that took hours to chase and healed itself before it could be
caught. Follow the steps in order: each one rules out a layer, and the expensive one comes last.

This is for the hardest failure to chase. Discord shows nothing at all, this service answers HTTP 200,
and the post often works again by the time anyone looks. Take nothing as self-evident, and measure
one layer down at a time.

**1. Does the API answer, and is it degraded?**

```sh
curl -s 'https://mbedfx.app/_api/v1?url=<the post url>' | jq '{ok, pending, muxing, err: .error.code}'
```

`ok:false` names the layer immediately. `pending:true` matters most here: the translation lost its
race, so the card went out untranslated and uncached, and every unfurl re-runs the whole render.
Check `translate_pending` against its siblings before concluding anything from one sample.

`muxing:true` is not a fault by itself, and the real wait behind it is minutes, not seconds
(`docs/API.md`, "`muxing` and `pending`"). Ask again after the alarm's first wake at 35 s before
treating it as one. A `muxing:true` that never cleared on repeated asks used to be the signature of a
live stream, dispatched to a container that refuses it on every render. Since 2026-08-29 that case
answers `still:true, muxing:false` with a 🔴 note in `text`, so a stuck `muxing:true` on YouTube now
means something else and is worth chasing.

**2. What does Discord actually receive?**

```sh
curl -s -o /tmp/card.html -w '%{http_code} %{size_download}B %{time_total}s\n' '<the mbedfx url>' \
  -H 'user-agent: Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
```

A well-formed head is not proof: a post with media renders from the Mastodon-shaped document behind
`<link rel="alternate" type="application/activity+json">`, not from the og: tags. Fetch that too, and
check that `media_attachments[].meta.original` is present: `render/mastodon.ts` drops it on a zero
dimension, and an attachment with no size is a real cause of nothing being drawn.

**3. Compare against a post that works.**

Change one variable at a time. A report naming a different post on a different domain settles
nothing, and a whole afternoon was once lost to exactly that. Run the same post on both domains, and
both posts on one domain, before believing either result.

**4. Follow the media.**

```sh
curl -sL -o /dev/null -w '%{http_code} %{content_type} %{size_download}B\n' '<the og:video or og:image url>'
```

Assert on the content type, never the status. Every interesting failure on this service answers 200:
TikTok hands a 404 page as `text/html`, Meta hands a metadata-stripped shell, Instagram hands a decoy.

**5. If any of it depends on where the request comes from, measure from Cloudflare.**

`curl` from a laptop is a residential client and routinely gets a different answer than this Worker
does. `wrangler dev --remote` runs the real worker on Cloudflare, and it is the only way to get the
answer the Worker gets:

```sh
npx wrangler dev --remote --enable-containers=false
```

Both the Meta wall and the TikTok 404 were invisible until measured this way, and both had already
been reasoned about wrongly from a laptop. Preview URLs are behind Access and are not a substitute.

**6. Then read the counters.**

They are the only record that survives the incident, because Workers Logs are off on purpose.
`ok` broken down by `client` says whether Discord was served at all; the gate counters say whether
the post was walled rather than broken.

Two things cannot be answered after the fact, so don't spend time looking: whether Discord requested a
specific url, and what it did with the answer. Both need `event.request.url`, which is the pasted
post, and this service will not collect it. Instead, ask the reporter whether a re-paste still fails.
Discord caches a failed unfurl per url, so a healed post can keep showing nothing to the person who
first hit it.


## Recipes

Every recipe uses `SUM(_sample_interval)`. Shorten `INTERVAL '7' DAY` until the dataset has aged past
[the rename](#the-dataset-rename). A platform absent from a result had no traffic in the window,
which is not the same as healthy.

### Everything, once

Run this first.

```sql
SELECT blob1 AS platform, blob2 AS outcome, blob3 AS client,
       SUM(_sample_interval) AS events
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY platform, outcome, client
ORDER BY events DESC
LIMIT 200
```

A platform can also be missing because it fell below the `LIMIT 200` cut.

### Which platform is broken

```sql
SELECT blob1 AS platform,
       sumIf(_sample_interval, blob2 = 'ok') AS ok,
       sumIf(_sample_interval, blob2 = 'assert_fail') AS assert_fail,
       sumIf(_sample_interval, blob2 = 'meta_timeout') AS meta_timeout,
       sumIf(_sample_interval, blob2 = 'fetch_fail') AS fetch_fail
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY platform
ORDER BY assert_fail DESC
```

A moving `assert_fail`/`ok` ratio means that platform's upstream changed shape.

**`meta_timeout` is in this query because leaving it out hid a defect for weeks.** The reader sees
the same failure card, but it gives the opposite answer to "who is broken": the container was still
extracting when our own budget ran out. Before `meta_timeout` existed those requests were counted as
`assert_fail`, so on `dm`, `st` and `im` this query answered "their upstream changed shape" about a
Dailymotion that was healthy at that instant. A rise in `meta_timeout` with `assert_fail` flat is a
budget or a cold container, and it is ours; the reverse is theirs. Both rising together is a slow
upstream.

### Are the account pools working

Run after filling a secret.

```sql
SELECT blob1 AS platform,
       blob4 = 'pool_probe' AS probe,
       sumIf(_sample_interval, blob2 = 'pool_unused') AS pool_unused,
       sumIf(_sample_interval, blob2 = 'age_restricted') AS age_restricted,
       sumIf(_sample_interval, blob2 = 'private') AS private,
       sumIf(_sample_interval, blob2 = 'reel_age_gated') AS reel_age_gated,
       sumIf(_sample_interval, blob2 = 'login_recovered') AS login_recovered,
       sumIf(_sample_interval, blob2 = 'login_dead') AS login_dead,
       sumIf(_sample_interval, blob2 = 'login_miss') AS login_miss,
       sumIf(_sample_interval, blob2 = 'login_capped') AS login_capped,
       sumIf(_sample_interval, blob2 = 'login_late') AS login_late,
       sumIf(_sample_interval, blob2 = 'login_nojar') AS login_nojar,
       sumIf(_sample_interval, blob2 = 'login_withheld') AS login_withheld,
       sumIf(_sample_interval, blob2 = 'login_benched') AS login_benched
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob1 IN ('x', 'ig', 'yt')
GROUP BY platform, probe
```

`probe` = 1 is the account-pool probe's own reads, at most four a day per pool, and `probe` = 0 is
readers. Read the readers' rows for how the pool is doing in use, and `/_health` for whether each
account still works. The probe's `login_` points are real reads that spent the account and met the
same ceilings, so leave them in when you add up how hard an account is worked. The YouTube probe writes
no point at all: the signed-in `-J` has no counter of its own, and its row in `/_health` is the
record.

Read `pool_unused` on all three as a real fault, per
[`pool_unused` by platform](#pool_unused-by-platform). The `login_` columns are the logged-in
reads', on `ig` and `x` only, and `login_withheld` and `login_benched` are `x`'s alone.
`reel_age_gated` is `ig`'s.
`login_recovered` above zero is the pool working. `login_dead` above zero is an account to replace,
and the counter never says which one. `login_withheld` above zero on `x` is an account that works
but whose age or sensitive-media setting keeps X from showing it the media. `login_miss` with no
`login_recovered` is a read that isn't getting through, which a fresh jar won't fix: the request,
Cloudflare's egress, a rate limit, or, on `ig`, accounts too young for a 25+ wall. `login_nojar`
points at the secret itself. `login_capped` means someone is naming gated posts in bulk, and
`login_late` a chain too slow to leave the read any time. `login_benched` is an instance that had
skipped every account, so it follows the deaths, withholds and rate limits beside it. In late
November 2026, before `IG_ACCOUNTS`
was set, production saw about 5 to 12 `reel_age_gated` and 1 or 2 `age_restricted` on `ig` a day.
Before `X_ACCOUNTS` was set, `x` saw 1,560 `age_restricted` in 30 days, about 50 a day. Both bound
how many reads to expect.

A zero in `pool_unused` can mean the gate stopped holding, which is the pool working, or any reading
under [Zeros that do not mean health](#zeros-that-do-not-mean-health); the dataset cannot separate
them.

### Is the Instagram copyright recovery still alive

Emitted by the `count(env, 'ig', …)` calls in `src/worker.ts` that name `copyright_gql` (two of
them), `copyright_recovered` and `copyright_remux`.

```sql
SELECT sumIf(_sample_interval, blob2 = 'copyright_gql') AS gql,
       sumIf(_sample_interval, blob2 = 'copyright_recovered') AS feed,
       sumIf(_sample_interval, blob2 = 'copyright_remux') AS container,
       sumIf(_sample_interval, blob2 = 'fullpage_recovered') AS fullpage,
       sumIf(_sample_interval, blob2 = 'graphql_recovered') AS graphql,
       sumIf(_sample_interval, blob2 = 'fetch_fail') AS fetch_fail,
       sumIf(_sample_interval, blob2 = 'ok') AS ok
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY AND blob1 = 'ig'
```

All three at zero while `ok` keeps climbing means Instagram closed the recovery and every blocked
reel is a photo again. The cards render either way.

`graphql` against `fullpage` and `fetch_fail` says whether asking the shortcode query first (since
2026-10-14) is working. In the week to 10-13, before that change, real pastes failed about one time
in four, mostly on a full page Instagram refused. If `graphql` stays near zero while `fetch_fail` does
not fall, the query is being refused in the same windows as the page, which is the one thing nobody
measured when it shipped.

### Which Instagram stage is carrying the cards

Emitted by the Instagram arm of `liveFetchPost` (`src/worker.ts`), once per post-cache miss. `embed_ok`
and `gql_loggedout` exist since 2026-11-26, so a window reaching back past that day reads them as zero.

```sql
SELECT sumIf(_sample_interval, blob2 = 'embed_ok') AS embed,
       sumIf(_sample_interval, blob2 = 'assert_fail') AS assert_fail,
       sumIf(_sample_interval, blob2 = 'graphql_recovered') AS graphql,
       sumIf(_sample_interval, blob2 = 'copyright_gql') AS copyright_gql,
       sumIf(_sample_interval, blob2 = 'gql_loggedout') AS logged_out,
       sumIf(_sample_interval, blob2 = 'fullpage_recovered') AS fullpage
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY AND blob1 = 'ig'
```

`embed / (embed + assert_fail)` is the share of posts the embed page served. On 2026-11-26 it served
all ten fresh public posts probed from production. `graphql + copyright_gql - logged_out` is what the
old query (PolarisPostRootQuery) answered. `graphql_recovered` fell to zero on 2026-11-19, and
`/_igprobe` found the old query refused on 11-24 and again on 11-26, so expect zero there until
Instagram lifts the limit. How much traffic the logged-out query takes before Instagram limits it as
well hasn't been measured.

The scheduled check weighs on `assert_fail` and `graphql`. Its Instagram post (`src/smoke.ts`) has an
embed that Instagram renders broken, so every half-hour tick adds an `assert_fail` and then a GraphQL
card, and those rows carry `blob3 = 'discord'` just like a real paste. Over the 45 days to 2026-11-26,
rows written in the check's minutes (:00, :01, :30 and :31 UTC) made up 2320 of the 3735 `ig`
`assert_fail` and 1663 of the 2268 `graphql_recovered`. In a light week the check's rows outnumber
real pastes, so the embed's share looks lower and the GraphQL stage busier than real pastes alone
would show. Nothing in the dataset marks a row as the check's. Its load is steady, two ticks an hour,
so compare a week with the week before it rather than reading one week's share on its own.

### Is Google refusing the Worker's egress

```sql
SELECT sumIf(_sample_interval, blob2 = 'translated') AS google,
       sumIf(_sample_interval, blob2 = 'translate_fallback') AS workers_ai
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
```

Yes, about a third of the time. Over the four weeks to 2026-12-23 it answered 420 of 1347 first asks
with a 302 to its "unusual traffic" page, from 1 in 43 on a good day to 29 in 38 on a bad one. The
fallback model (`FALLBACK_MODEL` in `src/translate.ts`, `@cf/google/gemma-4-26b-a4b-it`) takes those
posts, and nothing on the card says so. `google` at zero while `workers_ai` climbs is a full block.

The counters can't see an English post or a post nobody translated, so the refusal rate itself comes
from Cloudflare's GraphQL API, which records the status of every request the Worker makes:

```graphql
{ viewer { accounts(filter: { accountTag: "<account id>" }) {
  workersSubrequestsAdaptiveGroups(limit: 500, orderBy: [date_ASC], filter: {
    scriptName: "mbedfx", hostname: "clients5.google.com",
    datetime_geq: "2026-12-16T00:00:00Z", datetime_leq: "2026-12-23T00:00:00Z"
  }) {
    sum { subrequests }
    quantiles { timeToResponseUsP50 timeToResponseUsP95 }
    dimensions { date httpResponseStatus }
  }
} } }
```

A refused paste asks twice, once per document, so 302s are over-represented when they are counted per
request rather than per post.

### Is any of this being sampled

```sql
SELECT _sample_interval AS sample_interval,
       COUNT() AS stored_rows,
       SUM(_sample_interval) AS represented_events
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '7' DAY
GROUP BY sample_interval
ORDER BY sample_interval
```

One row with `sample_interval` of 1 and `stored_rows` equal to `represented_events` means nothing is
sampled today. Any value above 1 means every `COUNT()` written elsewhere under-reports. The same run
shows what `index1` holds when no index is written.

### Fetch amplification

This is the ratio the spec's fetch-amplification alert watches. `handle()` writes it on the
`/_media/` and `/_api/v1` arms, and `serveDirectMedia` writes it too.

```sql
SELECT sumIf(_sample_interval, blob2 = 'media_hit') AS media_hit,
       sumIf(_sample_interval, blob2 = 'media_miss') AS media_miss,
       sumIf(_sample_interval, blob2 = 'api_hit')   AS api_hit,
       sumIf(_sample_interval, blob2 = 'api_miss')  AS api_miss
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' DAY
```

A rising `media_miss` may be nothing but `d.` host traffic, which no query separates out (see
[Known defects in the write shape](#known-defects-in-the-write-shape)).

### As a time series

Cloudflare documents this bucketing idiom.

```sql
SELECT intDiv(toUInt32(timestamp), 3600) * 3600 AS t,
       blob1 AS platform,
       SUM(_sample_interval) AS events
FROM mbedfx_counters
WHERE timestamp > NOW() - INTERVAL '1' DAY AND blob2 = 'ok'
GROUP BY t, platform
ORDER BY t
FORMAT JSONEachRow
```

`timestamp` is UTC and `SHOW TIMEZONE` returns `Etc/UTC`. A daily shape shifted by a local offset is
the bucketing, not a traffic pattern.

---

## Grafana

Point the Altinity ClickHouse plugin at the same SQL API URL and bearer token. Cloudflare documents
that route. It covers dashboards and alerting, and this repo needs no changes for it.

For a Prometheus scrape target, run a small exporter on your own network that queries this API and
emits Prometheus text. Off the public edge, none of the exposure described below applies.

---

## Why there is no `/_metrics`

The `AE` binding is write-only, and reads need the account-level SQL API and a bearer token. Adding
the route would give `Env` an account-scoped Cloudflare API token, live on the public edge, when the
same token already pulls this data from a laptop where it is not exposed. The `Env` docstring in
`src/analytics.ts` forbids the addition by name and records the precedent. The last secret-gated
endpoint mounted here fetched a caller-supplied shortcode from the Worker's egress, and was deleted
along with its module, its mount in `worker.ts` and its wrangler secret. Its path stays unspelled in
the source, and a test fails the suite for any comment naming it ("THE PROBE IS GONE" in
`test/pipeline.test.mjs`).

Three tests read the tree. `:1515` and `:2656` fail if the route returns, and `:2621` fails if a
comment outlives the file it names, which catches a half-finished deletion. `:1515` is named
"THE PROBE IS GONE: a debug egress endpoint must not ship to a public origin". `:2656` widened it
beyond the three strings `_probe`, `PROBE_TOKEN` and `runProbe` after an identical caller-driven
egress endpoint, added as `src/diag.ts` and mounted at `/_diag/`, passed the whole suite green with no
token gate. A fourth test, `:1541`, drives `/_probe/t?code=AAAAAAAAAAA` through `handle()` with
`PROBE_TOKEN: 't'` in env and asserts on the body. The code is eleven characters because `runProbe`
rejected anything failing `/^[A-Za-z0-9_-]{5,32}$/` with a 400 before emitting a report, so a shorter
code would pass even against a live mounted probe.

An ungated route would leak, and worst at `pool_unused`. `poolSetButUnused` is literally
`accountPool(env, platform).length > 0` (`src/credentials.ts:200`), so publishing it would publish
that mbedfx has logged-in IG/YT/X accounts loaded, and the `yt` arm would report whether they still
pass the age gate. The audience is the platform's enforcement team, who could turn a ban wave into an
experiment run against mbedfx's own endpoint. The Instagram copyright trio does the same for Meta, and
the translation pair for Google: each shows an outcome the card hides, and publishing it hands that
outcome to the party being measured. `api_bad_id` is a decode oracle for the `statusid.ts` SENTINEL
hazard, separating decode success from decode failure for a crafted callback id. Since anyone can
make the public Worker render any URL, a readable counter surface becomes a property oracle for
whichever post the observer picks.

The gap the README's table names is counters nobody can read. The documented SQL and the Grafana
pointer close it, for mbedfx and for any self-hoster, each with its own dataset and token. The row
should still not read "✅ Prometheus", because documented Analytics Engine access is not a scrape
endpoint. Whether fxTikTok's ✅ names the same feature is unestablished, since nobody here has read
their metrics handler.

If a route is wanted anyway, keep it off this Worker: a separate unrouted Worker or a cron job holds
the read token and writes a pre-aggregated summary, with no public surface and no account token at
the edge.

## Reading a hang-up: the invocation analytics

The counters say when a fetch started. They cannot say when the client left, because the runtime
cancels the invocation the moment it does, and anything the handler would have written after that
point never gets written (`workerd` `drain()`; the Workers limits page: "when the client disconnects
or the response is complete, tasks associated with that request may be canceled"). That is why the
`wait_*` rows are written before any hold.

The other half is in Cloudflare's own invocation analytics, which record every invocation's
status and wall time with no url, no post id and no user agent. Query them with GraphQL at account
scope:

```graphql
query($acct: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: {accountTag: $acct}) {
  workersInvocationsAdaptive(limit: 500, filter: {datetime_geq: $from, datetime_leq: $to, scriptName_like: "%mbedfx%"},
                             orderBy: [datetime_ASC]) {
    dimensions { datetime status }
    sum { requests wallTime }
    quantiles { wallTimeP50 wallTimeP99 }
} } } }
```

`status` is `success`, `clientDisconnected`, `scriptThrewException` or `exceededResources`;
`wallTime` is in microseconds. A `clientDisconnected` row is a fetch the caller abandoned, and its
wall time is how long the caller waited. Pair it with the `wait_*` row at the same second to know
which fetch it was. That is how Discord's deadline was measured on 2026-09-02: four held fetches, four
`clientDisconnected` rows, wall times 9.67 s, 9.66 s (documents) and 9.15 s, 9.41 s (videos).

Read the counters at least three minutes after the last event, and away from :00 and :30. The
half-hourly smoke burst is sampled (`_sample_interval` 2-5), and a row written at t has been seen
absent 45 s later and present at two minutes.

**Never fire `/_smoke` yourself in the same minute as a single-row measurement.** Analytics Engine
samples at write time when the write rate spikes, and the sampling covers the whole window, not only
the burst. On 2026-09-03 a verification script called `/_smoke` right after a cold-paste proof, and
the proof's `video_wait`, `video_ok` and `mux_ok` rows were dropped while the rows beside them read
`_sample_interval` 2-4. Aggregates over many events survive sampling (the weighted sums above), but a
single proof does not.
