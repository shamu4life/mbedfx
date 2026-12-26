# mbedfx AI assistant guide

mbedfx turns a social-media link into an embed card Discord can draw. Swap the site's domain for
`mbedfx.app` and the same post unfurls with the author, the caption, the counts, and a video that
plays inline.

- Stack: Cloudflare Workers + R2 + Durable Objects + a `yt-dlp`/`ffmpeg` container. Off Cloudflare,
  `adapters/node/` runs the same `handle()` on Node 22.18+ with a stand-in for each binding, and
  `adapters/node/compose.yaml` runs it beside the container.
- Language: TypeScript, no framework and no build step of our own. Wrangler bundles `src/index.ts` at
  deploy, and Node 22.18+ runs the `.ts` files as written for the tests and the Node adapter.
- UI: `public/index.html`, one file of hand-written vanilla JS and CSS. Its visible copy carries no
  em dashes and no second person. The owner asked for that, later edits re-broke it within a day,
  and a test now asserts it.
- Version: 1.17.0 (`package.json` is authoritative; this line has been stale before).

## What gets a PR sent back

- Assert on content, never on status. Several upstreams answer `HTTP 200` with a decoy: a login
  wall, an empty shell, a 599 KB page with no post in it. `res.ok` proves nothing. Check for the
  thing you actually need.
- Measure from a Worker, and say in the comment where you measured. A datacenter IP and a
  residential one get different bytes from the same URL. Facebook's 302 and Reddit's anonymous reads
  each worked from a laptop and did nothing in production, and Google Translate answers a laptop but
  refuses the Worker about a third of the time.
- Comment the why, not the what. Record what can't be recovered later: what was measured, what was
  tried and failed, and what breaks if this gets "simplified". A comment calling a rule deliberate
  should say what goes wrong without it.
- Do not guess. If something can't be determined, say so on the card. Never invent a plausible value
  to fill a hole.
- Keep fetching and normalising separate. Every platform has a `fetch.ts` for the I/O and a pure
  `normalize.ts`. Captured fixtures test the pure half, and the whole suite runs offline in about 80 s on a GitHub runner (2021 tests, 82 s, 2026-11-26).
  Keep the judgement in the pure half.

## Layout

| Path | What lives there |
|---|---|
| `src/router.ts` | url → `Route`. **Host-agnostic.** Reads only pathname and query |
| `src/refkey.ts` | **the security boundary.** What crosses the wire and comes back; kind lists are allowlists |
| `src/worker.ts` | dispatch, caching, deadlines, the container calls |
| `src/platforms/<site>/` | `fetch.ts` (I/O) + `normalize.ts` (pure) |
| `src/guesthost.ts` | **guest hosts**: two domains of the owner's `you-stupid` Worker that reach this one through its service binding. Which hosts are guests is the `GUEST_HOSTS` var, set in `wrangler.production.jsonc` (unset: none). Only embed routes are answered there, marked `x-mbedfx-guest: served`; everything else is declined so that Worker keeps its own page. The converter takes its domain buttons and guest list from the config block the Worker writes into the page (`src/sitepage.ts`); its literal arrays are only the fallback, and `test/sitepage.test.mjs` holds what the page computes under production's vars to them. `d.` works there too: `d.sorryifuckedyour.mom` and `d.hotsinglesnear.you` are custom domains of `you-stupid` as well (shamu4life/you-stupid#22). `forsen.sex` is a third kind, and nothing in this repo shows it: it IS a route of this Worker, but its front page is a different site (a zone-level redirect on `/`, outside the repo), so only the back end (post links, `d.`) is mbedfx there. Hence recognised by the converter but never offered as a button, and kept out of `PUBLIC_ORIGIN` |
| `src/fetchretry.ts` | `askTwice`, the one extra ask every platform fetcher goes through. The four exempt call sites say `NO-RETRY` and why |
| `src/render/` | the two heads, the Mastodon spoof, failure cards |
| `src/render/embed.ts` | shared predicates: `usable`, `mediaOf`, `themeColor`, `byline` |
| `src/render/text.ts` | `statParts`, the quote block, the plain-text builders |
| `src/render/componentembed.ts` | the gallery card: a component embed in the Discord head of a post with more than four pictures and no video, built to look like the activity card |
| `src/translate.ts` | detection, translation, the marker |
| `container/server.py` | the `yt-dlp` + `ffmpeg` resolver |
| `relay/server.mjs` | the Reddit relay, a key-locked forwarder on Google Cloud Run (owner's choice, 2026-10-26) so Reddit and the archive see a non-Cloudflare address. Three allowed hosts, nothing else; `/selftest` measures that egress. Deployed by the owner from Cloud Shell (`relay/README.md`), not by Workers Builds |
| `public/index.html` | the converter page |
| `docs/API.md` | the published `/_api/v1` contract. Read it before changing anything it names |
| `src/index.ts` | the deploy entry: the fetch handler plus the three Durable Object exports |
| `src/container.ts` | `MediaResolver`, the container's Durable Object, and the only importer of `@cloudflare/containers`. It passes only `IDLE_EXIT_S`, so `RESOLVER_SECRET` never reaches the container on Cloudflare |
| `src/instance.ts` | what a deployment calls itself: the one `PUBLIC_ORIGIN` parser, `SITE_NAME`, the Reddit and archive user agents |
| `src/sitepage.ts` | the config block the Worker writes into the converter page as it serves it |
| `src/netguard.ts`, `src/platforms/fedihost.ts` | the private-address guard, and the own-host list the fediverse fetchers refuse (additive only) |
| `adapters/node/` | the Node adapter (`server.ts`, `bindings.ts`, `r2dir.ts`) and the Docker Compose stack beside the resolver |
| `wrangler.production.jsonc` / `wrangler.jsonc` / `wrangler.free.jsonc` | mbedfx.app's config (Workers Builds deploys it with `-c`) / the generic self-host config / the same without the container |

## Things that have bitten this project, so you do not repeat them

- Discord reads two documents. A post with media renders from the Mastodon-shaped status behind
  `<link rel="alternate" type="application/activity+json">`, one without renders from the plain
  OpenGraph head. Fix one head and half the cards still break. The translation bug and the YouTube
  age-note bug were both this shape. A post with more than four pictures and no video has a third: the
  component embed in its head (`src/render/componentembed.ts`), which Discord draws instead of the
  activity document and without fetching it (measured 2026-11-26). A change to what the activity card
  says has to land there too, or the post keeps the activity card: the quoted video's "🎬 Contains
  video" line has nowhere to go, so a post quoting a video does. And that card gets no second chance.
  A translation that missed the head's deadline still reaches the activity document a moment later,
  never the component embed, so a head with anything pending keeps the activity card
  (`takesGalleryCard`'s `pending`).
- `theme-color` is a standard HTML meta, not an og tag, and takes `name=`. The `property=` spelling
  shipped for the entire life of the feature and left every card uncoloured. Both spellings are
  emitted now, from one value.
- `parseRefKey` is an allowlist, and forgetting a kind is silent. `fb:group:…` was unparseable for
  weeks, every group-post image 404'd at `/_media/`, and nothing failed loudly. Adding a `PostRef`
  kind means adding it here too.
- Nothing catches that omission, and this guide used to claim otherwise. The round-trip tests in
  `test/refkey.test.mjs` are hand-enumerated (`['watch','reel','share','group','post','photo']` at
  `:177`), so a new kind stays uncovered until you add it in both places. `test/prep.test.mjs:1046`
  parses the `Route` union out of `src/types.ts` and fails on an unlisted kind. Until the refkey
  tests derive their list the same way, treat the allowlist as unguarded.
- A cache key has to capture what produced the answer. The translation cache was keyed on the post
  text alone, so changing the model couldn't invalidate a stale answer. Hence `XLATE_GENERATION`,
  `META_GENERATION` and `RESOLVER_GENERATION`. Bump `XLATE_GENERATION` when the engine or prompt
  changes, `META_GENERATION` when a stored record's shape or meaning changes, `RESOLVER_GENERATION`
  to force pooled container instances onto a new image. `RESOLVER_GENERATION` does that by naming
  the Durable Objects, which makes it the lever that ends a bad-image outage: it was spent for
  exactly that on 2026-08-28 with every record perfectly fine, because a pooled instance keeps
  running the image it booted with until it sleeps or is replaced. Until 2026-12-26 none ever slept:
  `server.py` ignored the SIGTERM that `sleepAfter` sends, so no amount of quiet cleared them. One
  now exits 300 s after its last work (`IDLE_S` in `src/container.ts`), but under live traffic the
  requests it is failing still keep it awake. Bump it in a deploy AFTER the image change, not with
  it: the Worker goes live about two minutes before the container rollout finishes (measured
  2026-11-30, g18 -> g19 in `src/worker.ts`), and an instance that boots under the new name in that
  window keeps the old image. The last two were one string until 2026-08-29; splitting them made
  UNDER-invalidation possible for the first time, and that is the worse direction, so when it is
  unclear, bump `META_GENERATION`.
- And a TTL has to match how long the answer stays true, not how long it is convenient to keep.
  YouTube meta records hold for 30 days because an upload date cannot change — then one mutable
  field (`isLive`) moved in and a finished broadcast kept saying "live" for a month. `YT_LIVE_TTL_MS`
  is the fix and the shape to copy: expire on the record's content, not on one number for the file.
- A degraded card must not be response-cached. A video still muxing renders its cover image, and
  caching that means the real video never appears. Same for a translation that lost its race.
- Every deadline is a budget on the whole response, not on one step of it. `META_WAIT_API_MS` sat at
  4000 while the extract it waited for took 2.3 to 6.7s. First pastes rendered the epoch and
  self-healed on the second view, which is why the defect survived so long. The activity route's
  three per-arm budgets (`YT_MUX_BOT_MS`, `YT_META_BOT_MS`, `MUX_WAIT_BOT_MS`) are not that mistake
  and the difference is why: they race in one `Promise.all`, so the response still ends at the
  slowest of them, and the number that has to stay under Discord's tolerance is the max, not the sum.
  `test/card-muxing.test.mjs` asserts that.
- The converter preview is a third seam. Two of the lessons above assume a next render: the
  uncached degraded card, and the translation that lands in R2 for the next reader. `/_card` is
  fetched once per typing-settle and drawn, and nobody re-pastes to heal it. When you fix a head,
  check what the preview does. Skipping that shipped two defects in one day: the 1970 epoch on every
  YouTube preview, because only Discord's own unfurl warmed the date, and translations that looked
  unreliable because the preview's budget went to a mux queued ahead of it.
- Python ends a class at the first unindented line, so an edit that lands below `class Handler`
  silently stops being a method. 1.11.0 shipped a container whose `do_GET` and `do_POST` had been
  demoted that way, and `BaseHTTPRequestHandler` answered every request with `501 Unsupported
  method`: `/health` and every mux on every platform broke together. `container/test_server.py`
  now asserts the SHAPE rather than the behaviour, because shape is what the bad edit changed —
  the request methods must belong to `Handler`, and the probe helpers must not.
- A green `/_smoke` does not mean the container is alive. It stayed 17 of 17 green through that
  entire outage, because most of its checks never reach the resolver and YouTube's metadata now
  comes from Innertube rather than from `yt-dlp` — so the one platform most likely to expose a
  dead container had stopped depending on it. 1448 tests passed alongside it: the Worker suite
  stubs the container out, and the Python suite exercises the pure helpers, which were never the
  broken part. `/_smoke` says the heads still render. `/_clients` is the check that reaches the
  container. Since 2026-08-29 the yt row asks for one thing more: `expect: 'video'` reports
  `no-video` on a YouTube card that came back with no player, which is the state a cut crawler
  budget leaves it in. That does not close this gap, because a warm mux in R2 answers the check
  whether or not the container is running.
- A red cron can be the cron's location, not a break. Cloudflare runs a Cron Trigger wherever it
  likes, and from 2026-10-05 that was mostly Mumbai and Osaka: TikTok's row failed every tick for a
  week (India serves no video) while real pastes, which leave from ATL, failed zero times. Before
  blaming a platform for a scheduled-only failure, read the run's colo: `/_health` keeps it, and
  `workersSubrequestsAdaptiveGroups` (GraphQL Analytics) has the colo, host, status and size of every
  request the Worker makes. The scheduled check now runs from a Durable Object hinted to eastern North
  America (`SMOKE_RUNNER`). A hint places an object only on its first `get()`, so if `/_health` shows
  it somewhere else, change `SMOKE_RUNNER_NAME` rather than the hint.
- A post's age can look like a platform change when it is really a packaging generation. Reddit
  videos with audio uploaded 2024-05..2025-11 answered 503 because the image's ffmpeg (a 7.1 release
  no older than 7.1.1, via the unpinned `python:3.12-slim`) refuses their MPEG-TS-in-`.aac` audio
  under `extension_picky`. Reddit
  had changed nothing. `mux_gate` read as their fault, but on a `{video}` source it counts our own
  ffmpeg's exits. Reproduce against the image's ffmpeg (production output is tagged `Lavf61.7.103`)
  before blaming upstream. The measurement and the fix are at `REDDIT_HLS_HOST` in
  `container/server.py`.
- A PO token minter buys this project nothing, and re-opening that question costs weeks. Measured
  2026-08-28 through `/_clients` on production egress: five of six player clients served bytes
  with no token at all, including `tv_simply` and `mweb`, which are precisely the two yt-dlp's own
  PO Token Guide says require one. Five minters were built and tested before that, and every
  positive result had an equally green no-token control. Two readings from the same run are worth
  keeping because both contradict the published table: `web_safari` works from Cloudflare where it
  failed residentially on the same video, and `android_vr` is refused from this egress although
  the table lists it as needing nothing. There is also no working YouTube age-gate bypass — 68
  candidate repositories were checked and none works.
- koutube is closed for code (measured 2026-09-04). Its whole native player is one private Invidious
  box on a hand-rotated datacenter IP, 360p, auth-walled, GPL-3, with no duration and no absolute
  date, and its fallback is the iframe the owner rejected. What remains of that idea is a topology,
  a non-Cloudflare IP for the container's YouTube traffic, and that is an owner decision (a proxy or
  a box), not a lift. Do not re-open it as a code question; the July roadmap carries the measurement.
- An "egress-safe" upstream stays safe only until it isn't. embed.reddit.com was this project's one
  unblocked Reddit read until about 13:00 UTC on 2026-10-22, when it began answering Cloudflare's egress
  with a 403 block page for every post. Every Reddit card was the failure card for three days, and
  only the scheduled check noticed (#108). The archive path in `src/platforms/reddit/normalize.ts`
  carries Reddit now: Arctic Shift's record, rendered only when Reddit's live crawler page shows the
  same title. Do not loosen that title match. It is what keeps the archive from showing a post Reddit
  removed. `embed_refused` falling to zero is the sign the block lifted. The archive is not reliable
  from here either: it rate-limits per address, and every Worker reaches a Cloudflare-proxied site
  from the same one (2a06:98c0:3600::103), so in one minute on 2026-10-26 it answered 429 to 15 of
  15 asks. Its answer is kept in R2 after the first success (`keptArchive`), which bounds the damage
  to a post's first card. Single requests looked fine when it was built; measure an upstream under
  load before depending on it. A dependable fix is an egress the archive does not share with every
  Worker, and that is an owner decision.
- `git add -A` sweeps in agent scratch. `.gitignore` has four essays about this. Always use
  slashless patterns. A `dir/` pattern won't match a symlink or a path that doesn't exist yet.

## Testing

`node --test`, no test framework. Test names are sentences stating the rule, and the body
explains the defect it prevents.

- Never touch the network. Stub `fetch`.
- Where module-level in-flight maps are involved, give every test you write its own id, or one
  test's parked promise becomes another test's answer.
- When behaviour changes, rewrite the test that pinned the old behaviour instead of deleting it, and
  say what you changed and why.

## Deploying

Production deploys from Cloudflare Workers Builds and nowhere else. It watches `main`, and what you
merge is what deploys: `npx wrangler deploy -c wrangler.production.jsonc` on `main`, and
`npx wrangler preview -c wrangler.production.jsonc` on other branches. **Never run either by
hand.** A hand deploy overwrites whatever the build shipped, and prod goes on looking healthy. That
has cost this project real downtime.

There are three configs:

| File | What it deploys |
|---|---|
| `wrangler.production.jsonc` | The public instance: the `mbedfx` Worker, its custom domains, the pinned container application, the production vars. The long history comments live here. |
| `wrangler.jsonc` | The generic config, a separate `mbedfx-selfhost` Worker on workers.dev with its own bucket, dataset and container application. `npm run deploy`, a plain `npx wrangler deploy` and the Deploy to Cloudflare button all use it. |
| `wrangler.free.jsonc` | The generic config without the container, for Workers Free. Nobody has run it on that plan. |

`npm run deploy` from a checkout can't overwrite production any more, because the generic file uses
a different Worker name. It still creates a real Worker in whatever account wrangler is logged into,
and that Worker runs its own containers and gets its own bill. Self-hosters want that. The owner
shouldn't do it by accident. `test/wrangler-configs.test.mjs` fails if the generic or free file names
a production zone, guest host, bucket, dataset or container application, or if `npm run deploy`
names the production file.

Every other wrangler command that picks its Worker from the config (`secret`, `tail`, `deployments`,
`versions`, `rollback`, `preview`) needs `-c wrangler.production.jsonc` to reach production. Without the `-c`
they reach `mbedfx-selfhost`. A `secret put` fed from a pipe or file creates that Worker if it's
missing and stores the secret there, and production keeps the old value. Naming the Worker also
works (`--name mbedfx`, or `tail mbedfx`; for `preview` it is `--worker-name mbedfx`, because its `--name` names the Preview). `containers list` and `containers info` work account-wide
and need neither. `test/wrangler-configs.test.mjs` fails when an `npx wrangler` command of that kind
in this file, `docs/CREDENTIALS.md`, `docs/METRICS.md`, `container/README.md` or
`wrangler.production.jsonc` does neither.

`npm run build` (tests + typecheck) is the gate Workers Builds runs. A red suite ships nothing.

Merging two PRs back-to-back races their builds, and the older commit can win. Wait for one deploy
before you merge the next, and verify against the deployed bundle. A green check doesn't say which
commit is live.

## Against the other embed fixers

Measured 2026-08-01 against FxEmbed, vxTwitter, fxTikTok, InstaFix and InstaFix Revived, and re-checked
2026-11-26 with embeds.now added (live probes from a residential host with Discord's user agent). The
README carries the feature table, and this section is not for publishing.

FxEmbed has three years of production traffic behind it, vxTwitter four. This project is newer
than every rival in the table except embeds.now (launched 2026-10-09), and no crowd has hit it yet. Treat "it works" as provisional until it has
survived a crowd, and expect first real traffic to find what the test suite cannot.

Breadth is the differentiator and the liability at once. Seventeen platforms of undocumented
endpoints break independently, on their own schedule. The domain count is no longer
the advantage it was (FxEmbed served seven live domains on 2026-11-26, and embeds.now lists about 23
per-site subdomains); the seventeen sites still are, and they are why failure cards and degrade paths
matter more here than in a single-platform fixer.

| Gap | Where it stands |
|---|---|
| No public JSON API | Closed. `/_api/v1?url=…` is documented in `docs/API.md` and shares `describeTarget` with `/_card`, so it cannot drift from the other three surfaces. Two rivals publish an API and FxEmbed ships OpenAPI specs; `public/openapi.json` (OpenAPI 3.1) is served at `/openapi.json` since 2026-08-12, and a derive-and-compare test fails when it drifts from the code that answers. Writing it is what found a live wrong answer: a walled TikTok share code was published as `not_a_post` about a post that exists. |
| No realistic self-hosting | Mostly closed. The suite runs in stock Node against `src/worker.ts`, `handle()` is already an adapter entry point, six of the eight Cloudflare surfaces it touches need only an object literal, and `container/` has no Cloudflare surface at all. Since 2026-08-12 the corrections that stood between "it would run" and "it would be safe to expose" have landed: the private-address guard the Worker half never had (`src/netguard.ts`, ported from `container/server.py`, with a `RESOLVE_HOST` seam for the DNS half a Worker cannot do), a configurable and additive `OWN_HOSTS`, a Twitter guest-token cache that works where the `cf` fetch option is ignored, a bound on the mux buffering fallback, and the `CacheLike` contract written down. Since 2026-11-25 the adapter exists too: `adapters/node/` serves `handle()` from node:http with a stand-in for each binding, and `adapters/node/compose.yaml` runs it beside the resolver. On a residential host four of five posts matched mbedfx.app (Twitter lacked its repost count), and compose built both images and ran them; CI builds neither. On Cloudflare, `wrangler.jsonc` deploys a separate `mbedfx-selfhost` and `wrangler.free.jsonc` the same without the container, and the README carries a Deploy to Cloudflare button, which nobody has clicked on a real account yet. Closed for a first run, still open for a crowd; the unknown is egress IP. The guide is `docs/SELF-HOSTING.md`. |
| No profile embeds | Closed where it was real, and measured closed where it was not. `/profile/{handle}` renders a Bluesky account (bio, avatar, three counts, join month) because bsky.app hands a crawler `og:title` and nothing else. Measured 2026-08-11 from Cloudflare egress, x.com, tiktok.com and instagram.com all already answer a crawler with a complete profile card, so a route for them would duplicate what Discord draws; Instagram's profile surfaces are additionally walled from this egress (HTTP 429, zero bytes, with a post-page control at 254 KB). Bare `/{handle}` and `/@{handle}` stay choosers: each names an account on two sites at once, so claiming one serves a card from a site nobody pasted. vxTwitter can claim bare handles because it serves one platform. |
| No operator metrics | Half closed. `docs/METRICS.md` documents the Analytics Engine SQL read path, and since 2026-08-12 a half-hourly cron renders one known post per platform through this worker's own handler and counts whether a real card came back (`src/smoke.ts`, `/_smoke`), added because Facebook was broken for up to a week and the detector was the owner pasting a link. That is a breakage detector, not an uptime monitor: it runs inside the worker it checks. It also told nobody: on 2026-10-14 its counters showed TikTok failing on almost every tick for a week, unread. Since then the cron keeps its own week in R2 (`src/health.ts`, published at `/_health`, with the Cloudflare location of each run), and `.github/workflows/health-check.yml` reads it twice a week, runs the checks again from GitHub's network (which also sees DNS, routes and a failed deploy), tests the container and the guest domains, and files `health-check` issues. There is deliberately no scrape endpoint: an in-Worker one would need an account-scoped API token at the edge, and `pool_unused` publishes whether the account pools are loaded. `/_clients` joined it on 2026-08-28, a sibling probe that runs inside the container on production egress and reports which YouTube player clients actually serve bytes; it takes no input and rides the existing authenticated `/resolve`, so it opens no new surface, and it degrades to 503 or 502 rather than 500 because a diagnostic that crashes tells an operator less than one that says it could not reach the container. It exists because `/_smoke` stayed green through a total container outage the same week. fxTikTok has a `/metrics`; this Worker doesn't. |
| No Discord component embeds | Closed for galleries, by measurement. Discord documented component embeds on 2026-10-05 (an inline `discord:component-embed` JSON block, 3,000 bytes, OG tags kept as the fallback). On 2026-11-26 vxReddit, embeds.now, ebfix and embed.waxdt.com served them live, vxTwitter used them for galleries over four items or mixed media, and FxEmbed had the code switched off. The same day the owner pasted the one-day `/_wait/e` test in Discord mobile: with a component embed in the head, Discord drew it and never fetched the activity document (700 rows, no 701), so the embed replaces the activity card. On the X video that cost the poster frame (a blank tile) and the footer's date. The owner kept today's card everywhere except a post with more than four pictures and no video, which now carries a component embed built to look like the activity card, nine pictures in a 3x3 grid (`src/render/componentembed.ts`). After the deploy that evening the owner pasted a 10-picture Threads post and a 10-picture Reddit gallery in the phone and desktop apps, and both drew as intended: nine pictures, the `-#` footer as small text and `<t:…>` as a real date. Reddit galleries of five to eight pictures followed the same evening, and each mosaic matched the converter's preview (three to a row, the remainder on top). Older mobile clients reportedly draw these as a blank box. |
| No card screenshots in the README | Four of the five show the card their project produces. The README shows a designed banner. |

Do not assume the converter page is unique. embeds.now has a paste-box converter and x1tt3r.com a
converter landing page (InstaFix Revived's went with its domain around 2026-10-01). This one adds cross-site
detection, the ambiguity chooser, share-code unfurling, and a preview of the card before the link is
sent.

## Identity

This repo sits under a folder pinned to the `shamu4life` GitHub identity. Use `gh` for issues and
PRs. Do not switch accounts or override the token env. If the identity guard blocks something,
surface it. Do not route around it.

**Two sanctioned exceptions, and neither is a violation to be tidied away.** Both act as
`github-actions[bot]`, both were the owner's explicit choice, and each is recorded in its workflow's own
header:

- `.github/workflows/ytdlp-freshness.yml` commits and opens its weekly bump PR. Chosen 2026-08-17,
  over an issue-only variant and over adding a PAT. The job only rewrites a version string in
  `container/Dockerfile` on a side branch; it cannot merge, cannot deploy, and touches nothing else.
- `.github/workflows/health-check.yml` opens, comments on and closes issues labelled `health-check`,
  twice a week. Chosen 2026-10-14, over an email-only variant and a Discord webhook, knowing it widened
  the first exception. It touches no code, branch, PR or deploy.

Since 2026-11-25 (owner-approved) the health check reads the repo variables `HEALTH_BASE` and
`HEALTH_GUESTS` and skips without `HEALTH_BASE`. The yt-dlp bump reads only `HEALTH_BASE`, for the
verify command in its PR body, and runs either way. Their identity and scope did not change.

Leave both alone, or ask before changing them. Do not restore them to the owner's account unasked, and
do not widen either to any other job.

Editing the yt-dlp workflow from a shell trips the identity guard, which pattern-matches the git
author-configuration lines it CONTAINS without being able to tell a workflow's contents from a
command being run. That is the guard working as designed rather than a bug to evade: surface it, as
above, and edit the file with a file-editing tool instead of a shell heredoc. Rewording prose to
dodge a false positive is fine; disabling or bypassing the guard is not.
