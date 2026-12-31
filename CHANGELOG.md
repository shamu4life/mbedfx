# Changelog

All notable changes to mbedfx are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Upgrading:** if you forked mbedfx and deploy the root `wrangler.jsonc`, it now names a different
Worker (`mbedfx-selfhost`), R2 bucket (`mbedfx-selfhost-media`), Analytics Engine dataset
(`mbedfx_selfhost_counters`) and container application (`mbedfx-selfhost-mediaresolver`). Deployed
as it is, it creates a second Worker with an empty cache, and the old one keeps its domains, its
half-hourly check and its container bill until you delete it. To keep your existing Worker, save
your old config under another name, such as `wrangler.mine.jsonc`, and deploy it with
`npx wrangler deploy -c wrangler.mine.jsonc`. If Workers Builds deploys your fork, put the same `-c`
in its deploy command. Pass it to `wrangler secret`, `wrangler tail`, `wrangler versions`,
`wrangler deployments` and `wrangler rollback` as well. Without it they act on `mbedfx-selfhost`,
and a `wrangler secret put` fed from a file or pipe creates that Worker to hold the secret. Don't
copy the old names back into `wrangler.jsonc`: `npm run build` fails when that file uses
mbedfx.app's names or sets `containers[].name`, and the old file did both unless you changed it.
If your fork's converter page should keep its media-only box, list your `d.` origin in
`PUBLIC_ORIGIN`: the box now shows only for a domain whose `d.` name is listed there or in
`OWN_HOSTS`. If your fork sets `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET`, set `REDDIT_USER_AGENT`
too, in Reddit's `web:<host>:<version> (by /u/<you>)` form: the default user agent no longer names
mbedfx.app's Reddit app and account, and it names no account at all. If your fork sets
`IG_ACCOUNTS`, the Worker now spends those accounts on age-gated Instagram posts too (see Added).
If it sets `X_ACCOUNTS`, the Worker now spends those on age-gated tweets, so before you deploy give
each X account a birth date and turn on its sensitive-media setting, or X may keep the media from it.
If it sets any of `X_ACCOUNTS`, `IG_ACCOUNTS` or `YT_ACCOUNTS`, the half-hourly check now spends one
account from each about four times a day to see whether it still works (see Added).
If you run the media container with a read-only root filesystem and `--tmpfs /tmp`, change that to
`--tmpfs /tmp:exec`. Docker's tmpfs doesn't let programs run, and Deno is now put together there. Without
the change YouTube videos stop playing. Nobody else has anything to do.

### Added

- **`/_health` says when a logged-in account dies.** Every six hours the half-hourly check reads one
  fixed age-gated item with an account from each pool that has one: a tweet with a video for
  `X_ACCOUNTS`, an 18+ video for `YT_ACCOUNTS` and a gated reel for `IG_ACCOUNTS`. The result goes
  into a new `x-pool`, `yt-pool` or `ig-pool` row as `ok`, `dead`, `withheld`, `walled` (YouTube's
  jar selected nothing) or `nojar` (the secret holds nothing usable). After two failures in a row the
  twice-weekly health check opens an issue that names the secret to reload and how. Timeouts, rate
  limits and HTML pages come out as `unknown`, which counts neither for the account nor against it.
  Before blaming YouTube cookies, the probe checks that an ordinary video still extracts without any,
  so a broken container shows up as `unknown`. Each probe's time is written
  down before the account is used, and if that write fails nothing is read.
  The probe keeps to the same per-minute and per-hour limits as a reader's read, its reads show up in
  the `login_` counters with `pool_probe` in `blob4`, and it never touches the cached YouTube record.
  A deployment with no accounts gets no rows and no reads. `docs/CREDENTIALS.md` has each verdict and
  its fix, under "How you know an account died".

- **Age-gated tweets can play, with a throwaway account.** Untested against X so far: nobody has
  run it with a real account, and the request and the answers it expects come from the source of
  yt-dlp 2026.11.23, gallery-dl and twscrape. When X's own guest answer calls a tweet "Age-restricted
  adult content" and `X_ACCOUNTS` holds an account, the Worker reads the tweet once with that
  account's `auth_token` and `ct0`, the way yt-dlp does when it has X cookies. The card that comes
  back is an ordinary one, with the video if the tweet has one, no blur and no label, and
  `/_api/v1` marks it `adult`. An ordinary, deleted, protected or suspended tweet never spends an
  account, and neither does a padded id. The limits are Instagram's: at most one read of a tweet
  every 15 minutes per Worker instance (and per colo on a custom domain), 3 reads a minute and 20 an
  hour per instance, and only what's left of the request's time. A 429 or an exhausted
  `x-rate-limit-remaining` rests that account until X's reset, for 15 minutes at most. `login_dead`
  goes up when X says an account is logged out, suspended or locked. Two counters are new on `x`.
  `login_withheld` means X gave a working account the age gate anyway, which usually comes down to
  the account's age or sensitive-media setting. `login_benched` means every account was being
  skipped when a read came due. `pool_unused` on `x` now counts only the 🔞 cards served after X's
  own age verdict while `X_ACCOUNTS` holds an entry with both `auth_token` and `ct0`, whether or not
  those values could go in a header. `docs/CREDENTIALS.md` covers exporting `auth_token` and `ct0`,
  and the checks to run after.

- **Age-gated Instagram posts can play, with a throwaway account.** Once Instagram itself says a
  post is age-restricted (the full page's `failure_reason` MA, or oEmbed's answer for a reel with no
  video) and `IG_ACCOUNTS` holds an account, the Worker reads the post once with that account's
  cookies, the way yt-dlp 2026.11.23 does when logged in. The card that comes back is an ordinary
  one, with the video and no blur. Ordinary posts never spend an account. Each Worker instance
  reads a gated post at most once every 15 minutes, a custom domain shares that across the colo, and
  an instance makes at most 3 reads a minute and 20 an hour, because `/_card` and `/_api/v1` are
  public. The read also gets only what's left of the request's time. The accounts take turns. If
  Instagram's answer says an account is logged out, locked or suspended, that post keeps the 🔞
  card, the account is skipped for a while, and `login_dead` goes up: that's your cue to replace it.
  A rate limit or a stray HTML page counts as `login_miss`, not as a dead account. `login_capped`,
  `login_late` and `login_nojar` count the reads that were due and not made. `pool_unused` on `ig`
  now counts only the 🔞 cards served while the pool holds an account. Nobody has tried it against
  Instagram yet: the secret wasn't set on mbedfx.app when this shipped, so the request and the
  answer it expects come from yt-dlp's source. `docs/CREDENTIALS.md` has the setup and the checks
  to run afterwards.
- **`/_api/v1` says when a post is rated 18+.** The new `adult` field is `true` for YouTube's age
  restriction, Instagram's age gate, Reddit's and Lemmy's NSFW tag, X's `possibly_sensitive`,
  Bluesky's porn, sexual and nudity labels, Imgur's mature flag, PeerTube's NSFW flag, and Twitch's
  sexual-themes and drugs labels. `sensitive` hasn't changed: it's still `true` for all of these, so
  code that hides `sensitive` posts hides the same ones it did before. A post that's `sensitive` but
  not `adult` carries only a content warning: one written on Mastodon or Misskey, media its author
  marked sensitive there, or Bluesky's graphic-media label. `public/openapi.json` has the new field.
- **A self-hosting guide and a Deploy to Cloudflare button.** `docs/SELF-HOSTING.md` now opens with
  a table of the four ways to run mbedfx (the button, Cloudflare from a checkout, Docker Compose, and
  Node without Docker) and gives each one copy-paste steps, followed by every setting in one place.
  The README has the button and a short "Host your own" section. Nobody has pressed the button on a
  real account or deployed on Workers Free yet, and the guide says so at each step. `package.json`
  describes each binding for the button's setup page.
- **mbedfx runs off Cloudflare, on Node.** `adapters/node/server.ts` serves the production handler from
  `src/worker.ts` on Node's own HTTP server, with nothing under `src/` changed, and
  `adapters/node/compose.yaml` runs it beside the `container/` resolver. Each Cloudflare binding has a
  stand-in: `public/` for assets, a directory for R2, an in-process mux runner and scheduled check, a
  `Map` for the cache, and a `waitUntil` that SIGTERM drains. On 2026-11-25, from a home connection,
  Bluesky, Reddit, Mastodon and YouTube posts drew the same card through it as on mbedfx.app. Twitter's
  card lacked its repost count. Later that day `docker compose` built both images on the same host and ran
  them. The cards matched again, and the adapter image held no `.env`. See `docs/SELF-HOSTING.md`.
- **`PUBLIC_ORIGIN` and `GUEST_HOSTS` are Worker vars.** `PUBLIC_ORIGIN` lists your origins, space- or
  comma-separated, primary first. Cards don't read it: they still take their links from the origin
  each request arrived on. The half-hourly check has no request, so it renders on the primary. Until
  now it used `https://mbedfx.app` on every deployment, forks included. Left unset, it uses
  `http://localhost`, and its results are the same. The fediverse routes also refuse every host you
  list, as the Node adapter already did. `GUEST_HOSTS` names the domains of another Worker that passes
  this one its post links over a service binding. There mbedfx answers only posts, profiles, share
  links and the media and documents a card links to, and marks each answer. On the Node adapter, a
  request for a guest domain or its `d.` name keeps that host, as it does through Cloudflare's service
  binding, so leave guest domains out of `PUBLIC_ORIGIN`. This used to be a fixed list of mbedfx.app's
  two domains, so nobody else could add one without editing the source. Unset now means none.
  mbedfx.app sets both in `wrangler.production.jsonc` and works as before.
- **`SITE_NAME` and `REDDIT_USER_AGENT` are Worker vars.** Every fork used to introduce itself to
  Reddit's OAuth API as the public instance's app and its owner's Reddit account, and to the Arctic
  Shift archive as `mbedfx.app`. Set `REDDIT_USER_AGENT` to your own, in Reddit's
  `web:<host>:<version> (by /u/<you>)` form. It's sent only when your Reddit app credentials are set,
  and the default, `web:<primary host>:v0.1`, names no account. The archive's user agent now starts
  with your primary `PUBLIC_ORIGIN` host, or with `mbedfx` when there isn't one, and the Reddit relay
  takes `ARCHIVE_USER_AGENT` so its `/selftest` can send the same string. `SITE_NAME` is the name your
  cards give your instance (`og:site_name` on every head, `provider_name` in the oEmbed document). It's
  `mbedfx` when unset. mbedfx.app sets all of these to what it sent before, so its cards haven't
  changed by a byte.
- **pin.it share links work, and the converter swaps the share code out.** Following a pin.it link lands on
  a URL with `sender=` in it, the sharer's Pinterest user id. The converter now turns
  `pin.it/{code}` into `/pin.it/{code}` (the host stays in the path because a bare `/{code}` reads as
  a profile handle), the Worker asks Pinterest's shortener which pin the code points to, and the
  converter swaps the link for `/pin/{id}` once that answer arrives, usually within a second. A link
  copied before then still carries the code, though the Worker itself never sends anyone through
  pin.it: clicking either form opens the plain pin page. A code that doesn't point to a pin, such as
  a board or a dead code, gets "Couldn't load this Pinterest post" in Discord, and the converter shows
  its old pin.it warning. In `/_api/v1`, send it
  as `?url=/pin.it/{code}`. The shortener was measured from a home connection on 2026-11-25. Nobody
  has measured it from Cloudflare's network yet.
- **Posts with more than four pictures show up to nine in Discord, in a 3x3 grid.** This covers
  Instagram and Threads carousels, Reddit galleries, Facebook posts, Imgur albums and TikTok photo
  posts. Their card is now a Discord component embed laid out like the usual card, with the author,
  the text, the counts, the pictures and a footer with the site name and date. A post with a video, a
  GIF or a spoiler tag keeps the usual card. So does a post quoting a video, a post whose translation
  hasn't come back yet (the usual card picks it up a moment later), and any post with four pictures or
  fewer. Other apps see no change. The converter's preview draws the same grid. On 2026-11-26 posts were pasted
  into the Discord mobile app through a temporary test route, `/_wait/e`. Wherever a page had a
  component embed, Discord drew it instead of the usual card, and on a video post the card lost its
  poster frame and its date. The route never reached a release and is gone. After the deploy that
  evening, a 10-picture Threads post and a 10-picture Reddit gallery came out as intended in both the
  phone and desktop apps: nine pictures in a 3x3 grid, the footer's date, no logo and no button.
  Reddit galleries of five, six, seven and eight pictures followed, and Discord laid out each one the
  way the converter's preview does: three to a row, with any extra pictures in a shorter top row.

- **YouTube downloads are timed by phase.** A new `phase_times` counter row says how much of a download went
  to starting yt-dlp, YouTube's player requests, its JS challenge, the wait YouTube asks for before some videos,
  the download itself and ffmpeg. It also records the container's age, location and load. On 2026-12-25 new
  containers took 10 to 15 seconds longer than old ones, and nothing recorded on what. The rows need the new
  container image; an old one works as before without them. `docs/METRICS.md` has the columns and a query.

### Changed

- **mbedfx.app's containers stay in the United States.** They were already limited to North America, and
  one of the places Cloudflare picked was Toronto. From 2026-12-27 to 12-31 YouTube refused 17 of 20
  tries from there with "Sign in to confirm you're not a bot", against 5 of 66 from Atlanta and Newark.
  `wrangler.production.jsonc` now sets `"jurisdiction": "us"` as well. The generic `wrangler.jsonc`
  sets no location, as before.
- **Deleted branches no longer leave container applications behind on mbedfx.app's account.** Cloudflare
  gives every branch's Preview its own container application and keeps it after the branch is gone.
  `scripts/clean-previews.mjs` now runs after each deploy and deletes the ones whose branch no longer
  exists on GitHub, unless something is running in them. If you deploy a fork through Workers Builds
  with Previews, `container/README.md` has the command to add.
- **mbedfx.app's containers have a second CPU.** YouTube videos made at the same time in one container
  shared a single one. With two at once, the JavaScript puzzle YouTube sets for each video now takes about
  2 seconds where it took 5, and with three about 3 where it took 7. One video alone is no faster. It
  costs next to nothing, because Cloudflare bills CPU by use and the memory stays the same.
  `wrangler.jsonc` stays on `standard-2`, so nobody else's deployment changes. `docs/METRICS.md` has a
  query to see whether YouTube's bot check turns up more often since then, and the number to go back at.
- **Posts rated 18+ lose the `[sensitive]` label.** Since the owner's call on 2026-11-29, an
  age-restricted YouTube video, an NSFW Reddit or Lemmy post, an X post with sensitive media, and the
  other ratings listed under Added unfurl like any other post, in Discord, Telegram and every other
  app. mbedfx never blurred them and doesn't now. For up to about half an hour after the deploy, a
  post cached before it can still show the old label. The 🔞 note on an age-restricted YouTube or
  Instagram video stays, and an age-restricted YouTube video still doesn't get YouTube's own player,
  which would only ask the viewer to sign in. Content warnings keep the label: the ones authors write
  on Mastodon and Misskey, media they mark sensitive, and Bluesky's graphic-media label. Reddit spoiler
  tags keep the blur and the `[spoiler]` text, and a Reddit post tagged both NSFW and spoiler now gets
  them too when mbedfx reads it from Reddit's API or the Arctic Shift archive, which name the tag.
  Until now such a post showed its text under the `[sensitive]` label. Reddit's embed page draws one
  overlay for both, so a post read from there is still treated as NSFW only and shows with no mark at
  all.
- **The converter page names the deployment it runs on.** Until now every copy carried mbedfx.app's
  domains, so a fork's page handed out `https://mbedfx.app/...` links, told readers to swap in
  mbedfx.app, and unfurled with mbedfx.app's link and image. The Worker now adds one script block to
  the page as it serves it, built from `PUBLIC_ORIGIN`, `OWN_HOSTS`, `GUEST_HOSTS`, `SITE_NAME` and
  the host the request came in on. The page takes its domain buttons and the domains it counts as its
  own from that block. Its fallback domain, its instructions and its `og:url`, `og:image` and
  `twitter:image` use the first `PUBLIC_ORIGIN` entry, and `og:image:alt` no longer names a domain.
  With that var unset they use the page's own domain, which is then the only button. Links take each
  domain's scheme from `PUBLIC_ORIGIN`, so the Node adapter on its default `http://localhost:8787` now
  hands out `http://` links that load, while guest domains stay on `https://`. The preview's footer
  shows `SITE_NAME`. The media-only box shows only for a domain whose `d.` name is listed. The unfurl
  image hasn't changed: `public/og.jpg` still shows the mbedfx.app wordmark, so replace it with your
  own 1200×630 JPEG (`docs/SELF-HOSTING.md` has the details). mbedfx.app gets the same file as before
  plus the block. Its config adds `OWN_HOSTS` for forsen.sex and the three `d.` names served outside
  `PUBLIC_ORIGIN`, so all five domains keep the box. Two things do change there. Opened on
  d.megapenispoopenfarten.sex or d.forsen.sex, the page now starts on the domain under the `d.`, where
  it used to start on mbedfx.app. On a workers.dev preview the media-only box is greyed out, because a
  preview has no `d.` name. The page also stops sending an ETag, so a browser downloads it in full on
  each visit instead of revalidating.
- **`/openapi.json` points a generated client at the host that served it.** Its `servers` list named
  mbedfx.app's three domains, so a client built from a fork's copy talked to mbedfx.app. The list is
  now the relative `/`.
- **The twice-weekly health check names its instance in repo variables.** `HEALTH_BASE` (the
  instance origin) and `HEALTH_GUESTS` (guest domains, if any) replace the mbedfx.app address and the
  two guest domains written into `.github/scripts/health-check.mjs`. A fork without `HEALTH_BASE`
  skips the job, where it used to check mbedfx.app and file issues about it in the fork. The weekly
  yt-dlp bump PR names the same instance in its verify command.
- **The YouTube promise is off unless `YT_PROMISE` is `on`.** Until now only `off` turned it off,
  so a deployment that never set the var promised Discord an mp4 for a cold short video whenever
  it knew the video's length. On 2026-11-24 that promise made Discord's window one time in eight,
  and every miss left a player in the message that never plays. mbedfx.app already had
  `YT_PROMISE: "off"` in its config (now `wrangler.production.jsonc`), so it renders the same cards
  as before. Self-hosters who left the var out now get YouTube's own player on a first paste, as
  mbedfx.app does. To get the promise back, set `YT_PROMISE=on`.
- **The root `wrangler.jsonc` can be deployed to any account.** It has no routes, so the Worker
  answers on `<name>.<your-subdomain>.workers.dev`. The Worker, its R2 bucket, its Analytics Engine
  dataset and its container application all have their own names, so a deploy into the account that
  runs mbedfx.app can't touch mbedfx.app's. The file sets no vars, and `keep_vars` stops a deploy
  from deleting vars you set in the dashboard. Workers Logs stay off. For a domain of your own, add a
  custom domain in the dashboard. Wrangler only publishes domains a config lists, so deploys leave it
  alone. The file also has the one-time command that gives the bucket its 60-day expiry.
- **mbedfx.app's settings live in `wrangler.production.jsonc`:** its domains, its pinned container
  application, `YT_PROMISE: "off"`, and the comments explaining each setting. Workers Builds deploys
  it with `-c`.
- **`npm run deploy` now runs `wrangler deploy` on the generic config.** It creates or updates the
  `mbedfx-selfhost` Worker in whatever account wrangler is logged into, containers and their bill
  included. Until now the script refused to run.
- **`wrangler.free.jsonc` is an untested starting point for Workers Free.** It's the generic config
  minus the container, since Workers Free has no Containers. Videos that need muxing show their cover
  still, and YouTube cards use YouTube's own player. Nobody has deployed it on the Free plan or
  measured the Worker against Free's limits of 10 ms of CPU and 50 subrequests per request.
- **Both generic configs have a `previews` block.** New Workers, including the ones the Deploy to
  Cloudflare button makes, build every branch other than `main` as a Worker Preview, and
  `wrangler preview` stops with an error when the config has no such block. Each Preview gets Workers
  AI, the Durable Objects, the container (not on Free) and an Analytics Engine dataset of its own. It
  gets no R2 bucket, because a Preview's bucket has to be created by hand first. In a Preview, then,
  a video that needs muxing shows its cover still, and translations and post records are fetched
  again on every view. The comment in `wrangler.jsonc` shows how to add a bucket. Nobody has built a
  Preview from either file yet.

### Fixed

- **A Facebook reel no longer turns into a picture.** The card used to wait for yt-dlp to say that a link
  was a video. When yt-dlp was refused, or took longer than 4.7 seconds, the card became a photo of the
  reel's cover, stayed in the cache like that, and no video was made. Facebook keeps yt-dlp waiting 7 to
  9 seconds for some reels, and Discord gives up at about 10. The Worker now reads the reel's own page
  at the same time, which takes about a second, and copies the finished video file named there without
  starting a container. yt-dlp still does the job when the page gives no file or no length, or when the
  copy fails. If Facebook refuses yt-dlp, a second container tries once. A stored video is served right
  away, even while yt-dlp is still working on its details. `/watch` links and share links to a video work
  the same way. In a script that asks for cards the way Discord does, 5 of 14 reels played on the first
  paste before this change. With it, 30 of 30 reel and `/watch` links did, the slowest in 7.3 seconds.
- **An idle container goes to sleep.** The containers that download and join videos were meant to stop
  after 5 minutes with nothing to do. None ever did, because they ignored the signal that asks them to.
  mbedfx.app's four ran 94 container-hours a day for about five minutes of CPU. They now stop by
  themselves. Over the requests of 2026-11-26 to 12-22 that would have been 17 hours a day, and about $30
  a month where it was $163. The first video after a quiet spell is ready about 1.5 seconds later, because
  a container has to start first. Some starts are slower: of 50 on the test day, one took 6.5 seconds and
  one more than 12. To keep containers awake, raise `IDLE_S` in `src/container.ts`.
- **A deploy lets running downloads finish.** A container that is being replaced now finishes its
  downloads first. A test deploy replaced all four during 119 downloads and cut none. A download still
  running 5 minutes after a deploy can be cut, because Cloudflare then resets the Durable Object it
  goes through.
- **The container image uploads in smaller pieces.** On 2026-12-26, 12 of 14 builds failed with
  `net/http: timeout awaiting response headers`. Cloudflare's registry was slow to accept the image's
  largest layers, 172 MB of ffmpeg and 44 MB of Deno, and Docker stops waiting after 30 seconds. The
  image now has twelve layers of about 15 MB. It is also 67 MB smaller, without a graphics driver that
  Debian installs with ffmpeg and nothing here uses. The versions of ffmpeg, Deno and yt-dlp are the
  same as before. Deno is now in parts, which each container puts together as it starts. `/_clients` has
  a new `deno` field with its version, or `none` if it can't run. Without Deno no YouTube video plays.
- **mbedfx.app's containers stay in North America.** TikTok gives a container in Europe no video
  address, and Discord then draws the plainer card. A container that wakes up can land anywhere, so
  `wrangler.production.jsonc` now limits the regions. `wrangler.jsonc` doesn't; `docs/SELF-HOSTING.md`
  has the line to add.
- **`RESOLVER_LOCATION` says where the containers' Durable Objects go.** Every request to a container
  passes through one. Unset, Cloudflare puts each near its first request, and 7 of mbedfx.app's last 16
  landed in Europe or Australia. mbedfx.app now sets `enam`, eastern North America.
- **A TikTok card can't be held up by a container that won't start.** It waits 3 seconds for the
  container's answer, then uses an address that takes Discord two redirects to follow. Until now nothing
  limited the wait.
- **YouTube videos pasted once are ready sooner after a refusal.** YouTube refuses mbedfx.app's
  downloads on and off with "Sign in to confirm you're not a bot", even with a working account: 13 of
  23 in one 15-minute stretch on 2026-12-24. The refusal takes about 2 seconds and asking again often
  works, but the next try was 35 seconds away, then 2 minutes, then 20. One ordinary 94-second video
  needed three tries and more than two minutes. A refused download is now tried once more straight
  away, from a different container, and whoever was waiting for the first try gets the second one's
  answer. Other failures aren't retried this way. A card whose video was refused can take longer to
  appear, because it waits for the second try, but only up to the limit it already had for a slow video.
- **A refused YouTube video no longer runs up an account's downloads.** Every request for a video that
  wasn't ready started another download. A converter tab left open could cost 40 tries on an account, and
  a script that followed the API's advice and asked again every 5 seconds cost 43 in 5 minutes. When a
  refused download fails its second try as well, requests now start no download for the next 45 seconds
  and are told "not ready" at once. The same tab costs 20, the same script 16. A single paste went the
  other way, from 4 to 8, because each of its four attempts can be two tries. `docs/CREDENTIALS.md` has
  the counts. A tab left open on a refused video now asks YouTube less often, so it can wait longer for
  it. In a simulation of 300 videos with 57% of tries refused, nine tabs in ten had their video within
  72 seconds, up from 40, or within 157, up from 71, when the refusals came in waves.
- **A slow YouTube video is ready as soon as its download ends.** Cloudflare cuts off whatever a request
  started 30 seconds after the card goes out, and a download that was cut began again from nothing. On
  2026-12-25 that happened to 8 of 28 new videos, which were ready after 53 to 63 seconds. YouTube
  downloads now run in the video's own Durable Object, which gets 15 minutes and runs one at a time.
  `/_media` stays with a long download until it ends, where it used to give up after about 34 seconds.
- **A download that was cut off no longer blocks its video.** It stayed on the books, so later cards could
  keep saying the video was on its way after it had been stored, and the scheduled tries could wait for it
  and fetch nothing. It's now dropped within 5 seconds. This is for the platforms whose downloads still run
  in the request, such as Bluesky and Reddit.
- **A long translated post keeps its "🌐 Translated from…" line.** When the English filled the card, the
  line was cut off with everything after it, so a machine translation read as the author's own words. The
  translation is now cut a little shorter to leave room for it.
- **Japanese headlines are no longer read as Chinese.** A headline that is mostly kanji was labelled
  "Translated from Chinese", and Google was asked to translate it as Chinese too, which garbled the
  English. A headline with only one hiragana besides の can still be misread.
- **Paths like `/credentials` no longer start YouTube downloads.** An 11-character path is read as a
  YouTube id, the way `youtu.be` links are. On 2026-12-23 something that looks like a secret scanner
  asked mbedfx.app for `/credentials`, `/configprops` and `/requestlogs`, and each one sent the
  container to download a video that doesn't exist, several times, with the `YT_ACCOUNTS` cookies
  attached. For a link it has no recent card for, mbedfx now asks YouTube's oEmbed before it starts
  a download. When YouTube says there is no such video, the link gets the usual "Couldn't load this
  YouTube post" card. So does a deleted video, except some that YouTube took down itself: those
  answer the way a private video does and still draw a card. Once YouTube's player API agrees, or if
  the id is one YouTube could never issue, new links to it aren't checked again for 15 minutes in
  that Cloudflare location. An unclear answer changes nothing. If oEmbed is slow, the download
  starts after 2.5 seconds without it, and the card waits up to 4.5 for the title. A card that still
  has none isn't cached, so the next paste can get it. Files mbedfx has already stored keep playing
  in the messages they were pasted in, even after YouTube deletes the video.
- **More foreign posts should be translated on the first paste.** Google's translator refuses about a
  third of mbedfx.app's requests (420 of 1347 in the four weeks to 2026-12-23), and the Workers AI
  model behind it took a median of 13 seconds to answer, because it reasoned before replying. The card
  waits 1.5 seconds. So when Google refused, the first paste kept the original language, and Discord
  doesn't redraw a card it has already posted. The model is now told not to reason
  (`enable_thinking: false`). In a test of 11 posts in eight languages it answered in 0.7 to 2.6
  seconds, and one reader found the translations no worse. That test went through Cloudflare's REST API,
  not the Worker, and ran each post once.
- **A card uses a translation as soon as there is one.** It used to wait for the copy going into storage
  as well. A card that is still waiting also checks storage four times a second, and once more just
  before it gives up, so the second document Discord fetches can use the answer the first one started.
  The wait is still capped at 1.5 seconds. Two other waits are gone: a refused request no longer follows
  Google's redirect, and Google isn't asked a second time once it has refused.
- **Fewer translations should come back empty.** For about one refused post in five nothing was stored at
  all, because the model spent its whole token limit reasoning or returned an error, and the next paste
  had to start over. None of the 11 test posts came back empty with reasoning off, against 2 with it on.
  `translate_none` counts what's left.
- **An empty or failed translation can't pin the untranslated card.** One that came back in time was
  cached with the card for 15 minutes. Now the card isn't cached, so the next paste tries again, and a
  post with more than four pictures keeps the card whose second document can still bring the translation.
  `/_api/v1` answers `pending: true` for such a post, and for one that fails every time it keeps
  answering that. `docs/API.md` and `openapi.json` used to say `pending` always clears.
- **`translate_pending` says which render lost.** It counted the page head and the document behind it as
  two losses, and English posts as losses too, so it read about half when 20% to 27% of first pastes
  were untranslated. Translation rows now carry `head`, `activity` or `card` in `blob4`,
  `translate_pending_en` takes the English posts back out, and `docs/METRICS.md` has the query for the
  real rate.
- **The queries in `docs/METRICS.md` run again.** Analytics Engine began rejecting
  `_sample_interval * (condition)`, which 8 of them used. They use `sumIf` now, and all 20 were run
  against the live dataset.
- **`yt-pool` no longer calls a working YouTube account walled because of one video.** YouTube walls
  some 18+ videos for a signed-in account one video at a time, and which ones changes. The first probe
  on mbedfx.app (2026-12-06) asked for one video, got nothing, and reported `walled`, while the same
  account played two other 18+ videos two minutes later. The probe now tries three known-playable 18+
  videos in order and passes on the first that plays. It reports `walled` only when all three come back
  empty and an ordinary video still extracts. `/_health` shows which video answered as `probedPath`.

- **An X answer with its author only under `legacy` now names the author.** The reader is shared, so
  this applies to every tweet on the guest path as well as to the logged-in read. yt-dlp's query id
  answers that way (checked with a guest token on 2026-11-29): the handle, name and avatar under
  `user.legacy`, and no
  `user.core` or `user.avatar`. A guest answer in that shape used to draw a card with no author,
  linked to `x.com/i/status/…`. The query id the guest path sends still puts the author under
  `user.core`, and those answers read exactly as before.
- **Age-restricted YouTube videos play when the account pool can open them.** With `YT_ACCOUNTS`
  set, an age-restricted video still got the "Sign-in required, so no preview here" note and no
  player, though the signed-in download worked. On 2026-11-29 mbedfx.app held a complete 177-second
  file for one such video while its card refused to play it. yt-dlp labels a video 18+ whether it's
  signed in or not, so the label couldn't tell the two cases apart. The container now also reports
  whether the signed-in lookup found a format to download, and the card plays the video when it did.
  Like any 18+ card it has no `[sensitive]` label, and `/_api/v1` still says `adult: true`.
  Without `YT_ACCOUNTS`, or when the account can't open the video, the card hasn't changed, and
  `yt`/`pool_unused` now counts only that second case. The first paste of such a video is built
  before the signed-in lookup answers, so it can still show the note. mbedfx doesn't cache that
  card, and the next paste plays. If you build the `container/` image yourself, rebuild it: an older
  image doesn't send the new field, so the note stays.
- **Instagram photo cards now show the author's picture when the account has a story up or the post
  is a collaboration.** Two of ten posts checked on 2026-11-26 had no avatar for one of those reasons.
  Instagram's header for a collaboration has one picture per account, and the card now uses the one
  whose profile link names the author. Operators also get two new counters,
  `embed_ok` and `gql_loggedout`, which say which Instagram stage drew a card (`docs/METRICS.md`).
- **Threads posts that share an Instagram post show its pictures, and Threads replies say who they
  answer.** A Threads text post linking an Instagram carousel got a card with no pictures, although
  Threads shows the carousel inside the post. The card now has those pictures, under the Threads
  post's own author and text. A reply opens with the ↩ line naming the account it answers, as replies
  from X and Bluesky already did. FixTweetBot's FIXERS.md comparison (tested 2026-11-08) found both.
  Neither fix has been pasted into Discord yet. A shared Instagram video wasn't among the examples,
  and if Threads sends one without a playable link, the card shows its cover picture.
- **Facebook group links that point at one post now show it.** A
  `facebook.com/groups/{group}/?multi_permalinks={post}` link said "Not found", and the converter
  dropped the post id and handed out the group's home page. The link now draws the same card as
  `/groups/{group}/posts/{post}/`, and the converter gives that `/posts/` link. A group's home page
  still says "Not found", and so does a link listing more than one post.
- **The `/fb/` and `/th/` site codes work on Facebook query links and Threads share links.**
  `mbedfx.app/fb/photo/?fbid=…`, `/fb/photo.php?fbid=…`, `/fb/watch/?v=…`, `/fb/story.php?…`,
  `/fb/permalink.php?…` and `/th/share/{code}` answered "Not found" though the same links without the
  code worked, and now give the same card as those links. The converter's "Read as" list adds the
  code to the front of the link, so picking Facebook on a photo or video link, or Threads on a share
  link, used to swap a working link for a dead one.
- **Three picks in the converter's "Read as" list handed out a dead or wrong link, and now don't.**
  Picking YouTube on a `youtube.com/watch?v=…` link gave `/yt/watch?v=…`, which answered "Not found",
  and now plays like `/watch?v=…`. Twitch was worse. On a `clips.twitch.tv/embed?clip=…` link the card
  was for a clip named "embed", the player's own path, instead of the clip the link names. Dailymotion,
  Streamable, Imgur and some Twitch links already come out of the converter with their site code
  (`/dm/…`, `/st/…`, `/im/…`, `/tw/…`), and picking a site on one of them put a second code in front:
  `/dm/dm/…`, also "Not found". The picked code now replaces the one already there, and a
  `clips.twitch.tv/embed` link with no clip in it is refused.
- **A site code no longer reads another site's path word as an id.** With `/st/`,
  `/im/` or `/tw/` in front of a single word, the Worker read the word as that site's id, so
  `mbedfx.app/st/watch?v=…` was a Streamable video called "watch", `/im/watch` an Imgur image, and
  `/tw/watch` and `/tw/Embed` Twitch clips. Picking Streamable, Imgur or Twitch in the converter's
  "Read as" list on a YouTube link handed out links like these. Any word a supported site uses in its
  links, and any site code, is now refused there however it's capitalised. Most of these links now say
  "Not found". One that ends in `/p`, `/v` or `.mp4` can be read another way, with the site code as an
  account name: `/st/reel/p` is the Instagram post "p" by @st. A real Streamable, Imgur or Twitch id
  that spells one of those words is refused too as `/st/{id}`, `/im/{id}` or `/tw/{id}`, so the
  converter now writes it the site's other way: `streamable.com/video` comes out as `/st/e/video`,
  `imgur.com/share` as `/im/share.gifv` and `clips.twitch.tv/watch` as `/tw/embed?clip=watch`.
  `clips.twitch.tv/videos` is read as a clip too. It used to be refused as a video, but Twitch keeps
  its videos on twitch.tv.
- **mbedfx links pasted back into the converter keep their post.** The converter used to pass one of
  its own links through unchanged. So `mbedfx.app/st/video`, `/im/share` and `/tw/watch`, which it
  handed out in 1.17.0 for `streamable.com/video`, `imgur.com/share` and `clips.twitch.tv/watch`, would
  have said "Not found" after the change above, on the guest domains too. Now it rewrites each one the
  way it writes the site's own link: `/st/e/video`, `/im/share.gifv` and `/tw/embed?clip=watch`. It
  refuses `/tw/Embed`, since no clip has that name. A site code in front of a word that names no post,
  such as `/x/status` or `/rd/gallery`, comes back as it was pasted, without the stills or videos
  ending. With that ending added, the Worker read the `p` or `v` as an id, so `/x/status` with "all as
  stills" ticked became `/x/status/p`, the X post "p". A query left on the link doesn't change any
  of this: `/st/video?v=…` becomes `/st/e/video` without the query, and `/x/status?v=…` comes back as
  pasted. Only a query that holds the post's id, like `?v=` on `/yt/watch?v=…`, leaves the link and
  its ending alone.
- **The converter refuses the few ids no link can reach.** A Streamable id, or an Imgur album or
  gallery id, that is one of the Worker's lowercase "which site?" words (`settings`, `followers`,
  `gallery` and ten more) has no spelling the Worker reads. The converter says so now instead of
  handing out a dead link, and `streamable.com/followers` no longer comes out as a "which site?" page
  offering X and Instagram. The same words are refused on a bare `imgur.com/` link, such as
  `imgur.com/gallery` or `imgur.com/search?q=cats`, and on an mbedfx link that carries one, such as
  `/st/followers`. `imgur.com/gallery` and `imgur.com/search` are Imgur's own pages, and no image has
  any of these names. Before this, `followers` and `following` came out as that "which site?" page,
  except as an Imgur gallery id (`imgur.com/gallery/followers`), where they said "Not found" like
  every other word. An mbedfx link like `/st/followers` came back unchanged.
- **Picking Reddit on a Reddit gallery link works.** `mbedfx.app/rd/gallery/{id}` answered "Not
  found", so for a `/gallery/{id}` link, which Reddit and Imgur both use, the "which site?" choice
  for Reddit went nowhere. It now draws the same card as `/comments/{id}`, and the converter turns a
  `reddit.com/gallery/{id}` link into `/rd/gallery/{id}` instead of a link that stops at the "which
  site?" question. Instagram isn't offered for these links any more. No Instagram post has a
  `/gallery/` link, so that choice could only say "Not found", and the API now lists `["rd","im"]`
  as their `candidates`. For the same reason the converter refuses an `instagram.com/gallery/…` link,
  which it used to turn into a "which site?" page.
- **No Twitch clip is called "embed".** `/clip/embed`, `/{channel}/clip/embed`, the same two with
  `/tw/` in front, and `/embed?clip=embed` gave a card for a clip called "embed". That's the address
  of Twitch's clip player, so no clip has the name. The path forms now say "Not found" however
  "embed" is capitalised, apart from a few longer links that are read another way, such as
  `/tw/status/clip/embed`, a post on X. `/embed?clip=embed` gets the same "which site?" page as an
  `/embed` link with no usable clip. The converter refuses `clips.twitch.tv/embed`,
  `clips.twitch.tv/embed?clip=embed` and `twitch.tv/{channel}/clip/embed` however they're capitalised,
  and reads `clips.twitch.tv/Embed?clip=…` as the clip it names.
- **Threads short links open the Threads post.** `threads.com/t/{code}` and `threads.net/t/{code}`
  went to TikTok first, and when TikTok didn't know the code the card was a "which site?" page. Its
  Threads choice, `mbedfx.app/th/t/{code}`, said "Not found". A Threads `/t/` code is the post's own
  code: on 2026-11-26 the `/t/` links of five Threads posts each redirected to the post with the same
  code. So `/th/t/{code}` now draws that post, and the converter turns a Threads short link into it.
  A `/t/{code}` link without `/th/` still asks TikTok first, and `/_api/v1` answers `/th/t/{code}` the
  way it answers `threads.com/@i/post/{code}`.
- **A deleted Threads post gets the "Couldn't load" card.** On 2026-11-27 mbedfx.app drew a deleted
  Threads post, and a code Threads never issued, as a post by "Threads • Log in", with "Join Threads
  to share ideas…" as its text, a picture from no post, and a date worked out from the code. Threads
  had answered with its login page, and `/_api/v1` returned that page as `ok: true`. A page now
  counts as the post only when its title names the post's author, so these links get the failure
  card and `/_api/v1` answers `fetch_fail`. A real post can now come out without its caption or its
  picture: when only one of the two pages mbedfx reads is the login page, the card leaves out what
  that page would have given instead of showing the login page's text or image.
- **`RESOLVER_SECRET` was documented as protecting the Cloudflare container, and it doesn't.**
  `container/README.md` said to set it on the container as well as the Worker, and nothing in this
  repo puts it there: the container's Durable Object passes it no environment, so the container never
  checks the header. On Cloudflare only the binding reaches the container. Under Docker Compose the secret is enforced as before.
- **Pinterest "shared with you" links convert to the bare pin.** The converter turned
  `pinterest.com/pin/{id}/sent/?invite_code=…` into `/pin/{id}/sent`. Now it gives `/pin/{id}`, and
  so do the `{slug}--{id}` spelling and links ending in `feedback` or `visual-search`. Cards were
  already right, since the Worker ignores those endings; only the link changes. A `/pin/` link the
  Worker doesn't read as a pin comes out unchanged.
- **Facebook posts name their page in the document Discord reads.** The 2026-08-12 platform audit
  found the Mastodon-style document for `/WYFF4/posts/1596906778724399` with empty `id`, `username`
  and `acct` fields and a link to `/users/user/` (issue #49). Those fields now hold the page's name
  (`WYFF4`), taken from the pasted link or from the page link Facebook prints on the post. Our own
  byline doesn't change (`WYFF News 4`). What Discord prints from the new fields hasn't been checked
  in a real paste yet; it may now add `@WYFF4`. A post where neither link names a page, such as a
  group post, keeps the empty fields.
- **More Facebook cards show a real date instead of 1970.** Posts read from Facebook's embed plugin
  use the time the plugin stores on the post (`data-utime`). A Facebook video whose container answer
  has no `timestamp` uses its `upload_date`, as YouTube already does. Three kinds still have no date:
  posts read from the og: page, plugin posts without that time, and videos with neither field. Their
  cards now show no date at all instead of 1970 (next entry), and `/_api/v1` still says
  `createdAt: null`.
- **Cards for posts with no known date no longer say 12/31/69 (issue #49).** When mbedfx had no date
  for a post, the document Discord builds a media card from carried 1970-01-01, and Discord put it in
  the footer ("mbedfx • 12/31/69, 7:00 PM" on the client it was checked on). The date is now left
  out, and the footer reads "mbedfx". The fix is in the renderer, so it covers every site: Facebook
  posts read from the og: page, a YouTube video whose date hasn't loaded yet, and posts from the other
  sites that sometimes arrive without one. On 2026-11-25 one Facebook post was pasted into Discord
  twice through a temporary test route, once as mbedfx sent it then and once without the date. Both
  drew the full card with its picture, and only the first showed 12/31/69. The route never reached a
  release and is gone. The converter's preview follows the card and shows "mbedfx" where it used to
  show 12/31/1969 with a "no upload date" warning. `/_api/v1` already sent `createdAt: null` for
  these posts and still does. An undated card with a video hasn't been pasted yet.
- **Off Cloudflare, the scheduled check needs `SMOKE_RUNNER` bound.** `docs/SELF-HOSTING.md` (and the
  1.17.0 entry below) said a self-hosted deploy could leave it unset. Without it the cron's fallback
  reads `caches.default`, which Node doesn't have, so every tick would throw. The adapter binds a
  stand-in. The same page now shows the current `Deps` and counts 24 `waitUntil` call sites, not
  fifteen.

### Security

- **A self-hosted instance won't fetch the domain it's being asked on.** The fediverse routes take
  the instance from the link's path. So `/embed.example.com/post/1`, requested on embed.example.com,
  made the deployment fetch itself unless its operator had listed that domain in `OWN_HOSTS`. On
  Cloudflare that request comes back in through the edge and skips the zone's WAF. Now the Worker
  passes each request's domain to the guard, plus the domain under it on a `d.` host, and the request
  is refused without any setting. A deployment with two or more domains still needs `OWN_HOSTS`,
  because a request on one can name another. Nothing changes on mbedfx.app, whose domains were
  already on the built-in list.

## [1.17.0] - 2026-11-24

**Upgrading:** self-hosters run a full `wrangler deploy` so the container rebuilds (the `g17` `RESOLVER_GENERATION` bump in the code moves instances over), and set `YT_ACCOUNTS` to one or two throwaway YouTube accounts if YouTube asks their network to sign in. For API consumers, `still: true` with `muxing: false` can now also mean every mux attempt failed.

### Added

- **More accounts than one secret can hold.** A Worker secret is capped at about 5.1 kB, so
  `YT_ACCOUNTS` fits two YouTube accounts. `YT_ACCOUNTS_2` and `YT_ACCOUNTS_3` (and the same
  for `IG_ACCOUNTS` and `X_ACCOUNTS`) now join the same pool. See `docs/CREDENTIALS.md`.
- **`/_igprobe` asks Instagram's two GraphQL queries from the Worker and reports what each one got.**
  The fallback that rescued 43 to 70 Instagram cards a day stopped working on 2026-11-19, and
  videos started showing as stills the same day. yt-dlp has since moved to a different query. From a
  home connection both answer "Rate limit exceeded" or a login page, which says nothing about
  Cloudflare's network, so this runs them from the Worker. It takes no input, publishes no URL or
  token, and caches its answer for five minutes.
- **`/_clients` now tests YouTube's HLS path too.** Some videos give our player clients nothing but
  HLS playlists, and the existing rows only test a direct download of "Me at the zoo", so they stayed
  green while `zp8_bKhhnlw` failed every mux. The new `hls` row runs the mux's own clients and
  format selector on that video, then fetches the playlist and its first segment from the container's
  network. See `container/README.md`.

- **A twice-weekly health check that opens an issue when something breaks.** The half-hourly smoke
  cron (`src/smoke.ts`) has counted its verdicts since 2026-08-12 and told nobody: when the counters
  were finally read on 2026-10-14, TikTok had failed on almost every tick since 2026-10-06 and
  Instagram on about half, while a `/_smoke` run that morning passed all seventeen checks. Each
  scheduled run is now also folded into one small R2 object (`health/smoke.json`, eight days, per check
  and per day, with the Cloudflare location it ran from and how many runs in a row have failed), and
  `/_health` publishes the last seven days of it (`src/health.ts`; JSON, no input, not cached, declined
  on the guest domains). `.github/workflows/health-check.yml` reads it every Monday and Thursday, runs
  `/_smoke` twice a minute apart from GitHub's network, asks `/_clients` for the container, checks both
  guest domains and their `d.` names, and opens one issue labelled `health-check` per problem, comments
  while it stays broken and closes it when it passes. The thresholds (20% of a week's runs, six failures
  in a row, two hours with no recorded run) are in `.github/scripts/health-lib.mjs` and pinned by
  `test/health-check.test.mjs`; the record by `test/health.test.mjs`. The issues are opened by
  `github-actions[bot]`, the owner's call, recorded in the workflow header and CLAUDE.md. How to read it
  is in `docs/METRICS.md` under "The week it keeps, and who is told".

- **The scheduled check runs from eastern North America.** A Cron Trigger runs wherever Cloudflare
  puts it, and from 2026-10-05 that was mostly Mumbai and Osaka. From there TikTok serves no video and
  Instagram refuses the full post page, so TikTok's row failed every tick for a week while real Discord
  pastes, which mostly leave from ATL, failed zero times. The run now happens inside a Durable Object
  created with `locationHint: "enam"` (`SMOKE_RUNNER`, `src/smokerunner.ts`, migration `v3`), and its
  requests leave from there. The record keeps each run's colo, so `/_health` shows where it landed.
  When the object cannot be reached the tick is not recorded, rather than measured from the cron's own
  location. Without the binding (self-hosting) the check runs in place as before.

- **Post links work on `sorryifuckedyour.mom` and `hotsinglesnear.you`.** Both domains belong to the
  owner's `you-stupid` Worker, which keeps its own page at `/` and its own files, and hands every other
  path to this Worker through a service binding. So `hotsinglesnear.you/jack/status/20` draws the same
  card as `mbedfx.app/jack/status/20`, every callback the card names stays on that host, and a person
  who clicks it is sent to the post. Only embed routes are answered there (posts, profiles, share codes,
  short links, `/_media/`, the activity document and oEmbed), each marked `x-mbedfx-guest: served`.
  Everything else (`/`, `robots.txt`, a bare `/{word}`, the JSON API, the converter's endpoints and the
  diagnostics) is a plain unmarked 404, and `you-stupid` serves its own page instead, so a typo on
  those domains still lands where it did. A failure here also comes back unmarked, so it can never
  replace that page. Both hosts are refused by the fediverse SSRF guard. `d.` works on them too
  (`d.hotsinglesnear.you/jack/status/20` is the file): `d.sorryifuckedyour.mom` and
  `d.hotsinglesnear.you` are custom domains of `you-stupid` as well (shamu4life/you-stupid#22), and the
  worker reads the `d.` off the hostname there as anywhere. A trailing `.mp4` also works. New in
  `src/guesthost.ts`, tested offline in `test/guesthost.test.mjs`. Not yet measured from a Worker: it
  needs `you-stupid`'s binding deployed.

- **The converter offers `sorryifuckedyour.mom` and `hotsinglesnear.you` as domain buttons**, beside
  `mbedfx.app` and `megapenispoopenfarten.sex` (owner's call; `forsen.sex` stays recognised and not
  offered). With one of them selected, "media only" puts `d.` on the host as on the official domains
  (`d.hotsinglesnear.you/…`). For a day before the `d.` names existed it put `.mp4` on the path instead.
  A link the converter emits that a guest host does not answer (a bare `/{handle}`, a path that names
  neither a post nor a Bluesky profile) is still handed out, and the preview now says it opens the
  other site's page there. `/_card` echoes the guest rule as `guestDeclines`, so the page has no copy
  of it. Tested by feeding every link kind, with each toggle,
  through the real router and `guestServes`.

- **A trailing `.mp4` on any post link serves the file, the way fxtwitter does.**
  `megapenispoopenfarten.sex/X/status/{id}.mp4` used to answer "Couldn't load this Twitter post",
  because the id swallowed the suffix. It is now the path spelling of the `d.` host and takes the same
  code path to the same bytes: every platform, share codes and short links included, no
  crawler/person split, a plain-text 404 when there is nothing to serve. It goes on the path, so a link
  whose id is in the query takes it before the `?` (`/watch.mp4?v=…`). Typed onto the query value, it is
  not read. The router reads it (`DIRECT_SUFFIX`), so the router stays host-blind, and `/_card` echoes
  the router's verdict so the converter previews a `.mp4` link as the file without a second copy of
  the rule.

- **A Reddit link post plays the video it links to.** A post that is just a YouTube video
  (r/theydidthemath/comments/1mizdfz, reported) drew a title and nothing else. The card now carries the
  linked post's own media: YouTube, Twitter, TikTok, Instagram, Threads, Bluesky, Facebook, Dailymotion,
  Streamable, Twitch clips, Imgur and Pinterest, a crosspost of such a link included. Reddit's title,
  author, subreddit and counts stay on the card. The media is addressed under the linked post's own key
  (`/_media/yt%3A{id}/0`), so the mux, its R2 object, the cookie pool and the YouTube promise run exactly
  as for a direct paste of the linked url, and the two share one muxed file. A YouTube video that cannot
  be promised on a first paste (over 240 s, or no duration verdict) shows its thumbnail, not YouTube's own
  player (owner's call). Only a fixed host table is followed (`src/linkref.ts`); Reddit, fediverse and
  mbedfx hosts never are, so a link post cannot name another Reddit post or an origin of its own. New
  counters `link_ok` / `link_fail` / `link_pending`.

- **Reddit picture, gallery, video and link posts carry their caption.** embed.reddit.com renders no
  body for those (0 of 72 sampled posts that have one), so a caption that explains the picture
  (r/DeadlockTheGame/comments/1x1xajw, reported) never reached the card. It is now read from Reddit's
  crawler page (current, cut at about 150 characters), completed from Reddit's own feed when that
  answers, and otherwise from the Arctic Shift archive, only when Reddit's cut text is a prefix of the
  archived one (owner's call, made knowing it is a third party with no terms). A subreddit's tagline,
  which Reddit shows in place of a missing body, is recognised and refused. All three sources were
  measured from a Cloudflare Worker on 2026-10-11. New counters `body_*`.

- **A Reddit `multi_media` post's inline pictures are its media**, rebuilt as clean `i.redd.it` urls the
  way gallery slides are.

- **A crosspost of a Reddit picture, gif, video or gallery carries the parent's media.** It was
  title-only: a crosspost's page has no media of its own and names no parent id, only the parent's url
  (28 of 28 live crossposts, residential, 2026-10-11). A picture or gif is that url, with nothing
  fetched. A video plays from its HLS master, as a video post does, under the poster the crosspost's
  crawler page names. That page is already read for the caption; Reddit's logo and generated share
  cards are refused, and with no poster the video stays out (1 of 10 sampled). A gallery's slides
  come from its parent's page, asked as `_` and then under the subreddit that page names, read
  beside the caption lookup. Crossposts of text posts are unchanged. A poster or parent read that
  did not answer (a timeout, a reset, a block page) leaves that render without the media, uncached
  and `pending` on the JSON surfaces, so the next render asks again; a read that answered "none"
  (Reddit's logo) is kept. Not measured from a Worker: the crawler page's og:image and the gallery
  parent's two fetches (both are requests the Worker already makes elsewhere).

- **A Reddit gif's size is read beside its caption, not before it**, so a cold gif post waits at most
  2 s after the embed page rather than 3 s.

- **A spoiler-tagged Reddit post keeps its spoiler.** Reddit draws a whole post tagged as a spoiler
  blurred under "This post may contain spoilers."; the card showed its picture, and with the caption
  sources above it would have shown its caption too. Its body is now `[spoiler]` whatever it says, its
  media stays, and the activity document marks the status `sensitive`, Mastodon's blur, which Discord is
  being tried on (owner's call: blur over hiding the picture). The Discord head names no picture or video
  of its own for such a post, the converter preview blurs it, and `/_api/v1` and `/_card` publish
  `spoiler: true`, separate from `sensitive`. The tag is read off the page: Reddit draws the same reveal
  button over NSFW posts, and the page's own `nsfw` flag tells the two apart (14 of 14 spoiler pages,
  3 of 3 NSFW pages, 0 of 13 others, residential, 2026-10-11). A spoiler-tagged post asks no caption
  source, which saves three requests. **Not measured: what Discord draws for a `sensitive` status.**

### Changed

- **A cold short YouTube video gets YouTube's own player again, not a promise a player can't keep.**
  Since 1.15.0 the card for a video under four minutes promised Discord our mp4 before it existed.
  Eight fresh videos were tested on 2026-11-24, fetched the way Discord fetches a card: one got its
  bytes inside Discord's ten seconds, and the other seven froze as dead players. The mux took 5 to
  21 s. The `YT_PROMISE` var in `wrangler.jsonc` now turns the promise off, so the first paste shows
  YouTube's embed player and later pastes play the cached mp4. Delete the var to turn it back on.
- **The first paste of a Bluesky or Reddit video starts its mux while the card renders.** Until now the
  mux only started when Discord asked for the file, 2-3 s later, and a cold Reddit mux takes 8-11 s while
  Discord stops waiting at about 10 s. Two Reddit links pasted on 2026-11-14 and -16 froze without a
  player this way. Reddit's remux also reuses connections now instead of opening a new one for every
  segment, and retries once the old way if that fails fast. A new `stage_times` row records where each
  attempt's time goes (see `docs/METRICS.md`).
- **A failed mux now says why, in the Worker's log.** YouTube muxes failed 232 times in a week against
  37 successes, and every failure read `mux failed` with nothing after it, because the container threw
  yt-dlp's and ffmpeg's error output away (it can contain signed URLs). The container now keeps the
  last error line, replaces every URL in it with `<url>`, cuts it to 160 characters and sends it as
  `detail`. The Worker strips URLs again and adds it to the `mux failed` line in `wrangler tail`. It
  never reaches a counter or a response.
- **yt-dlp moves from 2026.8.19 to 2026.11.23.** This one binary resolves video for Dailymotion,
  Streamable, Imgur, Facebook, TikTok and YouTube, and it had been three months behind upstream. Wrangler
  moves to 4.167.0 and `@cloudflare/workers-types` to 5.20261124.1. Supersedes PRs #114, #117, #118
  and #119.
- **A card shows up to 500 characters or 10 lines of a post's body, on every platform** (owner's
  numbers, replacing 253 characters). The line cap keeps the counts row inside Discord's ~20-line cut
  of an activity card. A cut never splits an emoji or a flag, and trailing blank lines are dropped
  rather than counted. The converter's preview cuts at the same place and leaves the same blank line
  after a title.

- **Reddit bodies read the way Reddit shows them.** Paragraphs, line breaks, numbered and bulleted
  lists and table rows keep their shape, Reddit's template indentation is gone, and a spoiler is
  `[spoiler]` wherever Reddit marks it, a spoiler across a line break included. Reddit's crawler
  description does not mark spoilers (measured), so a short caption read from it alone shows one as
  Reddit's own preview does. Markdown from the OAuth fallback and the archive is converted the same
  way. Both converters are linear and bounded, so a stranger's 40,000-character post costs
  milliseconds. The Reddit normalizer stores up to 4000 characters; the card's cut is the one above.

- **`/_api/v1` and `/_card` publish a GIF as `"image"`, not `"video"`.** An entry whose bytes are an
  animated `.gif` (Reddit GIF posts, Reddit `image` posts with a `.gif`, Misskey GIFs) was published as
  a posterless video, which no browser's `<video>` can play and the converter preview drew as nothing.
  The enum is unchanged; the meaning now matches the bytes and the card, which always sent a GIF as a
  Mastodon `image`. `docs/API.md` and `public/openapi.json` say so.

### Fixed

- **Instagram's shortcode lookup works again.** It rescued 43 to 70 Instagram cards a day until
  2026-11-19, then none, and some reels started showing as stills. `/_igprobe` showed why from
  production: Instagram answers this Worker's query with "Rate limit exceeded" every time. The
  lookup now falls back to the logged-out query yt-dlp 2026.11.23 uses, which answered from the
  same network with the post and its video once it sent the cookies Instagram's homepage sets.
  The homepage session is kept for ten minutes, and the old query is still asked first.
- **A video that can't be fetched now gets a final card instead of "still muxing" forever.** Found
  2026-11-24 on a YouTube ad, `zp8_bKhhnlw`: every container attempt failed for 25 minutes and the API
  kept answering `muxing: true`. The retry alarm did give up, but it forgot that it had, so the next
  paste started the whole thing again. Now it leaves a mark in R2. For six hours after that, the card
  shows the poster with "The video couldn't be loaded here. Open the original to watch it.", the API
  says `muxing: false`, and nothing sends the video back to the container. After six hours the next
  paste tries again, since the same container command downloaded that video fine from a home
  connection. This covers videos fetched from their page (YouTube, Facebook and the other yt-dlp
  sites); Bluesky and Reddit are unchanged. A new `card_gave_up` counter keeps these renders in the
  failure rate (see `docs/METRICS.md`).

- **A card's own lines no longer stop its caption being translated.** Found 2026-10-31 on production right
  after the Instagram age note shipped: /reel/DfCz_wfx2zp/ had rendered "🌐 Translated from Japanese", and
  with "🔞 Age-restricted on Instagram" in front of its caption it rendered no translation at all. The
  note's English letters took the caption's Japanese share from 0.29 to 0.10, under the 0.15 the detector
  needs, and the Latin-script check then read the note's own words as English. A review of the fix found
  the same in YouTube's and PeerTube's live-stream notes, in the "🔁 boosted by @…" line on Mastodon and
  Misskey boosts (a boosted "Bom dia amigos, tudo bem hoje" went untranslated), and in Imgur's trailing
  "+N more images on Imgur". These lines are now split off before the language is detected and before the
  text is sent to be translated (`CARD_NOTES` and `splitNotes`, in `src/translate.ts`), and a translated card
  keeps them out of what "🌐 Translated from" labels: the leading ones above the translation, Imgur's after
  the original. Mastodon-shaped YouTube cards had printed the age note under that marker as though the
  author wrote it; both documents now read note, English, marker, original. A test derives the fixed notes
  from the platform normalizers, so a new one cannot be left out silently.

- **An Instagram reel whose video could not be had now says so on its card.** Reported 2026-10-30 on
  /reel/DfCz_wfx2zp/: the card was the reel's cover alone, and that cover has Instagram's play button printed
  into the picture, so people pressed a play button that did nothing. Instagram gives no logged-out client that
  reel's video (its shortcode query answers `field_exception`, from Cloudflare and from a non-Cloudflare host
  alike, while a control reel answers with its video), so the card cannot have one. A reel left with only its
  cover now opens with "🎬 The video could not be loaded here, so this is only its cover. Open it on
  Instagram" (`withNoVideoNote`). That note names no cause, because the same card is reached when our own
  lookups fail. When Instagram itself names the cause, the card does: the owner opened the reel logged out and
  Instagram said "Age-restricted content", and Instagram's oEmbed endpoint answers that reel from a Worker with
  a gate (HTTP 400, `gating_type_thrift: 3`). Such a reel now opens with "🔞 Age-restricted on Instagram.
  Sign-in required to watch, so this is only its cover." and is marked sensitive, as YouTube's age note is
  (`instagramAudienceGate`, asked beside the feed so it adds no time; new counter `reel_age_gated`). Only gate
  3 and the 25+ account gate are read as age; a public reel's 403 "Private media" from the same endpoint is
  read as nothing. Measured the same day: the account-feed recovery now answers 404 from Cloudflare for
  every reel, and the embed page carries no post for any, so Instagram cards currently come from the
  shortcode query alone.

- **Reddit requests can leave from the owner's relay instead of Cloudflare.** Reddit refuses every
  request from Cloudflare, and the archive the cards fall back to rate-limits the one address every
  Cloudflare Worker shares, so where a request comes from decides whether a Reddit card works.
  `relay/` is a small, key-locked forwarder for Google Cloud Run's free tier (the owner's choice), with
  step-by-step Cloud Shell instructions in `relay/README.md`; it asks only Reddit's embed page, Reddit's
  crawler page and the archive, and `/selftest` shows what that address gets from each. Once the
  `REDDIT_RELAY_URL` and `REDDIT_RELAY_KEY` secrets are set, the embed page, the archive and the feed
  are asked through it; anything the relay cannot answer goes direct, as before, and is counted
  (`relay_fallback`, `docs/METRICS.md`). If Reddit serves the relay's address, full Reddit cards come back.

- **Reddit cards render again.** From about 13:00 UTC on 2026-10-22 embed.reddit.com answered
  Cloudflare's egress with a 403 block page for every post and every user-agent (measured from a Worker
  on 2026-10-25), and since every Reddit card was read from that page, every Reddit link drew "Couldn't
  load this Reddit post" for three days; the scheduled check had filed it as #108 (and, through the
  same post, #109 and #110 for the guest domains). When the embed page is refused, the card is now built
  from the Arctic Shift archive's record of the post (the date, title, subreddit and media, the v.redd.it
  video included) and rendered only when Reddit's live crawler page shows the same title, which is the
  rule that keeps a removed post from coming back. The counts and the author are the live page's, the
  body is chosen by the caption rule the embed path already used, and NSFW is either source's. Every
  post type renders the same media at the same index as its embed render did (eleven posts compared).
  The embed page is still asked first, so the full render returns by itself if Reddit lifts the block.
  New outcome `embed_refused` counts it (`docs/METRICS.md`). Arctic Shift was already a source for
  bodies Reddit cut; on this path every refused post's id is sent to it.

- **A Reddit post the archive answered once is not asked about again.** Within the hour, the archive
  path turned out to fail about half the time in production: Arctic Shift rate-limits per address,
  and every Cloudflare Worker reaches it from the same one, so in one minute on 2026-10-26 it answered
  429 to 15 of 15 asks. Its record of a post is now kept in R2 after the first good answer (the bucket's
  60-day lifecycle is its only expiry), so a post read once, by any render on any colo, never needs the
  archive again; Reddit's live page still vouches for it every time. A post nobody has rendered yet can
  still draw the failure card during a minute the archive is refusing Cloudflare.

- **An Instagram post the embed cannot serve is drawn from Instagram's per-post query before its full
  page.** Posts whose owner disabled embedding (and age-gated, private or deleted ones) fall back past
  the embed, and the fallback asked for the full `/p/{code}/` page first, which Instagram intermittently
  refuses to Cloudflare's egress (302, then 429, empty; always from Mumbai, by day from Osaka, in bursts
  from Atlanta). A refused page meant no card, so a live public post drew the failure card: real
  pastes failed 26% of the time in the week to 2026-10-13. The shortcode GraphQL query is now asked
  first, and its item carries the whole card (author, display name, avatar, caption, the real date,
  likes and comments, the video), about 22 KB against about 950 KB for the page
  (`instagramGraphQLCard`). An age-gated or missing post answers that query with no item, so the full
  page and its 🔞 and 🔒 cards run exactly as before. New counter `graphql_recovered`; the query's
  content check no longer accepts the error answer whose `path` names its root.

- **"All as stills" no longer breaks a TikTok `/t/` share link or a Bluesky profile link.** Ticked
  before pasting one, it appended `/p`, which the router reads on neither, so the converter handed out
  a `notfound` link on every domain. The box now leaves `/t/{code}` and `/profile/{handle}` alone, and
  on a guest domain "media only" leaves a profile link as the profile card too, as `d.` does.

- **The converter keeps the id of every link whose id sits in the query.** A Facebook watch link
  (`facebook.com/watch/?v=…`) came out a bare `/watch`, and `permalink.php?story_fbid=…&id=…`, or a
  `story.php` link with a `pfbid…` id or a named owner, came out a bare path too: the which-site
  chooser on every domain, and the other site's page on a guest domain. Pasting the converter's own
  `/photo/?fbid=…` or `/embed?clip=…` link back in lost its id the same way. All now carry the id, and
  only the id, so tracking parameters still drop.

- **Pasting a `d.` link back into the converter re-points it.** `d.mbedfx.app/…` was read as an
  unknown site and turned into a `notfound` link. It is now recognised as an mbedfx link, and the
  "media only" box decides whether the result keeps the file spelling.

- **"Share link resolved to the real post" no longer appears over an ordinary link.** After the page
  had checked any post link, clicking another domain button put that line over it, although nothing
  had been resolved. It now appears only when the worker hands back a different link.

- **A forced site reading respects media only.** Picking a site from the chooser wrote the link
  without `d.`, which only appeared once `/_prep` answered, under a "Share link resolved" note about a
  link nothing had resolved. It is shown right the first time now, with no such note.

- **Every Pinterest pin answered "Couldn't load".** Pinterest's pin endpoint now refuses any request
  that carries no user-agent (HTTP 403, "Looks like you don't have permission to access this page"),
  and a Worker's fetch sends none unless told to. It used to accept one, and the fetcher was written
  against that. `/_smoke`'s pn row drew a failure card and `/_api/v1` answered `fetch_fail` on 5 of 5
  pins. The fetcher now sends the same desktop Chrome user-agent the Reddit and Twitch fetchers send.
  Measured from a dev sandbox, not a Worker: no user-agent and an empty one both get the 403, and
  every non-empty one tried gets the pin. Whether that is enough from Cloudflare's egress is not yet
  measured; the pn row will say after deploy. Pinterest's image and video hosts still serve with no
  user-agent, so media was never the problem.

- **A video that downloaded short was stored, and served broken to every later view. That shape is
  now refused.** Measured 2026-10-05 from a dev sandbox (not a Worker): production's
  `/_media/yt%3AtxqiwrbYGrs/0` answers 200 with 59,576 bytes, an mp4 whose last box is an mdat header
  declaring 4,398,607 bytes with none of them present. It is YouTube's own file written verbatim, a
  single-format download (which format is inferred, not logged). yt-dlp had exited 0 and the container
  refused only an empty or oversized file, so the Worker stored it under a key with no generation, and
  nothing ever replaced it. ffprobe calls that file healthy, since its moov is intact. The container
  now walks the file's top-level boxes and answers 502 `incomplete result` when one runs past the end
  or is smaller than its header, bytes trail the last one, there is no moov, or no mdat carries data.
  Nothing is stored, the card falls back to its still as for any failed mux, and the Worker counts it
  as the new `mux_incomplete` (until now these were counted `mux_ok`). Fragmented mp4, size-0, 64-bit
  and `uuid` boxes pass. WebM, FLV and MPEG-TS, which a single-format download can write under the
  `.mp4` name, are passed through as before, because whether Discord plays one is not measured. Why
  yt-dlp exited 0 on a short download was not determined, and neither was whether this video comes
  back short every time. `RESOLVER_GENERATION` is bumped so no pooled instance keeps storing files of
  that shape, and `/_clients` reports `muxCheck: "boxes"`.

  **What it does not catch.** The walk sees a file cut off inside a box, which is what a verbatim
  download that stops early leaves. A short input that ffmpeg rewrites (the `134+140` merge YouTube
  tries first, a `{video}` tracks mux, the HLS fixup) comes out as whole boxes, and ffmpeg exits 0.
  Measured in the same sandbox with ffmpeg 6.1.1 (production runs a 7.1.x, not tried), using the
  flags the mux uses: an input of the production shape became a 262-byte file with an empty mdat,
  which the "an mdat carries data" rule refuses, and an input cut halfway became a whole 9.87s file of
  a 20s video, which passes. A fragmented file that ends on a whole fragment passes too, and so would
  one with a fragment skipped (yt-dlp skips an unavailable fragment by default). Whether any of these
  happens in production was not measured; comparing the output's duration with the declared one would
  cover them, and is a separate change.

  **The object already stored is not fixed by this.** The owner has to delete
  `mux/yt:txqiwrbYGrs/0` from the `mbedfx-media` bucket (`wrangler r2 object delete
  "mbedfx-media/mux/yt:txqiwrbYGrs/0" --remote`, or the dashboard), and the next view re-muxes it.
  Left alone, it is served until the bucket's `expire-60d` lifecycle rule removes it, 60 days after it
  was written. That rule is recorded in `wrangler.jsonc` as re-added on 2026-07-30; it lives on the
  bucket, so this repo cannot show it is still there, and when the object was written is not known.
  Other short files stored before this change, on any platform, are not known and not found by it.

- **Every Threads post had fallen back to one picture.** Threads renamed the server-rendered block the
  normaliser reads (now `BarcelonaPostPageTargetQueryRelayPreloader_`), so every post took the OG
  fallback, whose single image is Threads' own rendered share card. Reported as a carousel showing one
  unscrollable image; it also cost every video its player and every card its counts, avatar and real
  timestamp. The exact name is matched, never a wildcard, because the same page carries sibling blocks
  holding other people's posts. `/_smoke` stayed green through it, so the `th` row now demands a player.

- **Reddit GIF posts rendered as text only, and then played without looping.** Reddit labels them
  `type: "gif"`, which no branch knew. From 2026-10-04 they played Reddit's own mp4 rendition, which
  Discord draws as a video with a play button and no loop. They now go out as the original `.gif`, an
  image attachment, which Discord is expected to loop; that is unmeasured until the owner pastes one.
  FxEmbed also sends Twitter's GIFs as an animated image, never `gifv`, but as a `.webp` transcode for
  Discord by default, so it is precedent for an animated image attachment rather than for a `.gif` one.
  The size comes from the file's own header, one ten-byte ranged read when the post is fetched. If that
  read fails the gif goes out at `0x0`, which may leave Discord drawing no picture (measured on a
  YouTube poster in July; Reddit's 0x0 stills are recorded as rendering, and the conflict is unsettled),
  and that card is cached like any other for up to 15 minutes. The trade-off is file size, and the owner
  chose the loop for Reddit only: 556 KB against 25 KB for the mp4 on the reported post, but across 36
  GIF posts the originals ran 0.4 to 99.1 MB (median 11.9 MB, 19 of them over 10 MB), against 0.025 to
  4.1 MB for the five renditions checked. Whether Discord draws the largest is not measured. All of it
  was measured from a dev sandbox, not a Worker. Twitter GIFs are unchanged: still a video. Every render
  of a post (the full one, a bare `/comments/` link's placeholder render, the OAuth fallback) emits the
  same entry, because they share one cache key. The `.mp4` url a day of cards promised as video now
  answers 503 rather than redirecting to the picture. The card's attachment url ends in `.gif`, a url
  no card ever handed Discord as a video, and a colo still holding the old mp4 Post answers 503 on it
  too rather than redirecting an image to video bytes.

- **A media url's extension is now a promise, on any platform.** A `/_media/` url ending in a video
  extension (`.mp4`, the spelling only `og:video` mints) whose entry is not a video answers 503
  `no-store` instead of a 302 to image bytes, the defect that made Discord cache "this video is an
  image" for good in July. The mirror holds too: a url ending in an image extension (`.gif`, which
  only a GIF's attachment mints) whose entry is a video answers 503 instead of a 302 to mp4 bytes,
  which is the July defect where Discord abandoned the whole rich card. Reddit GIFs made both
  reachable; the first was already reachable on a deploy without the container, where a remuxed video
  degrades to its poster at the same index.

- **Reddit videos with audio uploaded between about May 2024 and November 2025 would not play.**
  Their `/_media/` answered 503 (8 of 8 asked as Discordbot) because the container's ffmpeg, a 7.1
  release no older than 7.1.1, refused Reddit's audio from that period: MPEG-TS stored in files named
  `.aac`, which FFmpeg's hls extension check has rejected since 7.1.1. It looked like Reddit had
  changed how old videos are served. It had not: the post's age decides
  which packaging Reddit used at upload, and only that one generation fails. The container now opens
  Reddit's HLS, and nothing else, with the check off, and only on an ffmpeg that has the option. The
  Raygun post muxes to 3.28 MB of h264 + aac locally under 7.1.5 (dev sandbox, not Cloudflare).
  `RESOLVER_GENERATION` is bumped so pooled instances pick up the new image, and `/_clients` now
  reports `ffmpeg` and `hlsExtensionPicky` so an operator can tell which image the probed slot runs.

- **A masked link followed by punctuation, `[text](url).`, broke any link ending at the post id.**
  Discord's own bug (discord-api-docs#6279) makes Discordbot fetch `url).`, and the `)` became part of
  the id. The router now drops a trailing `)` and what follows it from the path, only when what remains
  names a post. An id carried in the query (`photo/?fbid=`) is not covered. The owner's example in the
  report had a separate cause: it was written `https//`, with no colon,
  which Discord does not treat as a link at all.

- **An unresolved share code or short link on the `d.` host answered HTML**, contradicting the
  documented plain-text 404. It answers the 404 now, on `d.` and `.mp4` alike.

- **A spoilered gallery suffix lost its mode.** `…/{id}/p||` rendered the default, because the bars
  were stripped only after the `/v` `/p` lookup.

- **The README banner's mark was 72px left of centre**, and had been since the first commit. The
  tile is 112 wide on a 1280 canvas, so it belongs at `translate(584 …)` with its centre on 640 (the
  axis all three text lines already use). It sat at 512, centre 568. Measured from a render: 567.5
  before, 639.5 after.

  It was reported three times and "fixed" twice without the tile ever being touched. Both attempts
  measured the glyph inside the tile (0.75px in `a52dc2b`, an alpha-weighted centroid in `e87b41b`)
  instead of the tile itself. Each found real sub-pixel errors there, corrected them, and shipped.

- **The mark is live text again; the embedded PNG is gone.** It was 3,069 bytes of base64, 51% of
  the file, to draw two letters, and it made the card less consistent, since the wordmark below it
  is live `system-ui` text and so is the site's own badge. The one font-dependent part was a
  hardcoded `y="74"` baseline. `dominant-baseline="central"` replaces it by having the renderer
  centre on whatever font it has. `xmlns:xlink` went with the `<image>`. Both cards went from 6,027
  to 3,968 bytes.

  `test/social-preview.test.mjs` pins the invariant that was broken: everything centred shares one
  axis, derived from the canvas width in the file rather than from a number typed into a test. It
  also requires that no SVG holds a raster or a hardcoded font metric, and that the two variants are
  geometrically identical.

- **A Reddit text post that Reddit calls `multi_media` shows its body.** The body was kept for type
  `text` alone, and Reddit gives that type to many text posts, including ones with no picture at all
  (r/YouShouldKnow/comments/8xq8ac, reported).

- **A bare `reddit.com/comments/{id}` link no longer degrades the ordinary link's card.** It got
  Reddit's stripped render (no author, counts or body) and cached it under the post's own key, so the
  normal link served that card for up to 15 minutes in the same data center (measured in production).
  It is now re-asked under the post's real subreddit. When that second ask fails, the stripped card
  is served uncached and asks no caption source: it carries no spoiler overlay, so a body read for it
  could have been a spoiler-tagged post's text in the clear (found in review).

- **A post on a Reddit user's profile is a card, not "couldn't load".** The router accepted
  `/user/{name}/comments/{id}` and `/r/u_{name}/comments/{id}`, and Reddit renders them in full, but the
  page's own address is the `/user/` form and the normalizer read only `/r/`, so every profile post was
  the failure card (6 of 30 crossposts in an unbiased sample were posted to a profile, 2026-10-11). The
  post's subreddit is now `u_{name}`, a username's `-` is allowed in it, and its caption is asked at
  `/user/{name}/`, where Reddit answers with the description (`/r/u_{name}/` answers with none).
  Measured residential only.

---

## [1.16.0] - 2026-09-11

**Upgrading:** nothing to do.

A gallery plays one of its videos again, the choice is in the url, and the converter stops handing
out dead links for one of our own domains.

### The gallery default flipped

A multi-item gallery holding a video used to render every video as its poster still, so nothing
played. It now promotes the first video of the post's own media to the front of `media_attachments`
as a real `type:"video"`, flattens the rest, and adds a fixed-prose note to the body saying the post
holds more.

This reverses the owner's 2026-07-20 decision, on the owner's call. The reversal is bounded by the
two measurements that produced it, and both still stand:

- *"a 10-video post drew a single player"*: there is no way to get N players, so "one or more
  videos" can only ever be delivered as one.
- *"DISCORD KEEPS THE TYPE OF THE FIRST ATTACHMENT"*: the promoted entry has to lead the array.
  Left at its source position in an image-led carousel, it would be discarded exactly as it is
  today, and the mode would have no visible effect.

One video now plays where none did, but the other items may not be drawn at all beside a video-led
array. The note covers that case. Whether they survive is a live-gate item that only a real client
can answer.

A single video is untouched under both modes; that is the line the 2026-07-20 widening was told not
to move. So is a gallery with no video in it. A quoted post's video is never promoted, because a
quote is context for the post, and promoting its video would be the 2026-08-01 map-image report
coming back by another route.

### `/v` and `/p`

```
mbedfx.app/{post}      the default, which is /v
mbedfx.app/{post}/v    one video plays, the rest are stills, the body says there is more
mbedfx.app/{post}/p    every item is a still, marked "Contains video" — the old default
```

The suffix alone would have done nothing. A gallery card is drawn from the activity document, and
Discord does not fetch the href the head advertises (measured 2026-09-02: *"/api/v1/statuses/
{id} 5 times out of 5 and the advertised /users/ href never"*). It rebuilds that url from the `{id}`,
so the head mints the mode into the status id's leading digit and the callback reads it back. `1`
still means "no mode named" and still decodes byte-identically, so every id already frozen in
Discord's embed cache keeps working and renders at whatever the current default is.

The strip runs ahead of every route matcher. Running route() over the real tree showed that the
most-pasted platforms already absorb a trailing segment (`/alice/status/123/v` is x post 123 today,
and so are the Reddit title-slug position, PieFed and `/watch?v={id}/v`), so a strip below them would
have silently done nothing on exactly the links people paste. It falls back to the unstripped path
when the stripped one names no post, which is what keeps `/p/v` (an Instagram shortcode),
`/{host}/@user/v` and the bare `/v` chooser resolving exactly as before.

The response cache key gains the mode, and the post cache deliberately does not. Two spellings of
one post are meant to render differently, and a shared entry would let whichever was pasted first
decide what the other shows. That would be permanent, since Discord caches an embed from its first
crawl.

The converter page gets an "all as stills" checkbox beside "media only". Unticked, it emits no
suffix at all instead of `/v`, because spelling out the default would freeze today's default into
every link ever shared.

### forsen.sex was handing out dead links

`public/index.html` read one array to answer two different questions: which domains to name, and
which hosts to recognise as ours. Making the first a subset on 2026-08-03 silently made the second
one a subset too, and forsen.sex shipped that same day. Measured against production 2026-09-11:

```
convert('https://forsen.sex/jack/status/20') -> mbedfx.app/forsen.sex/jack/status/20
    "Unrecognised host, treated as a fediverse instance."
that url, Discordbot UA          -> HTTP 200, og:title "Not found"
https://forsen.sex/jack/status/20 -> HTTP 200, og:title "jack (@jack)"
```

The fediverse-shaped form is worse: `/forsen.sex/@bob/{id}` mints the canonical
`https://forsen.sex/statuses/{id}`, which is our own domain answering notfound. A person is
redirected there, and `og:url` advertises it.

The array is now split into `OUR_HOSTS` (recognise, three) and `PUBLIC_HOSTS` (advertise, two;
forsen.sex stays unadvertised, owner's call), with the subset relation asserted inside the page and
again from outside it. The 1.7.0 entry claimed this was already pinned by tests and named a symbol
that does not exist in the page. That claim is corrected in place, and it is now true.

### An age-gated video no longer offers a play button that plays nothing

Reported by the owner: *"age-gated ones show a play button that confuses people and then the gallery
has nothing."* Measured against production the same day on `yt:G0sORVBL4kM`:

```
activity doc   type:"video"   url .../_media/yt%3AG0sORVBL4kM/0   meta:null
GET that url   -> HTTP 503, 0 bytes, and always will
GET poster0    -> 302 to i.ytimg.com/vi/G0sORVBL4kM/hqdefault.jpg, fine
GET /_api/v1   -> kind:"image", still:true, 480x360      <- already correct on that seam
```

Both halves of the report have one cause. The play button is `type:"video"`, and "the gallery has
nothing" is `meta:null`: Discord will not lay out an attachment it has no size for, so it drew
nothing at all (measured 2026-07-31, recorded in `types.ts`).

The deadline degrade always handled the age gate correctly, which is why `/_api/v1` and the head
were right and only the activity document was wrong. Under 1.15.0 that seam does not wait. It
promises, and a promise keeps the video attachment by design. The gate slipped through
`promisable()` because it is not `live` and its duration (177s, straight off yt-dlp) sits well
inside the 240s promise window. `promisable()`'s own docstring already stated the rule it was
missing: *"A promise that cannot be
kept is frozen in Discord's message forever (it re-crawls successful cards, never failed ones)."*

`Media.gated` is now the sibling of `Media.live`. The normalizer stamps it at build time from the
`ytAgeRestricted` read that already sets `sensitive`, so it rides the post cache and the very first
render refuses. `settleMux` gains a `gated` arm beside the `live` one (degrade to the poster still,
no container call), and `promisable()` refuses it. The card becomes the thumbnail at its own poster
slot, with the poster's real dimensions, keeping the title, author, date and the existing
`🔞 Age-restricted on YouTube` note.

Refusing an age-gated entry inside `playableVideo()` was tried and reverted: it correctly drops
`og:video`, but the image selector beside it matches only `kind:'image'`, so a raw gated entry fell
past the picture too, and one half of the report turned into the other. Making that fallback right
meant spelling `stillOf` a second time in a renderer. `settleMux` owns the degrade shape, and the
reverted attempt is recorded in `embed.ts` so nobody tries it again.

### Also

- `docs/API.md` documents the suffix, and corrects "either official host" to all three for `d.`
  (verified live: `d.forsen.sex` serves).
- The landing page's own limits card said "Carousels with video flatten to the cover", which this
  release makes false. That sentence is rewritten. The other three in the card were left alone
  because they are still true and have unrelated causes.

### Not settled here

Four questions need a human in front of a real Discord client, and none can be answered from the
code: whether a video-led array draws its trailing stills at all; whether a video attachment with
no `meta.original` lays out (remux and YouTube entries carry `w:0,h:0` by design, and the measured
failure for an image with no size was that Discord "drew nothing at all"); whether Discord truncates
the activity `content`, which would eat the trailing note first; and whether oEmbed `author_name`
draws beside the activity card, which is wire-spec correction C4, open since 2026-07-18.

---

## [1.15.2] - 2026-09-04

**Upgrading:** nothing to do.

This release fixes two defects from the owner's screenshot and closes the koutube question.

### Measured (the owner's two pastes, 2026-09-04 ~01:51 local)

- First paste (fresh video, straight into Discord): Innertube refused that render, so there was no
  duration and no promise, and the card went out as the stock iframe. Its title slot showed the
  channel, and its author slot said "Embed". On the stock branch the activity link is omitted, so
  the OpenGraph tags and the oEmbed are the whole card, and `og:title` was the byline everywhere
  while the oEmbed author line is a counts slot whose floor is the literal `Embed`.
- Second paste fifteen seconds later (a fresh url): the mux from the first paste's T0 was warm and
  the native player drew, but the date read 1969. The document's date arm ran Innertube's ~1.7 to
  2.5 s refusal serially, ahead of the container's 3.1 to 4.7 s `-J`, under a 4000 ms deadline.
- koutube (iGerman00/koutube, current source, and its live deployment): the Worker contains no
  YouTube egress at all. Every field and byte comes from one private Invidious + companion box on a
  hand-rotated DataPacket datacenter IP: auth-walled, 360p only, no duration, no absolute date,
  GPL-3, with an iframe fallback. Its shipped public instances are dead. There is nothing to lift
  from it. The roadmap and CLAUDE.md now carry the measurement.

### Fixed

- **The stock card names the video and the channel.** `stockState()` is one predicate for the gate,
  `og:title` and the oEmbed author line. On that branch `og:title` is the video's title and the
  oEmbed `author_name` is the byline, linking the channel. Every other head keeps the byline in
  `og:title`, since on those the activity card carries the title.
- **The document route asks the container beside Innertube, not after it**
  (`resolveYouTubeMeta` races the two rungs, and the first usable record wins). The test that
  guarded this arm answered the `-J` in 0 ms and could not see the defect. It now answers in 3100 ms,
  and it was red on the serial code.

---

## [1.15.1] - 2026-09-03

**Upgrading:** nothing to do.

The owner's first real paste on 1.15.0 drew the stock iframe, and the counters showed two causes.

### Measured (2026-09-03 13:47 UTC, the owner's paste, read off the counters)

- The converter page fetched the video at :23 and Innertube answered with the duration. Discord's
  crawler fetched the head at :26 from another colo, where its own Innertube call was refused
  (`yt_innertube_fail`). No duration reached that render, the vouch said no, and the stock iframe
  went out. The successful answer three seconds earlier had been thrown away: it was persisted only
  when it came from the document route's retry, never from a render.
- **Two muxes ran for one video** (`mux_ok` 13.6 s and 14.1 s, both started at :23 by two renders in
  two isolates) on one one-vCPU container slot, finishing at :37. A single mux would have landed
  near :32, inside the window the crawler's head at :26 would have given it.

### Changed

- **Innertube's answer is persisted on every successful render**, any client, any colo
  (`innertubeRecord`, one builder shared with the document route's rung). A record that already
  exists is never overwritten, because it may be the container's, written with a jar spent on it.
  One success anywhere now fixes that video for everyone, which was always the record's purpose.
- **One mux per video worldwide.** The MuxRunner Durable Object (already one object per video) gains
  `claim()`/`release()`. The first dispatcher runs the mux, and every other isolate polls the bucket
  for its bytes and counts `mux_joined` (double2 = the wait). A claim outlives a cancelled isolate by
  `MUX_CLAIM_TTL_MS` (40 s, the inline attempt's ceiling plus slack). The alarm never claims: it runs
  inside the object. A runner without `claim()` dispatches as before.
- `docs/METRICS.md` adds `mux_joined` to the mux vocabulary and describes the sampling trap that ate
  1.15.0's first proof rows: never fire `/_smoke` in the same minute as a single-row measurement.

### Tests

- `test/persist-and-claim.test.mjs`: the record is written on a successful render and read back by
  the refused render in the other colo (whose head then promises); nothing is written on a refusal;
  a container record is never overwritten; `claimIsLive` bounds; a lost claim joins and counts, a
  won claim dispatches and releases, the alarm never claims, an old-shaped runner still dispatches.

---

## [1.15.0] - 2026-09-03

**Upgrading:** nothing to do.

A cold YouTube paste converted to the native player zero percent of the time. The cause was
structural, and no budget ever tuned could have changed it. This release lets Discord read the
activity document again, promises the video on it, and counts what happens.

### The finding that reorders everything

On a cold paste the head's `settleMux` had at most 1500 ms, and the fastest YouTube mux ever
recorded is 4200 ms. So the entry always degraded to a still, the stock gate in `src/render/discord.ts`
always fired, and the activity+json link was always omitted (v3 measured that its presence
suppresses the iframe). Discord never fetched the activity document on the paste that mattered.
`YT_MUX_BOT_MS`, the number this workstream has been sizing since 2026-08-29, was spent on a
document nobody read.

### Measured on 2026-09-02 (owner's real client, invocation analytics beside it; 1.14.7's `/_wait`)

- One ~10 s budget per card, counted from the head fetch: head, document, poster and video must all
  complete inside it. p/4/6 (4.1 s of document, then a video that stalls 6 s) was cut 5.65 s into
  the video, while p/4/3 and m/8 played. Holding the document buys nothing.
- The validator downloads the whole video inside that budget. b/12 and c/12 (headers, or the moov,
  at once; bytes at 12 s) lost, and b/5 and c/5 played. Streaming past the deadline is ruled out.
- A length-less, range-less chunked `200` video is accepted (b/0 played).
- `mux_empty` (261 rows since standard-2) sits in a 3.0 to 9.3 s band, p50 4.0 s: one extraction and
  no download. These are live and over-ceiling videos that reach the container blind and get retried
  by the alarm. They were never muxable, and they are not 261 videos.
- `mux_ok` on standard-2 (n=296): p10 5.9 s, p25 6.8 s, p50 9.9 s; 41% inside 8 s.

### Changed

- **The stock player stands down while a promisable mux is in flight** (`Media.pendingMux`,
  `pendingMuxIndex`). The head then carries the activity link, an `og:image` on the poster slot,
  and neither `twitter:card` nor `rel=canonical`. Every playing paste carried exactly that head on
  2026-09-02. It is a measured exception to C1's zero-og:image rule, scoped to this one state.
- **The yt activity document promises the video** (`settleMux` mode `'promise'`): the entry keeps
  `type:'video'` at `/_media/{key}/0`, counted as `card_promised` (double2 = duration in seconds).
  All three arms of that document drop to the floor on the promising path, because the response
  ends at the slowest arm and every second spent here is one Discord cannot spend on the video.
- **The vouch** (`promisable()` in `src/muxpolicy.ts`): a promise is made only with a known
  duration under `YT_PROMISE_MAX_SECONDS` (240 s to start). With no verdict (Innertube refused,
  which happens on about half of cold pastes) the stock player stays. A live stream reports
  `lengthSeconds: '0'` and looks identical from here, and a promise Discord abandons is frozen in
  the message forever.
- **The mux is dispatched at T0**: yt skips the post-cache gate on the prewarm, and the head takes
  the floor instead of a 1500 ms wait that could only degrade. That gate granted yt no
  reachability: `normalizeYouTube` never fails, and `settleMux` dispatched regardless. The change is
  worth about 1.7 s of mux clock at the production median, on every cold paste.
- **`/_media` joins before it dispatches**: on a cold yt `{page}` video whose mux this isolate does
  not hold, it polls the bucket for up to 9 s for the bytes the head render's isolate is producing
  (`MEDIA_JOIN_MS`), instead of starting a second yt-dlp on the same one-vCPU slot.
- **The funnel**: `video_wait` (written before the wait, double2 = join code), `video_dispatch`,
  `video_ok` and `video_fail` (double2 = the wall clock the client waited). `video_ok /
  card_promised` on `yt` is the cold-paste conversion rate, readable within an hour of the deploy
  with no paste. `card_degraded / ok` on `yt` no longer reads as the first-paste failure rate
  (`docs/METRICS.md`). `count()` takes an optional `double2`.
- `YT_PROMISE = false` in `src/muxpolicy.ts` is the rollback: one line in one merge, and the
  counters and the T0 dispatch survive it.

### What to expect

Today a cold yt paste draws YouTube's own iframe and plays. After this release a promisable video
(known duration ≤ 240 s) draws one of two cards. If the muxed file is fully served about 9 s after
the head fetch, which with the T0 dispatch is roughly 40% of successful muxes on the standard-2
table, it draws the native player. If Discord abandons the video, it draws whatever Discord draws
for a document whose video never arrived, with the poster as `og:image` to fall back to. The
promise accepts that card on the misses, and the gate constants are where it is widened or
withdrawn.

### Tests

- `test/card-promise.test.mjs`: the vouch, the promised document at the floor, the counters, the
  warm-not-a-promise case, seam scoping, the head's stock gate standing down (and standing for the
  three residual states), the T0 dispatch, the funnel's entry row before the wait, the cross-isolate
  join, and the warm/refusal rows. Eight mutations each fail at least one test: the stock gate kept
  firing, a blind promise, a document that never promises, the entry row written after the wait, no
  join, the T0 dispatch dropped, no og:image, and the head keeping its wait.

---

## [1.14.7] - 2026-09-02

**Upgrading:** nothing to do.

Discord's deadline is ten seconds, measured to the tenth. Nobody knows yet whether that is ten
seconds per fetch or ten per card, and the `/_wait/p` surface this release adds is built to
answer that.

### Measured (owner's real-client pastes, 2026-09-02 18:18 UTC, against 1.14.6)

- **a/10, a/20, m/10, m/20: no player on any.** With a/5 and m/0 playing an hour earlier, the
  crawler's patience for a held document and for a stalled video both end between 5 and 10 s.
- **The exact number, from Cloudflare's invocation analytics** (`workersInvocationsAdaptive`,
  status `clientDisconnected`, wall time; no code, no url, no paste): the two document holds were
  cut at 9.67 s and 9.66 s, the two stalled video fetches at 9.15 s and 9.41 s. Discord hangs up at
  ten seconds. The video fetches were cut earlier by about the time the head, document and poster
  had already taken. One deadline per unfurl would produce that gap, and one deadline per fetch
  would not. This is suggestive, not settled.
- **The counters' absence rows were real.** A `curl --max-time 3` against a held document left the
  `wait_api` row and no inner render row. A patient curl on the same surface got the document and
  the inner rows after the hold. The runtime cancels the invocation, and the un-`waitUntil`'d
  timer with it, the moment the client leaves (`workerd` `drain()`; Cloudflare limits page).
- **The b surface had never measured what it claims.** A ranged GET on `/_wait/mediah/` came back
  `206` with `content-range` and `accept-ranges` (production, 2026-09-02 18:47 UTC): the
  route deleted only `content-length`. A mux in progress can send none of those three headers.
  This is fixed below. Every earlier b reading was void twice over.

### Added

- **`/_wait/p/{ndoc}/{nmedia}/{videoId}[/{tag}]`**, the production shape. The document is held
  `ndoc` seconds (4 is what `YT_MUX_BOT_MS` gives Discord today) and then names a video on
  `/_wait/mediap/{nmedia}/…`, which stalls `nmedia` seconds before re-entering `/_media/`. A
  promise-and-stall integration would do the same on a cold paste: keep the video attachment at
  the deadline instead of degrading it to a still, and let `/_media` (which already waits for the
  mux) answer when the bytes land. The wait id is `9` `5` `nn` `mm` + the real id, and the wait
  code is `5nnmm` (50406 = p/4/6). `mediap` is a separate slot so its urls never collide with m's:
  Discord caches a failed fetch per url for a while.
- **An entry row on every stall route** (`wait_media`, slot digit × 100 + n: 206 = media/6, 300 =
  mediah/0, 506 = mediap/6), written before any sleep. Until now an abandoned video fetch and one
  Discord never issued left identical rows, and every reading of the m surface had to assume the
  difference away. `docs/METRICS.md` carries the row and the invocation-analytics method.

### Fixed

- `/_wait/mediah/` strips the inbound `Range`, splits only a `200`, and drops `content-length`,
  `content-range` and `accept-ranges`. What remains is the length-less, range-less, chunked `200`,
  which is the only honest shape of a stream that is still being produced.

### Tests

- `WAIT p/{ndoc}/{nmedia}` pins the two-hold id, the `mediap` slot, both counter codes and the
  playerless head. The entry-row test proves the `wait_media` row lands before the stall, not
  after it. The b test now sends a `Range` and asserts the `200` shape. The guard that pinned
  surface digit 5 as a bad id is rewritten for digit 6, because 5 is a surface now. Each of these
  mutations fails a test: the entry row written after the sleep, mediap on the media slot, the p
  hold dropped, the Range passed through, and the wait code without its document digits.

---

## [1.14.6] - 2026-09-02

**Upgrading:** nothing to do.

This was the first round that measured anything, and it showed which instrument was missing: the
wait code under Changed.

### Measured (owner's real-client pastes, 2026-09-02, against 1.14.5)

- **`a/0`, `m/0` and `a/5` each drew the full native card with a playing video.** The rebuilt
  document is consumed. A 5-second hold on the activity document is inside the crawler's patience
  (the 4.1s reading of 2026-08-30 was not the edge). A video url rewritten onto `/_wait/media/0/`
  is accepted by whatever validates it.
- **Discord fetches `/api/v1/statuses/{id}`, not the href.** The `wait_api` / `wait_users` counters
  shipped in 1.14.5 read 5 of 5 real crawls on `/api/v1/` and none on the advertised `/users/`
  path. The claim `src/render/mastodon.ts` has carried since Phase 1 is now a measurement, and it
  explains 1.14.1-1.14.4 exactly: an `/_wait/act/…` href has no status id to parse, so nothing was
  fetched.
- The ceiling above 5s is still unmeasured, and the next round goes after it.

### Changed

- The wait fetch row now carries a wait code in `double2`: surface digit × 100 + n (`105` =
  a/5, `200` = m/0). Without it, the first round's five `wait_api` rows for three pastes could not
  be told apart, and a long hold cannot show whether the crawler re-fetches, at what spacing, or
  gives up. The timestamps now answer that whatever the card did. The code lives in `countWait` in
  `src/analytics.ts`, and `docs/METRICS.md` documents the second meaning of `double2`. The row has
  no url, no post id and no user agent: it holds a code, not an identifier.
- The `/_wait` block comment and the Mastodon `id` comment state the measurement instead of the
  three candidate checks.

### Tests

- The a/{n} document test asserts the wait code on both status paths, and the m/{n} test asserts
  its own code (205), so a row from one surface cannot pass as another's. Writing the code without
  the surface digit, swapping the surface digits, or dropping the code from the row each fails a
  test.

---

## [1.14.5] - 2026-09-01

**Upgrading:** nothing to do.

### Four releases of the patience experiment measured nothing. This one can.

**The finding.** A control ladder pasted on 2026-09-01 settled it. `h/0`, whose activity link is
the real `/users/youtube/statuses/{id}`, drew the full native card with a playing video. `a/0` and
`m/0` serve the same playerless head and the same document bytes, fetched from `/_wait/act/0/{id}`
and `/_wait/mact/0/{id}`, and they drew the playerless head fallback. The only difference between
them was the url the status was served from. Discord does not consume an activity document from an
experiment path, so **no a, m, b or c paste from 1.14.1 through 1.14.4 was ever read.**

That voids the verdicts those releases recorded. They are withdrawn here rather than edited
away:

- 1.14.2's "crawler cliff just under 5s" (a/5, a/7 lost the player): unmeasured.
- 1.14.3's "Discord validates the video url inside the crawl window" (m/12, m/20, m/35):
  unmeasured.
- 1.14.4's "the validator needs bytes, not headers" (b/8, b/20, b/35): unmeasured.

Three results still stand. A ~4.1s production document drew a player (2026-08-30). The h/20 paste
did not, so the head fetch's patience is under 20s. And h/0 proves the playerless experiment head
is sound.

**The rebuild.** Which check Discord applies is still unknown. It could be the path shape, the
document's `id` against the url's id segment, or a rewrite of the advertised href onto
`/api/v1/statuses/{id}` (asserted in this codebase since Phase 1 and never measured). The
experiment now satisfies all three at once by riding inside the status id: `9` + a surface
digit (a=1, m=2, b=3, c=4) + two digits of `{n}` + the real id. The id stays all-digit, cannot
collide with a real one (those start with the sentinel `1`), and survives whichever path Discord
fetches it from. Both `/users/{handle}/statuses/{waitId}` and `/api/v1/statuses/{waitId}` serve
it, and the document's own `id` is rewritten to match. Each fetch counts the path it arrived on
(`wait_users` / `wait_api`, platform `none`). Workers Logs is off here on purpose, so a counter is
the only instrument that can say which url Discord uses.

The `/_wait/act`, `mact`, `bact` and `cact` routes are gone. The media routes (`/_wait/media`,
`mediah`, `mediac`) are unchanged, and the m, b and c documents still land their video urls there.

**Recorded so it is not paid for twice.** An experiment that can only produce the null result
measures nothing. The n=0 positive control now ships with an experiment's first sweep, not its fifth.

At least one WAIT test fails under each of these mutations: dropping the id rewrite, pointing the
href back at `/_wait/act`, counting every path as `wait_users`, never sleeping on a, and accepting
n>60 on a wait id. Production paths are unchanged.

---

## [1.14.4] - 2026-09-01

**Upgrading:** nothing to do.

### The b verdict and the moov/mdat split (`/_wait/c`)

**b/8, b/20 and b/35 came back: three cards, zero players.** Instant `200 video/mp4` headers
with the body delayed do not satisfy Discord's crawl-time validator. It wants bytes inside the
same ~5 second window the document gets.

That sweep left two things unisolated, and this release isolates both:

- **Which bytes.** Our muxes are `+faststart`, so the `moov` (dimensions and duration, which a
  reader must have before it can draw a player) sits at the front of the file. Discord embeds
  a bare 100 MB mp4 link within seconds, so its validator plausibly reads the moov and stops.
  `/_wait/c/{n}/{videoId}[/{tag}]`, via `/_wait/cact/{n}/{sid}` and `/_wait/mediac/{n}/…`,
  serves the boxes through the end of `moov` at once and the `mdat` {n} seconds later. A
  fragmented-mp4 stream produces exactly this: the init segment in the first second, then media
  as it lands. If c/20 keeps the player, a streaming mux is the cold-paste answer. If c/8 loses
  it, the whole file has to exist inside the window.
- **The control the b sweep lacked.** Every b paste was chunked with no `content-length`. A
  validator that refuses length-less video would have failed all three regardless of the stall,
  and `b/0` (already deployed: instant headers, instant chunked body) is the paste that tells.
  If `b/0` loses the player, streaming is dead as a class (a stream cannot promise a length),
  and the c readings are moot.

`mediac` strips `Range` and answers `200` to everything, because a stream that is still being
produced cannot honour a range either. It buffers the warm file to compute the cut, and on a
public route it refuses anything over 32 MiB. `x-mbedfx-moov-cut` on the response says where the
instant part ended.

Each of two mutations fails the c test alone: dropping the stall before the mdat, and cutting at a
fixed 64 KiB instead of the parsed moov. Nothing on a production path changed.

---

## [1.14.3] - 2026-09-01

**Upgrading:** nothing to do.

### The m verdict, a correction, and the header/body split (`/_wait/b`)

**The 2026-09-01 sweep (m/12, m/20, m/35, a/5, a/7) came back: five cards, zero players.** Three
findings:

- **Correction: timeout does not draw a blank.** Every timed-out paste drew the small
  head-fallback card: title, description, oEmbed counts, thumbnail. The 08-31 "blank on
  timeout" reading (1.14.2's changelog and the route comment) was wrong. Those pastes most
  likely fell to the same fallback and were read as "nothing" because no player appeared.
- **The crawler cliff is just under 5 seconds.** a/5 and a/7 lost the player where a ~4.1s
  activity document drew one on 2026-08-30. `YT_MUX_BOT_MS` (4000) already sits at the measured
  ceiling, and raising it reclaims nothing.
- **The media proxy's patience is unreachable: Discord validates the video url inside the same
  crawl window.** m served an instant head and an instant document and stalled only the video
  response, and even m/12 lost the player. Stalling a whole media response is as dead as
  holding a crawler document (4 of 139 muxes finish inside 5s).

m could not answer whether that crawl-time validator needs the *response* or only its
*headers*. `/_wait/b/{n}/{videoId}[/{tag}]` asks that. Via `/_wait/bact/{n}/{sid}` the
video urls land on `/_wait/mediah/{n}/…`, which answers status and content-type immediately and
starts the body {n} seconds later (chunked, no content-length: a length promised before the
bytes exist is the poisoned-media shape). A mux in progress would stream the same bytes the same
way. If the player survives b/20, a cold paste can answer `200 video/mp4` at crawl time and
fill in bytes as the mux lands. That would put the full native card on a cold paste, and it is the
last open door to that card.

Stripping the body stall inside mediah fails the b test alone, and production paths are
unchanged.

---

## [1.14.2] - 2026-09-01

**Upgrading:** nothing to do.

### The a/h verdict, and the media-stall surface (`/_wait/m`)

**The 1.14.1 sweep came back, and the blanks are the data.** The owner pasted a/10, a/20, a/30,
a/45 and h/20 into a real client, and none drew anything at all. The comparison is `/_stock/3`:
the same odd path with the same activity link and an *instant* document, which drew a card on
2026-08-30. Against it, the only variable is the delay. Three findings, each of which resizes the
problem:

- The crawler's activity-document patience is under 10 seconds. Combined with 2026-08-09's
  readings (a ~4.1s document drew, an ~8.2s one did not), that puts the cliff in 4-8s.
- The head fetch's patience is under 20 seconds (h/20 blank).
- **Timeout means a blank message.** Discord does not fall back to the head's own og tags when
  the advertised activity document fails. Over-holding is strictly worse than anything else this
  project can serve.

Only 23 of 139 muxes finish inside 9s, so holding a crawler response until the mux lands is dead
as the cold-paste path. That leaves the one client nobody has measured, Discord's media proxy,
which fetches the mp4 itself and answers to different timeouts than the crawler.

`/_wait/m/{n}/{videoId}[/{tag}]` serves an instant playerless head and an instant activity
document (`/_wait/mact/{n}/{sid}`, the real document with only its video urls rewritten onto
`/_wait/media/{n}/…`, which sleeps n seconds before re-entering the real `/_media/`). The crawler
waits for nothing, and only the media fetch stalls. Posters and avatars stay on the real route so
the card's imagery cannot confound the reading. If the media proxy tolerates the mux p50 (18.2s),
a cold paste can draw the complete native card (author, caption, counts) instantly, with a video
that serves the moment the mux lands.

Disabling the video-url rewrite fails the m-surface test, and removing the stall fails the
media-route test. Everything production-facing is byte-for-byte unchanged.

---

## [1.14.1] - 2026-08-31

**Upgrading:** nothing to do.

### Added — the crawler-patience experiment (`/_wait`)

**The owner's verdict on 1.14.0, the day it shipped: the stock player re-wraps the YouTube
playback Discord already has, which is what this project exists to replace. It stays only as a
stopgap.** The goal remains the native muxed mp4 on a cold first paste. The only blocker is
arithmetic against a number nobody has ever measured. Mux p50 is 18.2s, Discord caches a message's
embed from its first crawl forever, and every crawler budget in `src/worker.ts` descends from
"Discord leaves at 3-4s", a piece of folklore whose sole source is a commit message (553bd2e). The
one real observation (2026-08-30) is that a ~4.1s activity document drew a full card.

Three unlinked, `no-store` routes measure the real ceiling, one real-client paste per data point:

- `/_wait/a/{n}/{videoId}[/{tag}]`: the production-shaped question. An instant head, playerless on
  purpose (no `og:video`, no `twitter:player`), whose activity+json link points at a document
  held {n} seconds. On a warm video, a player in the drawn card can only mean Discord waited.
- `/_wait/h/{n}/{videoId}[/{tag}]`: the head itself is held {n} seconds, with an ordinary instant
  activity link. This separates the head fetch's budget from the activity fetch's.
- `/_wait/act/{n}/{sid}`: the delayed activity document. It sleeps, then re-enters `handle()` for
  the real `/users/youtube/statuses/{sid}` (the `/_smoke` re-entry pattern), so the delayed bytes
  cannot drift from the real ones. A test asserts the equality.

{n} is capped at 60 (refused with 400 above that, before any sleep: an open-ended sleep parameter
on a public route is an abuse handle). Humans are redirected to the real video. The optional {tag}
busts Discord's per-URL unfurl cache for re-tests.

**What the answer buys.** If Discord's real ceiling is ~20-30s, holding the activity document
until the mux lands converts most cold pastes to the real native card (no stock player, no photo),
and `YT_MUX_BOT_MS` gets re-sized around a measurement instead of folklore. If the ceiling is
short, the answer closes this door permanently, with data, the way `/_clients` closed the PO-token
door. The tests were checked by mutation before being kept: a player tag smuggled into the head
fails 3 tests, and a removed sleep fails the hold assertion.

---

## [1.14.0] - 2026-08-31

**Upgrading:** nothing to do.

### A cold YouTube paste plays, at full quality, for the first time

The 1.13.1 experiment came back from a real Discord client (owner's screenshots, 2026-08-30), and
each of its three variants answered one part of the design:

| variant | head | verdict |
|---|---|---|
| v1 | player tags alone | **playable**: Discord renders the `youtube.com/embed` iframe from our origin |
| v2 | + the oEmbed link | **playable, with the counts row beside it** |
| v3 | + the activity+json link | the **activity card**: the iframe is suppressed whenever the link is present |

v3 is the design constraint: the iframe and the activity card cannot coexist on one head. v3's
inline playback in the screenshot was our own muxed mp4 (that video was warm), and the owner rated
it the better experience, so the integration replaces nothing that works.

#### Changed
- **`stockPlayerTags` in the spoof head** (`src/render/discord.ts`): a yt post with no playable
  video (the mux still racing on a cold first paste, a live stream, or a video past
  `MUX_MAX_SECONDS`) now emits YouTube's own embed player (`twitter:card player`,
  `twitter:player` → `youtube.com/embed/{id}`, `og:video` type `text/html`) and omits the
  activity+json link, which v3 measured as the suppressor. The oEmbed link stays (v2). It plays at
  full quality because it is YouTube's player, with zero latency because the url derives from the
  id. Until now all three states rendered a photo that Discord caches in the message forever.
- **Warm videos are byte-for-byte unchanged**: the gate is `p === 'yt' && no playable video`, so a
  settled mux keeps the activity card and the inline mp4. Later pastes of a video whose first paste
  drew the stock player get the inline player as before. Caching is per message, so each message
  keeps the best card that was available when it was pasted.
- **Age-gated videos are excluded** (`post.sensitive`): YouTube's embed refuses them with a sign-in
  wall, so stock would trade an honest note for a player that errors on tap. The note card stays.

#### Rewritten, not deleted
Two tests pinned `!html.includes('og:video')` on the cold/no-container yt head. The property they
protect is that no url of ours promises bytes that do not exist (the poisoned-media defect). The
stock og:video points at youtube.com, cannot reach `/_media`, and cannot be a dead mp4, so both now
assert the sharpened hazard (`no og:video at _media`) plus the stock shape. A third test pins the
gate's three boundaries, and all three were falsified by mutation before being kept: widening the
gate onto warm videos, dropping the age exclusion, and keeping the activity link each fail exactly
one named test.

#### Known trade, stated
The stock card has no author row and is click-to-play into YouTube's pop-out rather than inline.
That is the v2 card from the measurement, chosen over a frozen photo. Live streams and >25-minute
videos, which were never playable here before, now play through it.

---

## [1.13.1] - 2026-08-30

**Upgrading:** nothing to do.

### The stock-player experiment: can Discord be handed YouTube's own player?

The cold-paste problem is arithmetic that no budget fixes. Extraction alone costs 3.1-4.7 s, mux
p50 is 18.2 s, and the crawler window is ~5.8 s, so a first paste is a photo. Quality-lowering
formats are refused by YouTube (itag 18 answers 403 even to yt-dlp itself, measured 2026-08-30
on three videos), and they are off the table anyway.

The remaining full-quality, zero-latency candidate is the one koutube ships as its `stock` mode and
its live-stream fallback: `twitter:player` pointing at `youtube.com/embed/{id}`, an iframe card
whose url derives from the id alone. It needs no extraction, no mux and no container, and has
nothing to time out. It is YouTube's own player, so the viewer gets every resolution the video
has. It would work on the three cards this project cannot currently play: a stone-cold paste, a
live stream, and a video past `MUX_MAX_SECONDS`.

**Whether Discord renders it from this origin is unknowable from a shell.** Iframe support is
shaped like a provider whitelist, and the page carrying the tag is not youtube.com. koutube's
users are evidence, not proof.

#### Added
- **`/_stock/{1|2|3}/{videoId}`**, an experiment route outside every production path: `no-store`,
  never linked, touches no container and writes nothing, and `/watch` is byte-for-byte unchanged.
  It has three variants so one paste session answers the whole design question. v1 is the player
  tags alone. v2 adds the oEmbed callback (do the counts coexist with the iframe?). v3 adds the
  activity+json link (does the Mastodon document suppress the iframe?), which decides whether an
  integration replaces the yt spoof or extends it. The title rides `fetchYouTube`: worker.ts
  performs no egress of its own, and the probe enforcer holds that invariant against exactly this
  kind of addition.

If the experiment wins, the integration is a separate, measured change. If it loses, the route is
deleted and the answer written down here.

---

## [1.13.0] - 2026-08-30

**Upgrading:** the TikTok fix needs the container's new `/resolve` redirect option, so self-hosters run a full `wrangler deploy` to rebuild it. The g14 `RESOLVER_GENERATION` bump in the code moves instances over.

### TikTok's redirect is resolved by the container, because a Cloudflare Worker cannot resolve it

`resolveAwemeUrl` turns TikTok's playable url (the cookie-free `/aweme/v1/play/`, which is itself
a 302) into the CDN url behind it, so Discord sees one hop. With two hops, Discord draws the
OpenGraph card instead of the Mastodon activity card (measured 2026-07-19; the tt arm of `worker.ts`
records it). Since roughly 2026-08-08 it has returned `null` for every TikTok: from Cloudflare
Worker egress that endpoint answers a 404 HTML page instead of a 302. Production counters after
1.12.2 made it visible: `tt_twohop` 3, `tt_onehop` 0.

**It is not a bug the Worker can fix, and that is why this is an architecture change.** The identical
failure reproduces against fxTikTok's own Cloudflare Worker. Their `wrangler.toml` names
`fxtiktok-rewrite-dev.dargy.workers.dev` as the staging `OFF_LOAD`, and for the same video it answers
`location: https://www.tiktok.com/404?fromUrl=/aweme/v1/play/…`. The algorithm, the UA and the 404
are all the same. Their production works only because `OFF_LOAD = "https://offload.tnktok.com"` is a
Bun server behind a `Dockerfile`: their own box, off Cloudflare.

This container is the box we already own, and its egress was measured before this was written:
`/_clients`' TikTok arm on production reported `extracted: true, formats: 10, ms: 2704`. It reaches
TikTok in under three seconds where the Worker gets a 404 page.

#### Added
- **`{redirect: <url>}` on the container's `/resolve`.** It follows exactly one hop and returns the
  `Location`, and it never fetches a byte. It stops at one hop because following redirects
  server-side is how an SSRF gate gets walked around one `Location` header at a time, so the caller
  gets the one answer and decides. Both ends go through `_safe_url`: the input because it arrives
  over the wire, and the output because a `Location` is attacker-influenced in exactly the same way.
- **`withResolvedVideo(post, viaContainer?)`.** The Worker's own fetch is always tried first. It is
  free when it works, it is the path every test drives, and on the day TikTok stops refusing this
  egress it silently becomes the only path taken again. The container is the fallback.

#### Changed
- **`RESOLVER_GENERATION` g13 → g14**, the same use as the 2026-08-28 bump: ending a stale-image
  state, not invalidating a record. Every record is fine. After the 1.12.3 deploy the build log
  showed the image pushed, the application reported the new digest, the rollout reported
  `completed` with 7/7 and zero errors, and the instance census reported all twelve on it. Even so,
  `/_clients` still ran 1.12.2's code. Seven minutes of deliberate quiet did not clear it, the same
  result the 2026-08-28 note records for six. Between them, the two incidents show that the instance
  census reports the desired image, not the running one, and that this constant is the only lever
  measured to work.

#### Deliberately not done
- **TikTok was not converted to a `{page}` remux.** It is the obvious change, it was written, and it
  was dropped. `settleMux` degrades to a cover still while a mux runs, so every TikTok's first paste
  would become a still. That regresses the posts that render today, and fxTikTok does not do it
  either: they resolve the redirect at request time, which is what this release copies.
- **The claim that every TikTok is broken is withdrawn.** `tt_twohop` proves all of them are
  two-hop, not that all of them fail. Two hops costs the richer Mastodon card, and an OpenGraph card
  still carries `og:video`. The reported post fails, and how many others do is unmeasured.

#### Also written down, not fixed
`settleMux`'s over-length ceiling can never fire for TikTok: it returns early on
`if (!own.some(m => m?.remux))`, and a directly-playable source carries no `remux`. So
`m.duration > MUX_MAX_SECONDS` has never once applied to this platform, and the 2139-second post that
started this was being offered to Discord as a playable attachment.

---

## [1.12.3] - 2026-08-30

**Upgrading:** nothing to do.

### The TikTok probe was measuring a request nothing in this system ever makes

1.12.2's container probe answered `fetch: http-403` from production. That reads exactly like the
`*-webapp-prime` cookie gate `tiktok/normalize.ts` documents, but it is not that gate. It is an
artifact of the probe. The probe pulled bytes with a bare UA and a `Range` and nothing else, while
yt-dlp returns a `http_headers` dict per format (Referer, and whatever else the extractor
negotiated) and the real mux path sends them, because yt-dlp does the downloading. A control run
locally with the same yt-dlp and the same post completes the download at 2,321,023 bytes of valid
ISO Media.

A 403 from a request the system never issues is a false negative on the one question the probe was
added to answer: whether the container's egress reaches TikTok where the Worker's does not. Acting
on it would have meant abandoning the container path for no reason.

#### Fixed
- **The probe sends yt-dlp's own per-format `http_headers`.** `range` and the UA are set first so a
  format carrying its own user-agent wins, and any upstream attempt to redefine `range` is dropped:
  an upstream header must not choose how many bytes we asked for. The headers actually sent are
  reported as `hdrs`, so the next reader can tell a real gate from a malformed request without
  guessing.
- **Only the TikTok arm changed.** `_probe_one`'s YouTube fetch is deliberately untouched.
  googlevideo serves it as-is today, and editing a green probe to make a point about a different
  platform is how a baseline gets lost.

### What is still true, and what comes next
The reading that matters from 1.12.2 stands: on production container egress the TikTok arm reported
`extracted: true, formats: 10, ms: 2704`. The container reaches TikTok in under three seconds where
the Worker gets a 404 page. If this release's corrected fetch also returns bytes, the container is
the box that can serve TikTok video (mbedfx's equivalent of fxTikTok's `offload.tnktok.com`), and
the fix is to route TikTok through it as a `{page}` remux like every other platform. That change is
written and deliberately held back. It turns seven tests that pin the aweme-302 design into tests of
a different architecture, and those get rewritten with a measurement in hand, not an inference.

---

## [1.12.2] - 2026-08-30

**Upgrading:** nothing to do.

### Every TikTok has been handing Discord a two-hop redirect, and nothing counted it

Reported: `tiktok.com/t/ZTDT2xNn3/` does not embed here while fxTikTok plays the same post. The
problem is not specific to that post. Every TikTok video on the site is affected, and has been
since roughly 2026-08-08.

`resolveAwemeUrl` exists to turn two redirect hops into one. The normalizer picks the cookie-free
`/aweme/v1/play/` url, which is itself a 302, and the tt arm of `worker.ts` records the 2026-07-19
measurement that two hops make Discord draw the OpenGraph card instead of the Mastodon activity card.
In production it returns `null` for every TikTok. Counting hops on the live `/_media/` `Location`
verified it: 3 of 3 sampled were two-hop, including `7246058829106973978`, the post `/_smoke` pins
and reports `ok`. Smoke only asserts that a card came back, so it cannot see this.

**It is not our bug.** The same failure reproduces against fxTikTok's own Cloudflare Worker. Their
`wrangler.toml` names `fxtiktok-rewrite-dev.dargy.workers.dev` as the staging `OFF_LOAD`, and asked
for this video it answered `location: https://www.tiktok.com/404?fromUrl=/aweme/v1/play/...`, the
identical 404. Their algorithm is also identical to ours (fetch with `redirect: 'manual'`, follow
`Location`). Cloudflare Worker egress cannot resolve that endpoint, for them or for us. Their
production works because it does not try to: `OFF_LOAD = "https://offload.tnktok.com"`, and
`src/offload.ts` is a plain Bun server behind a `Dockerfile`, their own box behind Cloudflare's
proxy.

This release does not fix the embed. It makes the failure visible and measurable, and it answers
the one question that decides the fix. Neither could be done from outside.

#### Added
- **`tt_onehop` / `tt_twohop` counters.** They are read off the url actually shipped rather than a
  flag from the resolver, so they cannot drift from what Discord fetches. `tt_twohop` climbing while
  `tt_onehop` sits at zero is the signal that would have caught this on day one.
- **A TikTok arm on the container probe** (`/_clients`). The container is the box we already own, and
  the whole question is whether its egress reaches TikTok where the Worker's does not. The probe
  reports `extracted` and `bytes` separately on purpose: yt-dlp returns
  `*-webapp-prime.us.tiktok.com` urls that `tiktok/normalize.ts` records as 403 without a cookie,
  so an extract yielding urls nobody can fetch is a false positive. It runs last so a TikTok change
  can never delay or fail the YouTube rows the endpoint already existed to report.

#### Measured, so nobody repeats it
- **The 35.7-minute / 206 MB length of the reported video is a red herring** (`duration: 2139`,
  `size: 206325559`). Short TikToks are equally two-hop.
- **TikTok's payload carries no direct CDN url.** Every entry in `playAddr`, `downloadAddr`,
  `PlayAddrStruct.UrlList` and all six `bitrateInfo[].PlayAddr.UrlList` is either a cookie-gated
  `*-webapp-prime` host or the same two-hop aweme url. Resolving the redirect is the only path.
- **The Cloudflare MCP `execute` sandbox cannot measure egress** and silently looks like a real
  answer. It refuses all outbound: `example.com` returns 403/50 bytes. Run that control first.

#### Fixed
- **`settleMux`'s over-length ceiling can never fire for TikTok**, found on the way. `settleMux`
  returns early on `if (!own.some(m => m?.remux))`, and a directly-playable source carries no
  `remux`, so `m.duration > MUX_MAX_SECONDS` only ever protected container-muxed video. It is not
  changed here (it needs the embed decision first), but it is written down where the guard is.

---

## [1.12.1] - 2026-08-30

**Upgrading:** nothing to do.

### A cold YouTube card still rendered 1 January 1970, and the arm that would have fixed it was budgeted under its own cost

Reported from a real Discord client: a cold paste of `youtu.be/MsqhUjjkDjI` drew correctly, with a
player, and carried the epoch as its timestamp.

The date has two sources, and 1.12.0 sized the budget against the wrong one. The render's own
Innertube call answers in 281-1723 ms when it answers at all, but from this egress it is refused
about half the time (`yt_innertube_fail` 324 vs `yt_innertube_ok` 293 all-time; 170 vs 182 over the
24 h to 2026-08-30, a coin flip rather than the "9 of 10" an earlier note claimed). On the refused
half the arm falls through to the container's `yt-dlp -J`, which takes 3.1-4.7 s on standard-2.
`YT_META_BOT_MS` was 2800 ms, below the whole of that range, so the fall-through could essentially
never land and the card rendered the epoch instead. It is the error 1.12.0 fixed (the 1500-ms
budget under a 1716-ms median), one level down: the budget was sized against the first source,
while the cost on the failing path belongs to the second.

#### Changed
- **`YT_META_BOT_MS` is 4000 ms**, level with `YT_MUX_BOT_MS` rather than under it. The raise is free
  on any card whose mux arm is running: the three arms race in one `Promise.all`, the response ends at
  the slowest, and the mux arm was already 4000. The max does not move. The docstring states where
  the raise is not free instead of glossing over it. When `settleMux` refuses to dispatch (a live
  stream, or a video over `MUX_MAX_SECONDS`), the mux arm returns in ~0.1 s and this arm alone sets
  the response, so such a card with no cached date now takes 4000 ms instead of 2800. That is the
  one regression. It is bounded by this constant, and it is paid exactly where the reader would
  otherwise be shown 1970.
- **The folklore bound stopped being the reason for the number, because it finally got tested.** 2800
  was chosen "to stay inside the 3-4 s everyone assumes is Discord's abandon point", while admitting
  in the same breath that nobody had ever measured that 3-4 s. The 2026-08-30 paste above is the first
  real-client observation on this seam in the project's history, and the card drew against activity
  documents measured at 4.03-4.15 s. It is a single observation. It licenses staying level with the
  mux arm, where the response already ends. It does not license 9000, and the docstring says so.
- **`test/card-muxing.test.mjs` now asserts `YT_META_BOT_MS <= YT_MUX_BOT_MS`**, not `<`. The property
  guarded is that the response max does not move, and `Math.max(a, b) === b` when `a === b`. Equality
  is the largest value that still costs zero, so `<` would forbid the free case and permit nothing.

#### Fixed
- **The 1.12.0 entry denied a test that the same release merged in.** It said the version bump had
  "only the badge has a test holding it there". That was true at the release commit `76840ab` and was
  falsified an hour later by `73891c5`, the merge folding PR #72 in, which imported
  `test/version-consistency.test.mjs`. That test pins the lockfile's two copies, the package name,
  `CLAUDE.md`'s version line and the existence of a dated changelog heading. After a union merge
  brings in a test, the sentences asserting what is untested need another pass, and no conflict
  marker points at them. An adversarial audit of the shipped tree found this one. It re-verified ~25
  constants against the changelog and found this the only outright false claim.

### Known, measured, and not fixed here
- **The 4000 ms mux budget converts far less than the 1.12.0 entry implies.** Probed faithfully, with
  head and activity document issued back to back as Discord issues them, 0 of 15 cold first pastes
  drew a player. Larger samples reporting 1 in 44 and 1 in 29 were measuring their own probe gap,
  into which a mux (p50 18.2 s) lands. It remains strictly better than 1500, where the race was
  arithmetically unwinnable (fastest mux ever recorded 4200 ms), but "catches the fast tail"
  overstates it. The lever worth pulling next is starting the mux earlier, not widening the budget
  further.

---

## [1.12.0] - 2026-08-29

**Upgrading:** self-hosters run a full `wrangler deploy` so the container rebuilds and long `{page}` muxes get the new 360 s `MUX_PAGE_TIMEOUT` wall. Nothing else changes.

### A cold YouTube paste could not carry a player, and the budget that decided it was arithmetically lost

The 2026-08-09 crawler cut collapsed a split budget (5000 ms on the HTML head, 9000 ms on the
activity document) into one `MUX_WAIT_BOT_MS = 1500` on both. The activity document is where
`media_attachments[].type` is decided, which is whether Discord draws a player or a photo, and
Discord stores the embed it drew inside the message forever. So a cold first paste was structurally
unable to be a player, permanently, for the reader who pasted it.

The production counters now say how badly. Of the 139 successful YouTube muxes recorded since the
`mux_*` rows went live on 2026-08-24, weighted by `_sample_interval`: p10 6922 ms, p50 18219 ms,
p90 41254 ms, minimum 4200 ms. Zero finished inside 1500 ms, so the race was lost before it
started. The whole reading, the queries behind it and the archaeology on the cut are in
`docs/research/2026-08-29-the-1500ms-crawler-cut.md`.

#### Changed
- **The activity document's three arms have three budgets** (`src/worker.ts`). The mux arm gets
  `YT_MUX_BOT_MS` (4000 ms) on YouTube only. The metadata arm gets `YT_META_BOT_MS` (2800 ms),
  because `INNERTUBE_TIMEOUT_MS` is 2500 ms and 1500 sat below the 1716 ms median of that call's own
  successes. The translation keeps the shared 1500 ms. The HTML head and the `/_oembed` callback are
  untouched: `toOEmbed` reads two fields off the post and `settleMux` can change neither, so a
  bigger budget there would buy nothing on a third crawler request.
- **4000 is a tolerance step, not a win, and the measured ceiling is why.** The one number in this
  repository derived from Discord's own behaviour is the 2026-08-09 run where a 5.14 s head drew no
  card, so whatever the crawler's per-request tolerance is, it is under 5.14 s. 4000 plus the route's
  own work lands near 4.2-4.3 s. 8000 rebuilds the 8.19-8.29 s document the cut deleted. The
  widely quoted "Discord leaves at 3-4 s" is folklore. Until this release that phrase appeared
  exactly once anywhere here, in the commit message that made the cut, citing nothing. It is now
  written down as unsourced in two places instead of quoted as fact in one.
  `test/card-muxing.test.mjs` now holds both new budgets under the 5.14 s bound.
  Neither had a guard, while the constant they were split from has had one since it was written.
- **Two comments that justified the cut are corrected in place.** "NOTHING IS ABANDONED" was false:
  `ctx.waitUntil` is a hard 30 s cancel on a budget shared across one request, and the MuxRunner
  alarm is what makes the claim true now. "It lasts exactly one view" was false the other way, and
  four other files in this tree already cited discord-api-docs#1663 saying so. That second
  correction cuts both ways. It is why raising the budget matters, and why losing the bet is
  permanent.

### Live streams were muxed on every render, forever

Measured on `yt:xDWQ3LkccY8` (Sky News, permanently live): pinned at `muxing: true`, about 1.7 s of
container round trip per render, never cached, on every paste. A live stream reports
`lengthSeconds: '0'` and so carries no duration. `settleMux`'s over-ceiling arm, the only refusal
it had, therefore waved it through to a container that refuses it on `--match-filter "… & !is_live"`. A
degraded card is deliberately not response-cached, so the next render repeated the whole thing. News
channels post these constantly.

#### Added
- **A liveness verdict from Innertube, and a `Media.live` flag settleMux refuses to dispatch.**
  `isLiveContent` is not the discriminator: keying on it would refuse a mux for every past
  broadcast a channel has ever published. Measured cookie-free 2026-08-29, one id per state:
  `xDWQ3LkccY8` streaming (`isLive` true), `wEpMzbXi1CM` scheduled (neither `isLive` nor `isLiveNow`,
  caught by a broadcast with no `endTimestamp` and no length), `0cVnt1bUzLI` ended (`isLiveContent`
  true, a real 3764 s length, muxes normally), `dQw4w9WgXcQ` never a broadcast. A scheduled stream is
  treated as live because it fails identically: no file, nothing to download, a card that spins.
- **`🔴 Live stream, so no preview here. Open it on YouTube`**, so the picture is not a silent
  degrade. It suppresses the length note: one reason per card, and this is the one the mux was
  actually refused on. The card caches, because the answer is final rather than incomplete, and
  that is the half that stops the round trip repeating.
- **`YT_LIVE_TTL_MS`.** A stored record saying `isLive` expires in an hour rather than in
  `YT_META_TTL_MS`'s thirty days. Liveness is the one mutable field these records carry, and the
  record cannot heal itself: `metaAttempt` runs only on a read miss, and `youtubeMeta` returns null
  once the post has a real date, which a live stream always does. Without the split, a broadcast that
  ended went on claiming to be live for up to a month on every render whose own Innertube call was
  refused, which from this egress is roughly half of them.

### Fixed
- **The length note fired on other platforms' cards.** Both YouTube note overlays are applied at the
  activity callback, which is not scoped to `ref.p === 'yt'` the way `describeTarget` is. That was
  harmless while their only supply was a `YouTubeMeta` field, since `youtubeMeta` answers null
  everywhere else, so the seam was safe by accident. Giving the notes a fallback that reads
  `Media.duration` off the post removed the accident, and `Media.duration` is written by the yt-dlp
  tier (Dailymotion, Streamable, Imgur), PeerTube, Twitch, Instagram, Facebook and the Mastodon API
  arm. A 4830 s Dailymotion video unfurled as "🎬 Too long to play here. Open it on YouTube", frozen
  in the message. Both notes now refuse a post from another platform, guarded in the functions rather
  than at the call site, because a call-site guard restores exactly the accident.
- **The length note ate the description.** It prepends into `text`, and `withDescription` refuses to
  write a body that already exists, so on a long video the card got the note or the description and
  never both. It is fixed at both seams, and the ordering comment says so, because applying it at one
  is applying it at neither.
- **The note was unreachable on the path most pastes take.** `withLengthNote` read only its argument,
  and `youtubeMeta` returns null as soon as the post carries a real date, which has been the common
  case since the Innertube source landed. The duration was not missing: the fetch path stamps it
  onto the media entry. The fallback reads it back from there, and does not re-stamp what it read,
  because `withMuxDuration` writes one number onto every remux entry and the fallback takes the first.
- **A live card lost its description.** `LIVE_NOTE` is applied at build time inside
  `normalizeYouTube`, so `text` was non-empty by the time the overlay seam ran and the warm record's
  description was refused. `withDescription` now treats a bare live note as a marker rather than a
  body. The age note is deliberately still a body: that one is a decision about what to show.
- **A partial Innertube response answered a confident "not live".** `liveVerdict` returned `false` for
  any body carrying a `videoDetails` block, so the three-valued design collapsed to two on every
  response that happened to lack a microformat. `false` is also the one value allowed to clear a
  stored `isLive: true`. Every measured negative comes out of the microformat, so a body without one
  now abstains.

### Changed
- **The container's `{page}` mux has its own wall, `MUX_PAGE_TIMEOUT` (360 s).** It ran under
  `PROC_TIMEOUT + 60` = 180 s while `MAX_SECONDS` admits 1500 s of video. That wall was unreachable
  until the MuxRunner alarm landed, because `ctx.waitUntil` cancelled the attempt at 30 s first, so
  nothing ever hit it and nobody noticed. Now it is the first ceiling that bites. A long video is
  SIGKILLed at 180 s, and the container buffers the whole file before sending a byte and writes to a
  fresh `mkstemp`, so R2 gets nothing and all three alarm attempts restart from byte zero. A
  20-minute video never plays, on any paste, ever. `PROC_TIMEOUT` is deliberately not raised: it also
  walls the tracks mux, which `MUX_FIRST_ATTEMPT_TRACKS_MS` is timed against, and a mux alarm that
  fires early is the double-mux `muxOnce` exists to prevent. 360 is not a derivation, and the
  comment does not pretend it is. The only throughput figure on file is ~267 KB/s from the old
  quarter-core container on yt-dlp 2026.7.4, and both terms have since moved. What can be defended
  is the direction: a longer wall spends slot-seconds only on videos that currently fail 100% of the
  time. Its cost is written down beside `MUX_RETRY_MS`: a permanently failing page video now
  burns 1080 slot-seconds instead of 540.
- **The converter preview watches the whole first attempt again.** `MUX_WATCH_TOTAL_MS` mirrored
  `MUX_FIRST_ATTEMPT_TRACKS_MS` (140 s) on the reasoning that the `{video}` tracks shape is the
  slowest. It stopped being the slowest the moment the page mux got a wall it could reach, and every
  YouTube link is a `{page}` source, so the page was giving up at 35% of the real first attempt, on
  exactly the long videos the raised wall exists to rescue. It is now
  `MUX_FIRST_ATTEMPT_PAGE_TOTAL_MS` (395 s), exported from `src/muxpolicy.ts` so the literal stays
  derived, with `MUX_PAGE_WALL_MS` pinned to `container/server.py` by a test the way `MAX_SECONDS`
  already is.
- **`RESOLVER_GENERATION` and `META_GENERATION` are two strings.** One names the pooled container
  instances, and the other scopes the stored meta records. They used to be one string, and the g13
  note records what that cost: the bump that ended the 2026-08-28 container outage (1.11.1) discarded
  every stored date, description, duration, count and gate verdict on five platforms, 40 hours after
  the Innertube corpus that was meant to make YouTube dates reliable shipped. Both hold `g13` today,
  so the split itself invalidates nothing. The rule changed shape with them. It used to ask what
  changed (bump whenever `container/` changes behaviour), and now it asks what a record says (if one
  written yesterday is read tomorrow, does it say something false?). Under-invalidation is newly
  expressible and is the worse direction, so when it is unclear, bump `META_GENERATION`.
- **The outage detector can fail on YouTube.** Every Discord head this service emits carries a
  `rel=alternate` activity link unconditionally, and `cardVerdict` counts that link as "something to
  draw". So the YouTube row was satisfied by the head's own boilerplate and could not go red short
  of YouTube disappearing, all through the three weeks when first pastes were structurally unable to
  carry a player. One row now carries `expect: 'video'` and reports a new `no-video` verdict. Expect
  one or two red ticks every 60 days from R2's `expire-60d` rule sweeping the muxed file, which the
  alarm re-muxes. The expectation is opt-in and a test pins the list to `['yt']`, so adding a
  platform stays a measured decision.
- **The retry lint sees every fetcher.** It matched the literal string `await fetch(`, which is not
  how two of them spell a fetch: `src/platforms/youtube/*` calls through an injected
  `fetchImpl: typeof fetch` (renamed the day before the lint landed) and the Threads OG fallback
  spells it `fetch(url, …).then(…)` inside a `Promise.all`. So the guard reached fifteen fetchers and
  zero YouTube files, on the platform with this repo's highest measured egress refusal rate, and
  reported nothing, which read exactly like coverage. Detection is now derived per file from `fetch`
  plus every identifier that file declares as `typeof fetch`, and the existing `NO-RETRY` exemption
  requires a stated reason rather than a bare marker. Both Threads OG fetches and the YouTube oembed
  call now retry, and `askTwice` takes the injected seam as an optional third argument so the second
  could. Innertube keeps a NO-RETRY exemption: a refusal there is a prompt 403, which
  `worthAskingAgain` reads as an answer about the video, and asking again was measured as a no-op.
  The count moved from 24 call sites across 15 fetcher files to 27 across 16. The 1.11.0 entry said
  22, which undercounted its own work: that tag carries 24 call sites across 15 fetchers, and the
  entry below now says so.

### Documentation
- **The Analytics Engine queries in `docs/METRICS.md` had never been run, and none of the three
  worked.** The table is `mbedfx_counters`, not `mbedfx`. A backslash in a string literal is rejected
  outright with HTTP 422, so `LIKE 'mux\_%'` errors and the eight outcomes have to be enumerated. And
  the data is sampled: `_sample_interval` took values from 1 to 12 in the first window read, so a
  bare `COUNT()` under-reports badly. Every query is fixed and weighted.
- **The Dockerfile's pin no longer blames Docker layer caching.** The argument for an exact pin cited
  a floor freezing behind a reused layer. No machine holds this repo's previous layers: every merge
  runs `wrangler deploy` in a Workers Builds runner off a fresh clone, and this repo's own logs
  report `Image does not exist remotely, pushing:`. A floor would float, not freeze. The pin is still
  right for the two reasons that survive: the image is reproducible, and a bad release is one line to
  revert. The same paragraph also blamed the floor for the 2026-08-17 outage. The running version was
  2026.7.4, the newest stable that day, and the cause was that release's default player clients.
  What the floor cost was the diagnosis. Both corrections are mirrored into
  `test/ytdlp-pin.test.mjs`, which was repeating both claims.
- **`docs/SELF-HOSTING.md` described the pin as an exact nightly** and explained why the channel is
  nightly rather than stable. Both claims were false, and they went against an owner decision from
  2026-08-18. It also counted nine `ctx.waitUntil` sites where a grep that allows for the
  optional-chained one finds fifteen, and quoted a line count for `container/server.py` that was
  wrong by a third.
- **A new research note**, `docs/research/2026-08-29-the-1500ms-crawler-cut.md`, holds the counter
  reading, the queries that produced it, what the 2026-08-09 measurement does and does not prove, and
  the two open questions this release could not answer: what Discord's abandon threshold actually is,
  and whether Cloudflare's throughput limit is per-connection or per-egress. `docs/METRICS.md` now
  carries the mux-quantile query and the `card_degraded` reading, with the caveat that the smoke cron
  fires `ok` rows with a Discordbot user-agent and so biases the published ratio downward.
- **Site copy that had gone false.** The converter preview said "Still preparing after two minutes"
  while it now watches for six, and the YouTube row of the platform table said only age-restricted
  videos are thumbnail-only. The "Video came back as a still" card names live and scheduled streams
  as a fourth cause. PeerTube's row already carried the live sentence, so YouTube was the outlier the
  moment the guard landed.
- Corrected everywhere they appear: the 180 s page-mux wall (six documents), the single generation
  string (four), what `card_degraded` excludes (four), the smoke list's size (seventeen checks across
  sixteen platforms, one excused, not sixteen across fifteen with two excused), and every
  `src/worker.ts:NNNN` citation in `docs/METRICS.md` and `docs/CREDENTIALS.md`, which this release
  moved by 460 lines. Those now name the function instead, the way `docs/API.md` already did.
- **`src/fetchretry.ts` was inviting the change its own neighbour forbids.** Its docstring credited
  "a SECOND attempt" with lifting YouTube first-paste success from 0/14 to 9/10. That was persistence
  plus the activity route's later call, and the same commit measured a second immediate ask as a
  no-op. As written it argued for wiring `askTwice` into Innertube, 200 lines from the NO-RETRY
  comment that refuses it.
- **`HANDOFF-youtube.md` is frozen into `docs/research/2026-08-23-youtube-mux-ceilings-and-bytes.md`**
  and gone from the repository root, where it was the first file an agent read. It was a handoff to a
  tree that stopped existing on 2026-08-24, when both PRs it was waiting on merged. Three of its
  claims had gone false, and all three were load-bearing. "A first paste shows a thumbnail by design"
  is what this release reverses. Its next step was a PO-token provider that a production probe closed
  on 2026-08-28. Its ~267 KB/s was measured on the quarter-core container against yt-dlp 2026.7.4.
  It keeps a dated header separating the reasoning, which holds, from the numbers, which do not, and
  is now frozen at its measurement date like the six other notes beside it.

### Notes
- `package-lock.json` was still on 1.10.1 at the 1.11.0 tag. npm writes the version in two places
  there and the cut moved neither, which nothing noticed because nothing reads it. This release
  corrects it. Both copies, `package.json`, `CLAUDE.md` and the badge in `public/index.html` now say
  1.12.0, and two tests hold them there: `test/version-consistency.test.mjs` pins the lockfile's two
  copies, the package name, `CLAUDE.md`'s version line and the existence of a dated changelog
  heading, and `test/landing-convert.test.mjs` pins the badge. This sentence previously said only the
  badge was guarded. That was true when it was written at the release commit, and it was falsified an
  hour later by the merge that folded PR #72 in, which imported the very test the sentence denied.
  When a union merge brings in a test, the sentences asserting what is untested need another pass.
- **A minor rather than a patch.** The live-stream guard, the 🔴 note, the three activity-document
  budgets and `MUX_PAGE_TIMEOUT` change what a reader sees on a card, and `META_GENERATION` is new
  public surface for anyone self-hosting. It is not a major: no route, no field and no response shape
  changed, and every client written against 1.11.0 still parses 1.12.0.

---

## [1.11.1] - 2026-08-28

**Upgrading:** self-hosters on 1.11.0 run a full `wrangler deploy` to replace a container image that answered every request with 501. The `g13` generation bump in the code retires the old instances.

### Fixed
- **The 1.11.0 container answered every request with `501 Unsupported method`, and every mux on every
  platform broke together.** The patch that added the `/_clients` probe anchored on a class statement
  that does not exist in this file, took its fallback anchor, and spliced the module-level probe
  helpers into the middle of `Handler`'s body. A Python class ends at the first unindented line, so
  `do_GET` and `do_POST` stopped being methods and `BaseHTTPRequestHandler`'s own base implementation
  answered instead, with a 501 for every verb. The helpers now sit above the class, and the patch
  script that placed them verifies with `ast` rather than with a string anchor.
- **The repair was live for ten minutes before production noticed it.** Container image 120 was
  correct and deployed, but seven pooled instances kept serving the broken image. An instance runs
  the image it booted with until it idles out, `sleepAfter` is 5m, and *any* request resets that
  timer, so under live traffic the broken instances were kept alive by the very requests they were
  failing. Six minutes of deliberate quiet did not clear it. `RESOLVER_GENERATION` `g12` -> `g13`
  ended it, because that string names the Durable Objects and changing it forces brand-new instances.
  `src/worker.ts` records this as the first time that constant has been spent to end an outage rather
  than to invalidate a wrong record. If it recurs, a shorter `sleepAfter` is a cheaper permanent
  answer than another bump, and `src/container.ts` already argues 3m is available.

### Added
- **Three tests that assert the container's handler shape**, not just its helpers
  (`container/test_server.py`). `do_GET` and `do_POST` must be attributes of `Handler`, and the probe
  helpers must be module-level. Nothing in 1448 Worker tests or 31 container tests could see this
  defect: the container suite calls the pure helpers, which were all fine, and the Worker suite stubs
  the container away entirely.

### Known gap
- **`/_smoke` stayed 17/17 green throughout a total container outage.** Most of its checks never reach
  the container, and YouTube metadata now comes from Innertube rather than from `yt-dlp`, so the one
  platform most likely to expose a dead container stopped depending on it. The breakage detector this
  project added *because* Facebook was once broken for a week could not see a worse break than that
  one. Nothing yet drives the container's HTTP surface end to end from the smoke path. It is
  documented rather than fixed, because the fix is a design decision about what `/_smoke` is for.

---

## [1.11.0] - 2026-08-28

**Upgrading:** self-hosters set `OWN_HOSTS` to every domain they serve from and add the `MUX_RUNNER` Durable Object binding so long muxes finish. Run a full `wrangler deploy` so the container rebuilds.

### Added
- **Every platform asks twice when the first answer carries no verdict** (`src/fetchretry.ts`). Every
  fetcher here asked its upstream exactly once, and Discord stores the embed it built inside the
  message and never re-unfurls a link it has already drawn. One refused request therefore left a
  permanently bad card for everyone who ever scrolled past that message. Reported 2026-08-28 on a
  public Twitter video post that a self-hosted rival rendered correctly minutes apart. Measured the
  same day, both of our Twitter paths answer that id perfectly from residential egress, so the card
  was lost because Cloudflare's egress was refused once.
  Only a refused request is retried (408/425/429/5xx, or a thrown fetch). A parsed body is a verdict
  and is believed on the first ask, which keeps the cost bounded: a nonexistent Twitter id answers
  HTTP 200 with a parseable tombstone, so dead links still cost exactly one request. The retry covers
  24 call sites across 15 fetchers, and a source-derived test requires every `await fetch(` under
  `src/platforms` to be routed through it or carry a `NO-RETRY` comment saying why not.
- **`/_clients` reports which YouTube player client actually serves bytes from production
  egress.** Three YouTube fixes had shipped on residential evidence and done nothing, because the
  failure that reaches readers happens only on Cloudflare's egress. `/_clients` runs the comparison
  inside the container, on that egress, and checks for bytes rather than a format list: each client
  extracts, then the chosen format url is range-fetched, so a client that lists formats and is then
  refused by googlevideo reports `gvs: "http-403"` instead of looking healthy. On the first run
  `android_vr` did exactly that, which also contradicts yt-dlp's own current PO Token table.
  Like `/_smoke`, it takes no input: the video id and the client list are constants in
  `container/server.py`. It rides the existing authenticated `/resolve`, so it opens no new container
  surface, and its range fetch goes through the same `_safe_url` SSRF gate.

### Changed
- **The container runs on `standard-2` (1 vCPU) instead of `basic` (1/4 vCPU).** The production
  `yt-dlp -J` extract had been recorded at 15.9s "from Cloudflare egress" for weeks and read as
  YouTube throttling, but the cause was our own CPU. Measured on one connection with only
  `--cpus`/`--memory` varying, median of 3 across two ids, extraction only: basic 14.1/16.9s,
  standard-1 9.1/9.3s, standard-2 5.7/5.7s, standard-4 5.4/5.4s. The production figure matches
  `basic` almost exactly, and this was measured residentially, with no gate involved.
  The upgrade stops at standard-2: the gain flattens at 1 vCPU because the work is single-threaded,
  and the same flat top shows in two pure-CPU controls. Memory and disk bill on provisioned size for
  the whole time an instance is alive, including `sleepAfter` idle, so this is a real cost increase,
  and `sleepAfter` is the setting to turn if the bill reads high.
- **yt-dlp 2026.7.4 -> 2026.8.19**, which repairs the default-client 403. With both images side by
  side, on the same video in the same minute, 2026.7.4's default clients returned 0 bytes and HTTP
  403, and 2026.8.19's returned 11,829,048. The `YT_PLAYER_CLIENTS` override is kept anyway, on
  purpose: it still buys the full format ladder (19-23 formats against one), and removing it needs
  its own production measurement rather than riding along with a version bump.
  The weekly freshness job was working: on 2026-08-24 it detected the release, pushed a branch,
  could not open a PR because the repository setting forbade it, and raised an issue as designed.
- **The converter preview watches a mux to the end, and says when it lands.** It used to poll ten
  times at 2.5s and stop after 25 seconds, which is 1.7% of `MUX_TOTAL_HORIZON_MS`. Then it went
  quiet and never confirmed the video arrived, so a reader who waited saw "still preparing"
  indefinitely, even when the mux finished seconds later. The window now covers the whole first
  attempt, backing off from 2.5s to 10s and stopping at 140s. The page states completion in words,
  and when it gives up it says so instead of looking like the work stopped. The two window constants
  mirror `src/muxpolicy.ts`, and a test fails when they drift, because the page ships with no build
  step and cannot import them.

### Fixed
- The format selector's measurement was one video presented as a general result. Re-measured across
  27 videos: -30.6% on 10-25 min and -30.8% on 2-10 min, but +26-43% on short 202x360 clips. The
  in-code comment had said 38%, from a single sample.


### Security
- **An SSRF address guard in the Worker half** (`src/netguard.ts`), ported from the one
  `container/server.py` has always had. The fediverse routes take an instance hostname from the URL
  path and make it the origin of a fetch. On Cloudflare the surrounding clauses limit the worst case
  to a blind GET, but off Cloudflare that same GET reaches `127.0.0.1`, the LAN and the cloud
  metadata endpoint on `169.254.169.254`. The guard parses a host to bytes and range-checks them, so
  `127.0.0.1`, `127.1`, `2130706433`, `0177.0.0.1`, `::ffff:127.0.0.1`, `::ffff:7f00:1`,
  `64:ff9b::7f00:1` and `2002:7f00:1::` all get one verdict. A prefix blocklist on the text form
  passes six of those eight.
  `env.RESOLVE_HOST` is the DNS seam a self-hosted runtime plugs a resolver into. On Cloudflare there
  is none, so the literal check is the whole guard, and that is stated outright rather than implied.
- **Fediverse LAN names are refused.** `FEDI_HOST` rejects the bare label `localhost` and admits
  `api.localhost`, `printer.local`, `db.internal` and `host.home.arpa`, which was found by running the
  regex rather than by reading a comment that claimed otherwise. Admitting them is academic on
  Cloudflare, where they resolve to nothing, and reaches the machine next door on a self-hosted box.
- **`OWN_HOSTS` is configurable** (`env.OWN_HOSTS`), so a self-hoster can declare the domains their
  instance is served from. That list is the guard that stops the service being induced to fetch
  itself. The value is added to the built-in list and never substituted for it, so every way of
  getting it wrong is "too strict", never "too open".

### Fixed
- **Every YouTube card said "1 January 1970" with no description, for nine days.** Fixed by taking
  the date from YouTube's own player API instead of from a subprocess
  (`src/platforms/youtube/innertube.ts`, `src/platforms/youtube/fetch.ts`).
  The date, description and counts all came from one `yt-dlp -J` extract inside the media container,
  and that extract never finished for a caller still listening. Measured 2026-08-25: the R2 meta
  record exists under generations `g8` and `g10` and under neither `g11` nor `g12` for any id
  checked, so nothing had been written since about 2026-08-18. `wrangler tail` showed every
  request-scoped `MediaResolver` invocation ending `canceled` at 1.3 to 1.8s, which is the render's
  own budget rather than a platform fault. Discord caches an embed permanently in the message it was
  pasted into (jhgg, discord-api-docs#1663), so a card cannot wait seconds for a date: the first
  paste is the only paste.
  `POST youtubei/v1/player` is the endpoint youtube.com's own web player calls. Measured 2026-08-27
  with no cookies, API key, PO token, player JS or Deno, it answered in 0.14 to 0.37s with a ~10KB
  response carrying the publish date, description, duration, view count and age status.
  `Date.parse('2009-10-24T23:57:33-07:00')/1000` is 1256453853. That is byte-identical to the
  `timestamp` in this bucket's surviving `g10` record for `dQw4w9WgXcQ` and to what `yt-dlp -J`
  returns. Three independent derivations agree on one value, and that agreement is the case for
  replacing a 15.9s container call with a 0.2s fetch.
  The change is strictly additive. `fetchInnertube` is total and answers null on a throw, a timeout,
  a non-2xx or an unusable body, and every field it supplies is optional on both arms of
  `YouTubeFetch`. If the endpoint changes, or is refused from Cloudflare's egress (which could not be
  measured before shipping, because Access fronts the preview hosts and `npm run deploy` refuses on
  purpose), the card is exactly the card that shipped before it. `yt_innertube_ok` /
  `yt_innertube_fail` report which of the two we got within an hour of the merge, with nothing at
  stake.
  The age gate now also resolves with zero container calls (`LOGIN_REQUIRED` + "Sign in to confirm
  your age" reproduces `age_limit: 18` exactly; `isFamilySafe` is *not* the discriminator, and keying
  on it would mislabel ordinary videos). And the duration now arrives on a cold paste, which makes
  `settleMux`'s over-ceiling refusal reachable on this platform for the first time: it reads
  `m.duration`, and the only duration used to live in the record that was never written.
  The metadata is harvested from a response YouTube reports as `playabilityStatus: UNPLAYABLE`, in
  which `videoDetails` and `microformat` are populated anyway. That is the one fragile thing here. It
  is documented at the top of `innertube.ts`, and a test asserts it explicitly, so its removal will
  fail loudly too.
  `ytDescription` moved to `src/platforms/youtube/description.ts`, because two sources for one stored
  field must not clamp differently. Same precedent as `platforms/uploaddate.ts`.
- **Bluesky and Reddit videos had no durable mux path at all**, and the `MUX_RUNNER` alarm did not fix
  that, because it never reached them (`src/worker.ts`, `src/muxpolicy.ts`, `src/muxrunner.ts`).
  `settleMux` returned before its arming loop for any post whose remux carries no `page`, and
  `prewarmable()` answers `null` for `bs`/`rd`. That left the two platforms whose video is an
  ordinary CDN HLS manifest with exactly one dispatcher: `serveMuxed`, running inside Discord's
  media-proxy request and taking no `ExecutionContext`. When that request was cancelled, the
  container deleted its temp file in a `finally` and zero bytes reached R2, so the next paste started
  again from nothing, forever.
  `scheduleMux` had been *built* for this case (its own comment reasons about "a source with no page
  (Bluesky, Reddit)"), but no caller ever handed it one, so that branch shipped dead. Both
  dispatchers now arm: `settleMux` arms a page-less entry and returns it untouched (waiting on it
  would start degrading cards that render fine today), and `/_media/` arms before its own await.
  These sources also need their own first-attempt delay, as a second constant rather than a tweak to
  the 35s one. 35s is derived from `waitUntil` being cancelled at 30s, which is only true of a
  `{page}` source. A `{video}` attempt is ceilinged by the container's `_mux_tracks` wall of
  `PROC_TIMEOUT` (120s) instead, so firing at 35s would wake the alarm mid-pull, in a DO isolate
  where `muxInflight` cannot dedupe and the R2 head still misses. The result would be two concurrent
  `ffmpeg` pulls of one video on one pooled instance, the double-mux the 35s comment warns about.
  `firstMuxDelayMs` now holds both derivations, and `MUX_FIRST_ATTEMPT_TRACKS_MS` is 140s.
  The test that should have caught this read `if (jobs.length) assert.deepEqual(...)`, an assertion
  that passes when the feature is entirely absent, as it was. The assertion is unconditional now.
- **A `bytes=-N` range returned the first N+1 bytes** (`src/worker.ts`, `r2Range`). The range regex
  accepts an empty first group, so a suffix range parsed as `start=0, end=N`, and the route answered
  a confident `206` labelled `bytes 0-N` containing the wrong bytes. A 416 would have been noticed,
  but a player would believe this answer. `bytes=-0` is now a 416 and an oversized suffix clamps to
  the whole representation, both without a special case: the existing guard already got them right
  once the arithmetic did. Discord's proxy has not been observed sending a suffix range, which is why
  the bug survived, but an ordinary MP4 player looking for a `moov` atom at the tail sends exactly
  that.
- **A long video can now actually finish muxing.** Reported as "a 10-minute video took nearly ten
  minutes to warm", and the cause was ours, not YouTube's. Every mux was dispatched through
  `ctx.waitUntil` (`settleMux`, the prewarm, and the site's own warm button `/_prep`), and Cloudflare
  documents that as a hard 30-second ceiling, shared across every `waitUntil` in the same request:
  *"If any Promises have not settled after 30 seconds, they are canceled."* So the container's own
  180s wall (`PROC_TIMEOUT + 60`) and the 1500s of video the duration filter admits were both
  unreachable. Of the three ceilings only the smallest was ever real, while `settleMux`'s comment
  claimed the opposite, that the work "runs to completion regardless of who wins this race".
  A cancelled attempt also left nothing behind: the container buffers the whole file before sending
  a byte, writes to a fresh `mkstemp` with `--force-overwrites`, and deletes it in a `finally`, so
  there is no partial R2 object and no resumable `.part`. `/_prep` returns in 23 ms and then gets
  exactly 30 seconds, so re-pressing it was a lottery that discarded 100% of its bytes on every
  losing roll, and that lottery is where the ten minutes went.
  The mux now also goes to a Durable Object alarm (`src/muxrunner.ts`, `MUX_RUNNER`), whose handler
  gets 15 minutes, the same budget as a cron trigger or a queue consumer. It fires at 35s, deliberately
  after the inline attempt is dead: a mux that finished inline has already written to R2, so the
  alarm's first act is an R2 head check that hits and does no container work at all. Firing sooner
  would race a live attempt and mux one video twice on one pooled instance, which is the failure
  `muxOnce` exists to prevent. Two bounded retries follow (+2 min, +20 min, ~22 minutes total), so a
  reader pastes once instead of re-pressing. Retrying forever would turn one permanently gated video
  into a scheduled drain on four container slots shared by every platform.
  The alarm is addressed by the mux key, so it is also the first global dedupe this path has had;
  `muxOnce` is isolate-local and always said so. `MUX_RUNNER` is optional like `MEDIA_RESOLVER`: with
  no binding, behaviour is exactly what shipped before.
  Measured while diagnosing, with the pinned yt-dlp 2026.7.4 and the production argv: a 625 s YouTube
  video selects format 18 as a single progressive `https` stream of 32,347,090 bytes. With no
  fragments to fetch, `--concurrent-fragments 4` is inert on YouTube, so the one flag aimed at
  long-video latency does nothing on the platform that needs it most. The same 360p is also
  available as a DASH pair at 19.2 MiB, 38% fewer bytes, which under a throughput throttle is 38%
  less download. The `--concurrent-fragments` finding is recorded only, so nobody re-derives it. The
  DASH pair is now the selector's first arm (see the `YT_FORMAT_SELECTOR` entry under Changed).

### Changed
- **YouTube muxes 38% fewer bytes for the same picture** (`container/server.py`,
  `YT_FORMAT_SELECTOR`). The selector's first arm is now the `134+140` DASH pair. It is the same
  640x360 as format 18. The difference is the H.264 profile: 18 is `avc1.42001E` (Baseline, as it
  has always been, because it exists for players that predate everything else) and 134 is
  `avc1.4d401e` (Main, with CABAC and B-frames). Re-measured 2026-08-24 across 27 real videos from
  nine channels, because the original justification rested on a single long landscape video and
  overstated the gain. The win is not uniform. The pair is smaller on 6/7 videos in the 10-25 minute
  band (-30.6% aggregate) and 5/7 in the 2-10 minute band (-30.8%), but short 202x360 news clips run
  +26% to +43%, and those are 1-4 MB files that finish in a second at any bitrate. One long
  regression was measured (`J1WoNuemKOg`, 1365s, +8.4%). Cloudflare's egress measured ~267 KB/s
  against YouTube, and bytes are the only half of that throughput we control, so ~31% off a 10-25
  minute video is the largest gain available short of a PO-token provider. It multiplies the effect
  of the alarm and does not replace it. Do **not** condition the arm on duration to claw back the
  short-clip regression: `_mux_page` does not know the duration before it extracts. If per-video
  optimality is ever wanted, the correct form is a size-aware sort (`-S "res:360,+size"`), which
  would change selection on all ten platforms and needs its own measurement.
  Verified live in production on 2026-08-24 on `wmaB6rEQVRM`: prod served 1,483,540 bytes, where
  format 18 is 1,153,011 and the pair is 1,472,505.
  Deliberately **not** done: hoisting `bv*` selects AV1 at 720p and costs ~29% *more*, and adding
  `height<=?360` breaks portrait video, where 360 is the width (see the 81s case above). The itag
  literal falls through on every other platform because 134/140 do not exist there. That is a
  measured fact rather than a structural guarantee, since Imgur emits `format_id '0'`. R2 keys carry
  no format (`mux/{refKey}/{index}`), so already-cached objects keep the old bytes, and this applies
  only to new muxes.
- **The degraded card is counted** (`card_degraded`, `src/analytics.ts`, `docs/METRICS.md`). The one
  outcome a reader actually sees, the player swapped for a still, was recorded nowhere, and the
  render that produced it went on to fire `ok`. So the dataset reported the exact first-paste failure
  this workstream exists to fix as a success, twice. `mux_ok` cannot stand in for it either: a mux
  that finishes at T+40s is a `mux_ok` *and* a frozen card, because Discord caches an embed
  permanently in the message it was pasted into. `card_degraded / ok` on `blob3='discord'` is the
  first-paste failure rate, and it is the number that will say whether the alarm moved anything. It
  ships alongside the alarm rather than after it, so that there is a "before" to compare against.
  The counter is named `card_degraded` and not `mux_degraded` because `MuxOutcome` is derived from
  the `mux_` prefix. That name would have joined the mux domain while being emitted through plain
  `count()`, leaving a real `blob3` where `METRICS.md` promises `none`, an unset `double2` where it
  promises elapsed ms, and the operator's `LIKE 'mux\_%'` average poisoned without any error. The type
  system would not have caught it. The over-ceiling rewrite is excluded on purpose: it never calls
  the container and can never succeed, so counting it would put a permanent floor under the ratio.
- **An over-ceiling YouTube video is no longer dispatched to be refused** (`src/worker.ts`,
  `src/platforms/youtube/normalize.ts`). `settleMux` has always refused to mux a video past
  `MUX_MAX_SECONDS`, reading `m.duration` off the remux entry, but on YouTube that arm was dead code,
  because `normalizeYouTube` hardcodes `remux: { page }` and carried no duration. Every over-ceiling
  video was dispatched to be told what the 30-day meta record already knew. With the alarm landed,
  that is three container calls across a 22-minute horizon, out of a pool of four slots shared by ten
  platforms, for an answer that is final. `withMuxDuration` stamps the warm duration onto the entry.
  It was split out of `withLengthNote`, which also prepends a note that `withDescription` would then
  refuse to overwrite, so baking it in at fetch time would have blanked the description on every
  long card. The card is byte-identical: same still, same "🎬 Too long to play here". What changes is
  that the container slots are saved, and `/_card`'s `muxing` flips from true to false, so the fixer
  page stops spinning for 25 seconds about a video it is calling too long to play at the same time.
  It does nothing on a cold first paste, since `warm` is a cache-only read. The duration now also
  carries an upper sanity bound (24h), because a field that used to decide one sentence on a card now
  decides whether a player exists, and that verdict is response-cached.
- **Mux outcomes are counted, with their duration** (`src/analytics.ts`, `src/worker.ts`,
  `docs/METRICS.md`). The video half of this service had no telemetry at all. Our own 180s timeout
  (504), YouTube's gate (502 `"mux failed"`), an empty result (502, *same status*), a cold container
  (503) and a refused store all reached the reader as one bodiless `503 no-store` and left one
  unstored `console.error` behind. `ensureMuxed` read the container's status and then cancelled its
  error body unread, throwing away the one existing account of what went wrong. Eight `mux_*`
  outcomes now separate them (`mux_timeout` is ours, `mux_gate` is theirs), and `double2` carries
  elapsed milliseconds. The incident had no answer for that field, since nothing recorded how long a
  mux took even when it succeeded. No url ever reaches a counter: the outcome is a fixed enum chosen
  from a closed allowlist of the container's own error strings, never its stderr.
- **A cold Dailymotion, Streamable or Imgur card no longer extracts the same video twice**
  (`container/server.py`, `src/worker.ts`, `RESOLVER_GENERATION` → `g12`). The card's metadata call
  and the video mux were two independent `yt-dlp` runs over the same page, and the metadata run
  already had the answer. It now asks with the same `-f` selector the mux uses, hoisted to
  `YT_FORMAT_SELECTOR` so one rule cannot be written two ways, and reports the format urls it picked
  as `mux_video` / `mux_audio`. The mux hands those straight to `ffmpeg`. Measured 2026-08-22 on
  YouTube, which is the worst case: extraction is ~5.0s of player-API round trips plus a Deno JS
  challenge, against a 1.8s download of the same 10 MB.
  The shortcut is declined rather than risked wherever `ffmpeg` could not enforce a ceiling `yt-dlp`
  would have: a livestream, a duration over `MAX_SECONDS`, and an unknown duration, which is stricter
  than the `duration<?N` filter it mirrors. (`yt-dlp` still stops such a download on
  `--max-filesize`. `ffmpeg` reading a url has no equivalent stop, and a livestream would run until
  `PROC_TIMEOUT` burned a container slot.)
  A resolved format url is bound to the egress IP that resolved it and dies in hours, so it travels
  beside the cached metadata record and never inside it. That record is read back for 30 minutes on
  Streamable and 24 hours on Dailymotion and Imgur, so a warm record carries no shortcut and muxes
  from the page. This is a cold-path optimisation by design. The mux also falls back to the page
  whenever the tracks fail, so a url that goes stale between the two calls gives a slower card rather
  than no video at all.
  YouTube itself gets nothing from this: its cold card (1.70s) answers before the container is ever
  asked, so it was already paying for one extraction, not two.
- **yt-dlp is pinned exactly, and a weekly job checks for a newer stable release**
  (`container/Dockerfile`, `.github/workflows/ytdlp-freshness.yml`). Stable releases only, by
  decision: one binary here serves Dailymotion, Streamable, Imgur, Facebook, TikTok and YouTube, so
  an untested build degrades all of them at once. Expect most Mondays to be quiet, because stable
  ships sparsely (2026 gave five releases, with an eleven-week gap between March and June), and a
  quiet Monday means the job is working. With it, a release is picked up within a week instead of
  never. A test refuses a pre-release pin, because when the missing-player YouTube failure (under
  Fixed) was first triaged, the only known remedy looked nightly-only, which made nightlies tempting
  to slip in. The fix that landed, naming the player clients in `container/server.py`, needs no
  nightly. The previous pin read `>=2025.1.1`, which looks like "always current" and guarantees the
  opposite: a floor is resolved once, when the layer is first built, and Docker reuses that layer
  forever after because the instruction text never changes. The running version froze on the day the
  image was first built, and nothing recorded which version that was. Dependabot did not cover it and
  could not, since it watches `npm` and `github-actions`, and no ecosystem parses a pip package named
  inside a `RUN pip install` line. Rewriting the pin is what invalidates the cached layer, so the
  exact version is the update mechanism itself, not paperwork around it. Four tests now hold the pin
  exact, keep the `[default,curl-cffi]` extras through any bump, check that the workflow's
  extraction still matches the line it edits, and refuse a deploy step in that job.
  *(Corrected 2026-08-29: the layer-caching mechanism in this entry is wrong. Every merge builds the
  image from scratch in a Workers Builds runner off a fresh clone, so a floor would float rather than
  freeze. The conclusion, pin exactly, survives, for reproducibility and a one-line revert. See the
  Dockerfile and the Documentation section of 1.12.0.)*
- **The media container now sleeps after 5 minutes idle instead of 10.** Measured from the bill:
  3.24M instance-seconds awake against 42.9k vCPU-seconds of work, a 5.3% duty cycle, so 94.7% of
  what was billed was an instance with nothing to do. With one dispatch every ~4.3 minutes per pool
  slot, a ten-minute idle timer could never fire, and the four slots stayed up ~43 hours a day
  between them. Those seconds bill three times (container memory, container disk, and Durable
  Objects compute duration, because a Container is a Durable Object underneath), which came to
  $21.23 of a $21.63 cycle against $0.41 of actual work. This change is about instance duration, not
  the instance count the 2026-07-24 pooling fix was about: slots return to the pool sooner, so
  exhaustion gets strictly less likely. The cost is more cold boots, concentrated in the quiet hours
  where the long gaps are.

### Fixed
- **Every new YouTube video was a card with no player.** yt-dlp 2026.7.4 defaults to the player
  clients `android_vr, web_safari`, and YouTube began enforcing GVS PO tokens on `android_vr` roughly
  two weeks after that release shipped, so googlevideo answered the format urls it handed back with
  HTTP 403. Metadata was untouched, because it comes from the Innertube `player` endpoint, which
  needs no token, and that is how the defect hid for weeks: the card had the right title, channel,
  upload date, and view and like counts, and no video. `container/server.py` now names the clients
  instead of leaving them to yt-dlp: `player_client=web_embedded,tv_simply,mweb`. `web_embedded`
  leads because it is the only working client that keeps the full format ladder (19-23 formats, the
  same count the old default returned), while `tv_simply` and `mweb` expose exactly one each and
  follow as fallbacks. The list replaces yt-dlp's default instead of extending it, so `default` or
  `android_vr` appearing anywhere in it would re-break this while looking like hardening. Both are
  refused by name, and a test enforces that. `--extractor-args` is keyed by extractor and this one is scoped `youtube:`,
  so Dailymotion, Streamable, Imgur and Facebook go down untouched paths.
- **The YouTube fix was verified on Cloudflare egress after it shipped.** The change could not make
  that measurement beforehand, and it merged saying so. Container image 109 to 110: the same video
  that returned HTTP 503 and 0 bytes on 109 returned HTTP 200 and 12,714,536 bytes of `video/mp4` on
  110, and two further never-muxed ids returned 3,862,327 and 32,347,122 bytes, each with `ftypmp42`
  at the head and `og:video` on the card. The stable channel is enough, and the nightly question does
  not need reopening.

  Two things cost most of a night during this verification. A `container/` change does not take
  effect until the image is rebuilt, and only `wrangler deploy` rebuilds it. Promoting a branch
  version to production ran the new Worker against a two-day-old container and looked exactly like
  the fix failing, so confirm `wrangler containers info` reports a new image digest before believing
  any result. The first request after a container deploy can also 503 on a cold start: one id did
  exactly that, then returned 32 MB on retry. Retry once before calling a mux failure.
- **An Imgur gallery could render a complete card for somebody else's photo.** Measured end to end
  on 2026-08-16, `/im/gallery/joNxn`, `/im/gallery/sh0Z6` and `/im/gallery/UwEpm` each returned a
  validating HTTP 200 card for an unrelated image. Imgur's album and legacy-image namespaces share
  ids (`aZVXS` names both a 2013 seven-image album and an unrelated 300x415 jpeg), and the endpoint
  walk advanced on any miss, so an album that answered 200 but empty fell through to whatever the
  other namespace had under that id. Nothing reported it: the card had a picture, a byline and a
  link, and every field validated. The walk now advances only on a clean 404, the one answer that
  means "no object of this kind carries that id". An empty album, a throttle, a 5xx and an
  unparseable 200 all stop and render the neutral "couldn't load" card instead. A 404 still
  advances, because `ck58rrX` and `E7HlM3Q` are real gallery posts that only the `media` leg can
  answer. The walk depends on that leg, and the tests now say so.
- **Imgur's own url shape rendered "Not found".** `imgur.com/gallery/{seo_title}-{id}`, the url that
  the share button, the address bar and our own converter page all produce, was matched against the
  5-7 character id regex as a whole path segment, so it never routed, and a live 7-image album
  unfurled as a failure card. The id is the last `-` component, confirmed against
  `post/v1/albums/{id}`'s own `seo_title` field rather than inferred from a hyphen count. Both
  `/gallery/` and `/a/` take it, and the slug is dropped rather than carried, so the two spellings
  share one cache entry and `IM_ID` stays as tight as it was. The bare form still resolves, which is
  why every fixture here has one and why the suite stayed green while the shape people actually paste
  was broken. `/t/{topic}/{slug}-{id}` remains unrouted.
- **The Twitter guest token is reused off Cloudflare too.** The activation was cached with
  `cf: { cacheEverything, cacheTtl }`, a Cloudflare-only fetch option that is silently ignored
  elsewhere, so a self-hosted instance minted a fresh guest token on every cold card. A process-local
  memo with a shared in-flight promise now collapses that to one activation per two hours, and a
  concurrent burst on one tweet to a single activation. Failed and thrown activations are not
  memoized, so one 503 cannot kill the guest path until the TTL lapses.
- **The mux buffering fallback is bounded.** Without `FixedLengthStream` (that is, anywhere but
  Workers) every muxed video was read whole into memory. The container's own ceiling is a 375 MB
  output with four pool slots, so the real bound was ~1.5 GB resident. The fallback now streams into
  a store that implements the new optional `MEDIA_CACHE.putStream`, or else buffers under
  `MUX_BUFFER_MAX` (64 MB default, env-overridable), or else refuses to store and degrades that view
  to the cover still.

### Documentation
- The `CacheLike` seam a self-hoster implements is now a written contract: honour
  `cache-control: max-age`, hand back a readable body, be shared across processes, never reject, and
  key on the exact string. A test fails if the worker starts calling a third method.
- `docs/SELF-HOSTING.md` was rewritten around what landed, with the stale `src/` line citations
  corrected (several predated this change) and the suite re-measured: 1343 tests, 0 failures,
  30.6-34.7 s on a residential macOS laptop, Node v26.5.0.

---

## [1.10.1] - 2026-08-14

**Upgrading:** nothing to do.

### Changed
- Every word a reader sees was rewritten to drop the tells of machine-written
  prose: em and en dashes, curly quotes, boldface applied out of habit, and
  headings in Title Case. This covers the converter page's on-screen copy and
  its card metadata, the README, `CLAUDE.md`, `NOTICE.md`, the container README,
  all five `docs/` files, the published OpenAPI document, and the contributor
  docs, issue templates and both social-preview cards.
- Three rendered card notes lost their em dash, because they are copy rather
  than comments: the YouTube length note, the YouTube age note and the PeerTube
  live note. Each is pinned by a test that matches on a prefix, so the wording
  ahead of the dash is unchanged.
- The 27 changelog version headings now use the hyphen form Keep a Changelog
  specifies rather than an em dash, numeric ranges use a hyphen or the word
  "to", and the `METRICS.md` "Read against" column says `nothing` where it used
  a bare em dash to mean it.

Untouched on purpose: the curly quotes in the character class at
`src/translate.ts:315`, which strip a model's surrounding quotes off a
translation and are a matcher rather than copy; the em dash in the translation
prompt below it, since editing a prompt is a behaviour change; and every
source-code comment, which is an engineering record.

## [1.10.0] - 2026-08-12

**Upgrading:** API consumers who handle TikTok share codes should recheck `/_api/v1` answers: walled posts no longer say `not_a_post`, deleted ones give `fetch_fail` with a platform, unclaimed ones `ambiguous`.

### Added
- **A published OpenAPI spec.** `public/openapi.json` (OpenAPI 3.1), served at `/openapi.json`, with a
  derive-and-compare drift test that checks it against the code that answers rather than against the
  prose. A spec was the most conspicuous remaining gap against the rival embed fixers.
- **Bluesky profile embeds.** `/profile/{handle}` renders an account card: display name, bio, avatar,
  follower/following/post counts and the join month. It covers one platform on purpose. Measured from
  Cloudflare egress, x.com and tiktok.com already hand a crawler a complete profile card, so a route
  for them would duplicate what Discord draws, and instagram.com is walled from this egress entirely
  (HTTP 429, zero bytes, against a same-minute post-page control at 254 KB). Bare `/{handle}` and
  `/@{handle}` stay choosers, because a handle names an account on two sites at once.
- **An outage detector.** A half-hourly cron renders one known post per platform through this worker's
  own handler and counts whether a real card came back. It checks the content of the card, because
  every interesting failure here answers HTTP 200. `/_smoke` runs the same checks on demand. It was
  added because Facebook embeds were broken for up to a week, and the breakage was found only when
  the owner pasted a link.

### Fixed
- **A walled TikTok share code was published as `not_a_post`**, meaning "that url resolves to something
  other than a post", about a post that demonstrably exists. That happened on both `/_api/v1` and the
  converter preview, while Discord drew the correct 🔒/🔞 card. The two related answers were fixed in
  the same pass: a deleted post now answers `fetch_fail` with the platform it proved rather than
  `platform: null`, and a code TikTok does not claim answers `ambiguous` with the same chooser the
  render arm offers.
- **Facebook post coverage**, measured across 35 real urls and repaired where the count was hiding
  wrong cards rather than absent ones. See "Facebook post coverage, measured rather than assumed"
  below.
- An uncaught **HTTP 500** on `/lm`, `/ms` and `/pt`, found by the router differential run over
  1,115,451 paths while proving the profile route shadows nothing.

### Facebook coverage, and the rest of this release

### Facebook post coverage, measured rather than assumed

The whole platform was sampled from Cloudflare egress on 2026-08-12: 35 real public post urls across
seven pages, four url shapes and at least twelve years of post ages, read through
`wrangler dev --remote`. The og: page surface answers 17 of the 35, the embed plugin answers 33, and
neither covers the platform alone. The plugin carries every `/photo/?fbid=` url, which the page
surface meets with a 438 KB login wall, and the page surface carries the two posts Meta refuses to
embed. Every url, both readings and the reproduction command are in
`docs/research/2026-08-12-facebook-post-coverage-from-cloudflare-egress.md`.

#### Fixed
- A post with a caption and no picture drew the failure card on both surfaces at once. The reported
  url is `/NASA/posts/1304655294363177`, a live public NASA post: its page carries `og:title` and
  `og:description` and no `og:image`, and Meta's plugin answers "This Facebook post is no longer
  available" for it. `facebookCaptionCard` reads that page for its words, runs after the plugin so it
  can never take a picture card away from one, and is counted as `caption_recovered`. It can answer
  two of the 35 urls in the sample, and it runs on one of them, because the plugin answers the other
  first.
- A five-photo post rendered one photo. The `<img>` tag bound was sized against the signed CDN query
  at 1400 characters, but what really sets a tag's length is Facebook's auto-generated alt text,
  which transcribes the words inside the picture and is emitted twice. Measured across the 37 photo
  tags in the sample: 531 shortest, 1076 median, 1541 longest.
- A photo whose size is spelled `style="width:364px;height:364px"` rather than in width and height
  attributes shipped at 0x0, which `render/mastodon.ts` turns into an attachment with no
  `meta.original`, a picture Discord has been observed not to draw at all. It affected two of the 37
  tags, both on single-picture posts.
- Every card off the og: page read `Name (@Name)`. `fbAuthor` emptied `handle` only on the packed
  `… | Facebook` title shape, and no og:title in the sample ended that way. On a reel-shaped title it
  doubled a view count and a whole caption with it.

#### Known
- Twelve of the 33 plugin cards carry no picture, because the plugin puts a link share's preview
  image on `external.*.fbcdn.net` and a video post's poster in the `t15.` bucket, while the parser
  accepts only the `t39.30808-6` photo bucket. That is invisible today, because the og: page supplies
  an `og:image` for most of them and runs first. It will show the next time Meta walls that surface,
  as it did for a week in August. The research note
  (`docs/research/2026-08-12-facebook-post-coverage-from-cloudflare-egress.md`) records what a fix
  would take.

---

## [1.9.1] - 2026-08-09

**Upgrading:** nothing to do.

Five merges shipped under 1.9.0 without a bump. Nothing forces one: `landing-convert.test.mjs` pins
the site badge to package.json, so the four places the number lives cannot disagree, but a release
that changes none of them still looks like the last one from the outside. This is a patch release
because none of it is new public surface: the JSON API is unchanged.

Two upstreams changed under the service within eight days, and three of these five merges respond to
those changes, not to anything in the repo.

### Facebook posts stopped rendering, and now read off the embed plugin

#### Fixed
- Every spelling of a post (`/share/p/{code}`, `story.php`, `/{page}/posts/{pfbid}` and
  `/{ownerId}/posts/{id}`) answered the failure card. Meta began requiring a login for the post
  surfaces from datacenter egress: measured 2026-08-08 from Cloudflare, the permalink returns 324,247
  bytes with no og: tags in four different client shapes, and `/share/{code}` and `mbasic` both
  redirect to a login wall. The same urls from a residential IP built the full card, which made it
  look like a code defect.

  `facebookPluginCard` reads the byline, caption, canonical and photos out of `/plugins/post.php`,
  Meta's own embed endpoint, which is not behind that wall. It runs after the og: surface, so a post
  that still renders the richer way keeps its multi-image gallery, and it spends its one request only
  on a path that has already failed. Counted as `plugin_recovered`.

  Coverage is not universal: some fragments do not server-render, and those still land on the failure
  card. `/{page}/photos/{slug}/{id}/` remains unrouted and is unaffected by this.

### TikTok short links on the direct-media host

#### Fixed
- `d.<host>/t/{code}` bounced a person to tiktok.com instead of serving the file, while
  `d.<host>/@user/video/{id}` served it. `renderPostRoute` short-circuits a direct-media origin, and
  its comment claims that covers every route because they all converge there. A shortlink does not
  converge, since a short code caches in its own namespace and renders in its own arm, so the check is
  now repeated there. `prep.test.mjs` had pinned this rule for Reddit share links, which do reach
  `renderPostRoute`, and the TikTok equivalent is now written too.

- The converter page put a share code back into a resolved link. The resolution lived in the result
  field and nowhere else, so switching domain or toggling media-only rebuilt the link from the raw
  input, and `prepped` then refused to resolve it again. This was a privacy regression: the shortlink
  arm resolves the code so that the pasted link does not carry it onward, and someone who swaps the
  domain expects the link to stay sanitised.

### A cold YouTube paste answered a crawler in thirteen seconds

#### Fixed
- YouTube links did not embed until they had been warmed on the converter page. Measured against
  production on four cold videos: the card took 5.14-5.18s and the activity document 8.19-8.29s,
  against a crawler that leaves at 3-4s. Every budget involved had been argued for on its own: the
  head spends `HTML_DEADLINE_MS` on the mux, and the activity route spends `MUX_WAIT_API_MS` on the
  mux, `META_WAIT_API_MS` on the date and a slice on the translation. Each was tuned to make the card
  right on the first paste, and added together they kept the card from appearing at all.

  The wait bought nothing. A warm mux is a 300ms R2 head, and a cold one measured ~5s for a
  60-second Short, so no budget a crawler tolerates was going to catch it. `MUX_WAIT_BOT_MS` (1500)
  now caps the crawler-facing seams. Measured after the change, the card is 0.36-1.84s and the
  activity document 0.23-1.63s. `/_api/v1` and `/_card` keep the long budget: a human is watching a
  spinner there, and that surface is what warms a link deliberately.

  A first paste now shows the thumbnail rather than a player, without counts, and dated the epoch:
  the Mastodon document always emits a `created_at`, so an unknown date renders as 1 January 1970.
  Every later view has all three. Suppressing the field is the real fix, and it is deliberately not
  attempted, because a document missing a required field may be rejected outright, which would
  reintroduce the defect this removes.

### An Instagram reel older than an account's last twelve posts rendered as a still

#### Fixed
- instagram.com/reel/DZxLuleoEoC/ rendered a frozen image while the same reel played on a rival. The
  account feed is the only video recovery this platform has, and it returns twelve posts and ignores
  `count` (measured: `count=50` still answers twelve, with `more_available: true`). Every post older
  than an account's last twelve was unrepairable, and nothing said so.

  The reporter's own observation located it: ten other Instagram videos worked the same day, which
  rules out the account, the format and the egress and leaves age. An earlier reading of this as a
  datacenter block was wrong and was discarded, because a control reel from the same account renders
  video from production. Instagram's `/embed/captioned/` answers `EmbedBrokenMedia` for both that
  control and the reported reel, so the embed is not what separated them.

  The recovery now follows `next_max_id`. Measured from Cloudflare egress, the reel is on page three
  carrying `video_versions` 3, 720x1280 and `like_count` 113,385, so pagination is not gated the way
  the surfaces around it are. The walk stops the moment it finds the post, so a recent post still
  costs one request.

  The walk is bounded by pages and by wall clock, because a page count is not a latency bound: a
  cold crawler card went from 2.57s with no walk to 4.21s with one, and to 3.79s once the clock was
  added. A page is ~0.8s and ~530 KB. An unfurl that answers too late produces no card at all, which
  would be worse than the bug being fixed. On a slow account the walk stops and the answer is page
  one, which is exactly what this path returned before.

  The copyright-recovery path is wired the same way, for the same reason.

### Diagnosis

#### Added
- `translate_pending` counts a translation that loses its deadline race. `translated` and
  `translate_fallback` fire only when one arrives, so the state that makes a post render uncached on
  every unfurl left no trace, and Workers Logs are off on purpose, because they persist the pasted
  url. Read it as a ratio against its siblings; `docs/METRICS.md` carries the query.

- `docs/METRICS.md` gained a runbook for a "no card" report, written after one that self-healed
  before it could be diagnosed. It records the order to check things in, the two mistakes that cost
  an afternoon (comparing posts that differ in more than one variable, and reasoning from a laptop
  about behaviour that depends on the caller), and what cannot be answered after the fact.

- `container/README.md` documents running the resolver outside Cloudflare, verified by running
  `server.py` on a stock interpreter: `/health`, the `X-Resolver-Secret` gate and every SSRF refusal.
  Three traps are recorded with it, including that `--platform linux/amd64` is required on an ARM
  host and that the listener is IPv4-only.

#### Corrected
- `tiktok/normalize.ts` recorded the aweme endpoint as serving datacenter egress 12,550,214 bytes of
  video. Measured 2026-08-09 from Cloudflare, it returns 33,227 bytes of `text/html`, a 404 page at
  HTTP 200, byte-identical across three videos and both user agents, while residential still gets
  the video. Discord's proxy is not Cloudflare and still plays these, so TikTok video is not broken.
  What the measurement rules out is ever proxying or muxing that video through the Worker or the
  container.

---

## [1.9.0] - 2026-08-04

**Upgrading:** self-hosters run a full `wrangler deploy` so the container rebuilds, which the YouTube date fix needs. Filling `IG_ACCOUNTS` or `YT_ACCOUNTS` now works; never use a YouTube Premium account.

This release bundles five pieces of work. Merging them back-to-back would have raced five Workers
Builds deploys against each other, and the older commit can win that race. Only 1.9.0 ever existed
as a version. It is a minor release because the public JSON API is new surface area. Everything else
is a fix or a document.

Two things do not take effect on merge. The YouTube date fix stays inert until the container image is
rebuilt and redeployed. The age-gate pools do nothing until the secrets are filled. This release
fills none of them; filling `IG_ACCOUNTS` or `YT_ACCOUNTS` now takes effect, and `X_ACCOUNTS` still
does not.

### Age-gate account pools: filling one now takes effect

#### Fixed
- Filling an account pool now takes effect. Until now a month-old answer hid it. 1.8.0 bumped
  `RESOLVER_GENERATION` to g10 so no cached gate verdict predated the cookie code. That retired the
  records written before that deploy but none written after it and before an operator fills
  `YT_ACCOUNTS`. Those are g10 records too, from a jar-capable build with no jar to send, and each
  one persisted `age_limit: 18` for 30 days. Since no pool has ever been filled, that covers every
  record.

  Filling the secret wouldn't have healed any of them. The warm record is returned before a container
  call is considered, its validity test ignores `ageLimit`, and re-pasting reads the same record, on
  every colo, for up to a month, 🔞 note and all.

  A meta record now carries whether the extract that produced it was logged in. A gated record that
  wasn't is refused as soon as a jar is available, and the next view re-extracts it. That is a
  conditional invalidation, with no second generation bump. A deployment with no pool invalidates
  nothing, so this is free to merge and free for a fork. Ungated records are never touched, and you
  can fill a secret without timing it against a deploy.

- `pool_unused` no longer counts a working pool as dead on the day it is filled. The YouTube arm
  counted any positive `ageLimit` while a pool was set, on the stated grounds that the g10 bump made
  every readable record post-jar. That was false for the records written between the g10 deploy and
  the first filled secret, which never had a jar to send, and those are the ones an operator meets on
  fill-day. The first thing a correctly-configured pool did was tell its owner to rotate it. The read
  predicate `ytMetaUsable` now refuses a gated record carrying no jar flag while a jar is available,
  so a tick of the counter now means what it says: the jar was spent and the wall held.

- The `Env` comment describing these bindings said they were inert. It claimed all three secrets were
  "READ BY NOTHING YET" and that setting them "CHANGES NOTHING TODAY", and it pointed at a
  `credentialSeamArmed` that no longer exists. A later paragraph in the same comment narrowed the
  claim correctly, to `X_ACCOUNTS` alone. An operator reads that comment before deciding whether a
  throwaway account is worth spending on a secret, and it was answering no. It now records that
  `IG_ACCOUNTS` and `YT_ACCOUNTS` are spent inside the container, on both the mux and the `-J` meta
  call, and that `X_ACCOUNTS` is not.

### Operator metrics, and Workers Logs turned off

#### Added
- `docs/METRICS.md`, the read path for the 49 counters this project has been writing and never
  reading. It has the dimension map (`blob1` platform, `blob2` outcome, `blob3` client class,
  `double1` always 1), a line on each counter and on which other counter it is only meaningful
  beside, eight Analytics Engine SQL recipes, and the Grafana pointer.

  Three traps come first, because each answers with a number and no error. `COUNT()` counts stored
  rows and not events, so every query uses `SUM(_sample_interval)`. Read-time sampling responds to
  query cost, and a naive count under-reports more the further back the window reaches, which reads
  like a traffic decline. The dataset was renamed on 2026-08-01, and a rename doesn't migrate rows,
  so it holds about two days, and every seven-day example returns a partial window that looks like a
  collapse. The counters stack by design: `fetch_fail` is a superset, and a total across outcomes is
  not a request count.

  `media_hit`/`media_miss` carry two meanings under one name (the `/_media/` route and the `d.`
  host). `translated`/`translate_fallback` are hardcoded to client `discord` while also being emitted
  from the converter preview, so those rows are mislabelled and must never be split by client.
  Neither is fixable from a query.

  There is no `/_metrics` endpoint. The `AE` binding is write-only and reading goes through the
  account-level SQL API, so an in-Worker route would hold an account-scoped Cloudflare API token on
  the public edge to serve data an operator can already get from a laptop. A public one would also
  publish `pool_unused`, a live readout of whether the age-gate pools are loaded and still passing,
  which is a feedback signal for the enforcement teams the pools exist to get past. The README row
  says "documented queries, no scrape endpoint", and doesn't claim Prometheus.

  Nothing in the file has been run against the live account. The unknowns it lists are whether any
  row is sampled, whether the old dataset still holds rows, the default row limit, identifier
  quoting, and write-to-query visibility lag.

- Workers Logs are off. With `observability` enabled, Cloudflare persisted an invocation log per
  request for seven days, each carrying the whole request url (on this Worker, the post somebody
  pasted) with the client IP, user agent and geolocation beside it. `src/analytics.ts` meanwhile
  says "no URLs, no post IDs, no IPs, no verbatim user agents… we have nothing to leak", and cites
  TwitFix dying over a public log of processed urls. Turning the setting off makes that claim true
  again, and the comment now records that the function and the deployment setting are one decision.

  The four `console.error` calls still run and nothing stores them, so a failure that happens while
  nobody is tailing can't be reconstructed afterwards. `wrangler tail` covers live debugging, the
  dashboard charts are a separate product and unaffected, and Analytics Engine is untouched.

#### Fixed
- `CLAUDE.md` claimed a safety net that does not exist. It said adding a `PostRef` kind is caught by
  "a sweep test that fails until you do". The refkey round-trip tests are hand-written lists
  (`test/refkey.test.mjs:177`) deriving nothing from the union, so a forgotten kind is still silent,
  which is the `fb:group:…` defect the paragraph is about. The `Route` kind sweep in
  `test/prep.test.mjs:791` is derived and does fail loudly. The guide now tells the two apart.

### A public JSON API

#### Added
- A public JSON API, `GET /_api/v1?url=<the post url>`. It was the most conspicuous omission in the
  comparison table, where two rivals publish one and FxEmbed ships OpenAPI specs. It needs no key and
  no signup, CORS is open, and it answers for every site the cards cover, including short links and
  share codes, because it's the same code path a pasted link takes. Documented in `docs/API.md`.

  It shares its pipeline with `/_card`. Fetching, waiting for the mux, waiting for the translation
  and applying the per-platform overlays live in one function, `describeTarget`, and the two arms
  differ only in how they serialise the result. This project's most repeated defect is teaching one
  surface something its twin did not learn: the translation went to the og head and not the Mastodon
  spoof, the YouTube date was warmed by the activity route so every preview showed 1970, and the
  quote block the card drew was one the preview did not.

  The decisions the contract locks in:
  - Every answer about a post is HTTP 200, including the gates, with `ok` and `error.code` carrying
    the verdict. The upstreams this Worker reads answer 200 with a login wall and 500 with a good
    JSON error, which is where "assert on content, never on status" comes from. The 4xx answers are
    about the request and never the post: 400 for a missing or unreadable `url`, 405 for a write verb.
  - The host in `url` is ignored, so an ambiguous path stays ambiguous. Reading it as free
    disambiguation for `/gallery/abc` would make the answer depend on a caller-controlled string, on
    a service where a hostname is also something the Worker fetches. The answer names its
    `candidates` and the caller re-asks with a two-letter prefix.
  - An unknown upload date is `null` and never the epoch. `/_card` serialises `new Date(0)` because
    the page draws a note beside it. An API consumer would sort by it and file every dateless post
    in 1970.
  - A count that is zero, `NaN`, `null` or a string is omitted, and an absent key says the count is
    unknown. Counts come out of the post cache, which validates three fields and not these, and
    upstreams use `0` both for a genuinely uninteracted post and for a count they withhold.
  - Failures and incomplete answers are never cached, because a private account can go public and an
    age gate can lift. `loadPost` already refuses to cache a null Post so the next view heals, and a
    max-age on the envelope would put that staleness back at an edge this Worker cannot invalidate.
  - `color`, `stats` and `byline` are absent. A stripe colour, a pre-rendered stat line and a
    pre-assembled author line are the card's answers, and a consumer drawing its own presentation
    wants the facts underneath them.

  An adversarial review before merge caught six things, all fixed here:
  - The fediverse form was undocumented, and four of the seventeen sites did not work as written. For
    Mastodon, Misskey, Lemmy and PeerTube the instance host is part of the post's identity and lives
    in the path, so `?url=https://lemmy.world/post/123456` answers notfound while
    `?url=/lemmy.world/post/123456` returns the post. The claim "all seventeen sites" was false, and
    the one paragraph a fediverse reader would have reached said the opposite of what to do.
  - A CORS preflight ran the whole pipeline and then failed. `OPTIONS` fell through to the fetch, the
    mux wait and the container call, and answered without `access-control-allow-methods`, so the
    preflight failed and the real GET never fired. Any consumer sending a custom header is
    preflighted. `OPTIONS` is now answered in place, and write verbs get a 405 before anything is
    spent.
  - `media[].still` was added. `muxing` covers only the video that is still coming, and a video past
    the conversion ceiling answers `muxing: false` on a cacheable 200 carrying a plain `image`. The
    only trace a video existed was an English sentence inside `text`, and a contract shouldn't ask a
    consumer to parse prose.
  - `text`, `width`, `height` and `quote.text` were published unguarded while `title`, `author` and
    `counts` beside them were defended. A cached record holding `text: {...}` or `w: '800'` went out
    verbatim, on a cacheable 200, under keys the docs type as a string and a number.
  - The ambiguity escape hatch pointed at a path that does not resolve. The message said to re-ask as
    `/im/gallery/abc`, and Imgur ids are five characters or more, so a caller following it verbatim
    got the same dead end twice. `candidates` is now documented as the sites a path could belong to,
    with no promise that every prefix resolves.
  - Two claims in `docs/API.md` were wrong about this Worker. Byte-range support is real for
    converted video out of R2, and absent for the images, avatars, posters and already-progressive
    video that 302 to the platform's CDN. The rate-limiting paragraph asserted a zone rule the
    repository cannot see. It now says there is none in the source, and that a self-hoster gets none.

  A second review, this one of the documentation, caught four more:
  - `platform` and `canonical` were absent rather than null on the three request-level errors,
    because those call sites pass no extras while the failure arm passes both. The one envelope had
    two shapes, and the reference described only one of them. Fixed in the code.
  - Two error rows described behaviour the router does not have. A string that merely does not name a
    post is neither `unparseable` nor `notfound`, and one unrecognised path segment is the ambiguity
    chooser's own shape, so it answers `ambiguous`. The same false sentence was sitting unasserted in
    a test comment, which is how it got copied into the reference. It is now pinned.
  - `/_api/v2` is an unrouted path: HTTP 404 `text/plain`, not a JSON `notfound`. A client assuming
    every reply is JSON fails at the parse, with no code to read, and the reference now says so.
  - The field table had no types, and `media[].width`/`height` had no row at all. It now gives type,
    nullability and always-present for every key, plus the seventeen platform codes with the site
    each one means, a section on non-JSON responses, and the request budget, so you don't set a
    five-second client timeout on a path that can legitimately take longer.

#### Fixed
- `/_card` published media urls that could address the wrong bytes. It computed them as
  `mediaOf(post).filter(usable).map((m, i) => …)`, so the index was a position in the filtered list,
  while `/_media/` resolves an index against the unfiltered one (`pickMedia` reads `mediaList(post)`,
  and the media route's own `findIndex(usable)` returns an unfiltered position). The two agree only
  while every entry is usable, which is nearly always, so the defect stayed latent. Put one unusable
  entry in front of a usable one and every url after it is off by one: the payload describes entry N
  and the bytes at that index belong to entry N+1, or 404 past the end.

  This was found while building the API on the card's shape, and it was fixed rather than documented
  because the API publishes those urls as a contract. Both surfaces now pair each entry with its
  unfiltered position, and the test now drives the real `/_media/` route, since the claim is that the
  url serves those bytes.

### The YouTube upload date that arrives as `upload_date`

#### Fixed
- YouTube cards showed the 1970 epoch on a cold paste, intermittently, and the retry that would have
  healed them was refused. Reported as "occasionally, when cold", and narrowed by the owner
  confirming that a warm view of the same link is correct.

  yt-dlp builds `timestamp` only from a timezone-bearing microformat, and several of its YouTube
  player clients don't carry one. On those responses the `-J` dict comes back complete, with title,
  description, counts, duration and `age_limit`, and with `timestamp: null` and
  `upload_date: '20091025'` sitting beside each other. `container/server.py` forwarded `timestamp`
  and never `upload_date`, and the Worker required a numeric `timestamp` to accept a record at all,
  so it discarded the whole dict. The description, the counts and the age flag went with the date,
  because one validator gated the entire record. Which client answers varies per request, so the same
  video was fine on one paste and showed the epoch on the next.

  Nothing was written to R2, so there was no record to self-heal from, and `metaAttempt` then made it
  worse. It reads a resolved null as the extract's own verdict, meaning the page is gone, blocked or
  unextractable, and negatively cached the id for `META_FAIL_TTL_MS` (60s per isolate). The
  validator's own rejection was filed as evidence about the video, and the re-extract that could
  have fixed the card was refused for a minute. The docstring four lines above `metaAttempt` names that
  exact split as what the code exists to prevent.

  Three changes break the chain:
  - `container/server.py` forwards `upload_date` alongside `timestamp`.
  - `uploadDateFrom` learns yt-dlp's compact `YYYYMMDD` shape, normalised to explicit UTC midnight.
    `Date.parse('20091025')` is `NaN`, and `Date.parse` on `YYYY-MM-DDT00:00:00` without a zone is
    local time, which is a whole day out west of Greenwich. The zone is spelled out and asserted.
  - An answer with no usable date in either field is now thrown instead of returned, so
    `metaAttempt`'s rejection arm, which does not mark and says so, is the one that runs.

  `timestamp` is still preferred where it exists, because it carries a time of day and `upload_date`
  is a bare day. No card renders a clock time, so nothing shows a wrong hour, but the record is stored
  for 30 days and a consumer may sort on it.

  A dateless answer is still not cached. Keeping the description and counts for 30 days would mean
  never asking for the date again, and the degraded answer would be the one that sticks.

#### Notes
- No `RESOLVER_GENERATION` bump. Every record already in R2 carries a numeric `timestamp` and stays
  correct, and the broken case wrote nothing, so there is nothing wrong to retire.
- This needs the container image rebuilt and redeployed to take effect. The Worker half is inert
  until `_meta_page` sends `upload_date`, and a pooled instance keeps the image it booted with until
  it recycles.
- There is still no counter for this failure. With Workers Logs off it is visible under
  `wrangler tail` and nowhere else. A counted outcome is the follow-up. It is not bundled here,
  because adding an `Outcome2` member is not test-enforced and needs its own change alongside
  `docs/METRICS.md`.
- One thing is unverified, and it matters for fill-day. With a cookie jar present, yt-dlp switches to
  its authenticated client set, and the client carrying the timezone microformat may not be in it.
  That would make filling `YT_ACCOUNTS` more likely to produce an epoch date, not less. Measured
  residentially only, never from the container's own egress.

### Pre-flight findings, settled before the merge rather than after

- Merging rebuilds the container image, with no manual step. `wrangler.jsonc` points `image` at
  `./container/Dockerfile`, and Workers Builds' deploy command is `npx wrangler deploy`, which builds
  and pushes it. Confirmed in this repo's own build logs, which show
  `Building image fxeverything-mediaresolver`, a registry push and `Modified application`.
  `container/README.md` said to run `wrangler deploy` by hand, which CLAUDE.md forbids and which
  would overwrite whatever the build shipped. That is corrected, and the README now also records that
  a preview build runs `wrangler versions upload` and does not build the image, so a container change
  is untested by the preview and lands only on merge.

- `RESOLVER_GENERATION` stays `g10` even though `container/server.py`'s output dict changed, contrary
  to the rule at the top of its own log. There are no stale records to retire, because the defect
  made the Worker write nothing, and warm instances are replaced by the deploy's own gradual rollout.
  Bumping would discard up to 30 days of good dates, descriptions and counts across yt, fb, dm, st
  and im to shorten a few minutes of ambiguity. The reasoning sits in the code beside the constant,
  because an unbumped generation next to a container change reads as an oversight. The test it gives
  for a bump is what a stale record would say, not whether `container/` was touched.

- A cookie jar doesn't make the epoch bug worse, but a Premium account would. The earlier warning is
  refuted at yt-dlp's source: `web_safari`, the only client carrying the timezone-bearing microformat,
  sits in the same position of both the anonymous and the ordinary logged-in client lists. Premium
  selects a set that drops `web_safari` entirely, turning an intermittent missing date into a
  permanent one. `docs/CREDENTIALS.md` now says never to use one, and that an expired jar is worse
  than no jar, because yt-dlp decides "logged in" from cookie presence rather than validity.

### Self-hosting off Cloudflare is not blocked

#### Added
- `docs/SELF-HOSTING.md`, and a correction: running this off Cloudflare is not blocked. The README
  said "❌ Workers only" and an earlier internal assessment said it was not achievable. Both were
  wrong, and the evidence was already in the repo. The whole test suite (1185 tests) runs in stock
  Node importing `src/worker.ts` directly, `handle(req, env, ctx, deps)` is already an adapter entry
  point, six of the eight Cloudflare surfaces are declared in `Env` as hand-written structural
  interfaces, and `container/` is a stock Python HTTP server with no Cloudflare API surface
  in it at all. What's missing is an adapter and somebody to run it.

  No code ships here. The doc states what is true today, what replaces each binding and what degrades
  without it, and phases the work. It also names two things that must change before a self-hosted
  instance is exposed: a self-hoster's own hostname is not in `OWN_HOSTS`, and the Worker half leans
  on Cloudflare's egress in a way that matters more elsewhere.

  The open question is egress IP. Several fetchers were measured specifically against Cloudflare's
  egress, and Instagram, Facebook, Threads and Reddit answer datacenter addresses differently. Nobody
  has measured them from anywhere else, so "self-host and get the same cards" is unproven.

  The README row now reads "no blockers, no adapter yet" and links the doc. The comparison table's
  measurement date is qualified, so mbedfx's own column can be kept current without re-dating
  anybody else's.

## [1.8.0] - 2026-08-03

**Upgrading:** self-hosters drop `CREDENTIAL_KEY` and `CREDENTIAL_BUNDLE`, put any age-gate accounts in the `X_ACCOUNTS`, `IG_ACCOUNTS` and `YT_ACCOUNTS` JSON-array secrets, and rebuild the container for the cookie path.

### Added
- Account pools for age-gated posts, staged, and wired for two of the three platforms. Age gates are
  the one failure class this project cannot degrade its way out of. Twitter's TweetTombstone,
  Instagram's `failure_reason:MA`, and a YouTube video reporting `age_limit:18` with `formats: 0` are
  all unreachable credential-free, measured on both egresses. Without accounts, the cards those
  produce are the correct answer, so the fetchers have no bug to fix there.

  There are three secrets, one per platform: `X_ACCOUNTS`, `IG_ACCOUNTS`, `YT_ACCOUNTS`. Each is a
  JSON array, so the pool size is data and a third account needs no deploy. Every request picks one
  account at random. Round-robin needs state the edge does not share between isolates, and always
  picking the first would put the whole load on one account and get it flagged.

- A cookie path into the container, the piece that makes the Instagram and YouTube pools work at
  all. Their gates are beaten inside yt-dlp, not in the Worker, and the container protocol had no
  field for a credential and no `--cookies` anywhere in its argv, so until now filling those secrets
  would have done nothing. `{page}` calls now accept a `cookies` string,
  written to a 0600 Netscape jar for the length of one call and unlinked afterwards, even when yt-dlp
  raises or times out. A jar left behind would keep a live session on disk for the life of the
  container.

### Changed
- `CREDENTIAL_KEY` and `CREDENTIAL_BUNDLE` are replaced by the three per-platform secrets. The
  AES-256-GCM bundle was copied from FxEmbed, where it answers a threat this project doesn't have.
  FxEmbed self-hosts, so the bundle sits on a disk somebody else may read. A Worker secret is
  encrypted at rest, unreadable from the dashboard and absent from the repo. The second layer bought
  no attacker-resistance. It cost a key stored beside the thing it protects, plus a bespoke encrypt
  step on every rotation, and that step is the one most likely to be skipped.

- `RESOLVER_GENERATION` g9 → g10. Cookies change what the container returns for a gated id, and every
  warm meta record and the negative cache that suppresses re-dispatch for a failing id were produced
  without one. Without the bump, an age-gated video that failed before the pool existed would stay
  negatively cached and never be retried once it was filled.

### Fixed
- `credentialSeamArmed` was exported and never called from anywhere. It was written because
  "a variable that looks live and is inert is worse than one that does not exist", and then it never
  made anything visible. A counted outcome, `pool_unused`, replaces it, emitted in the arm that would
  have spent the credential. On `x` the count is expected and marks the staging gap, since the
  Worker-side GraphQL call is a later phase. On `ig`/`yt` it is a real signal that the accounts need
  rotating.

### Notes
- Filling `X_ACCOUNTS` still changes nothing today. Twitter's gate is beaten in the Worker by a
  `TweetResultByRestId` call that is deliberately not built here, and `fetchWithCredentials` remains
  a real, tested seam returning null. Set the secret ahead of that work if you like; `pool_unused`
  keeps the gap visible until then.
- The Instagram counter is weaker than the YouTube one, and the code says so where it is emitted.
  `IG_ACCOUNTS` currently rides only the container path, while the `MA` gate is read off the Worker's
  own page fetch, which carries no jar. A rising `ig` count means the credential is not reaching the
  request that needs it, and not necessarily that the accounts are dead.

---

## [1.7.0] - 2026-08-03

**Upgrading:** nothing to do.

### Added
- The Workers Builds preview url is pinned on, and that took a commit, because a dashboard click does
  not last. `wrangler.jsonc` is desired state, every deploy reconciles Cloudflare to it, and merging
  is the deploy here, so anything set by hand in the dashboard survives until the next merge and no
  further. `preview_urls` had a second problem: it wasn't in the config at all, and a key the config
  doesn't mention gets wrangler's default reapplied. The config now records that leaving a key out
  does not leave it unchanged.

  The same reconciliation governs the `routes` array, so a serving domain that is not in this file
  does not exist for longer than one merge. Adding one touches several places and most fail silently:
  the routes array; `OWN_HOSTS` in `src/platforms/fedihost.ts`, without which a fediverse ref naming
  this Worker's own origin makes it fetch itself back through the edge; and `OWN_HOSTS` in
  `public/index.html`, without which the page serves on the new domain while handing out links on a
  different one and calling its own links unsupported. All are pinned by tests now.

  > **Correction, 2026-09-11.** The last two sentences of that paragraph were both wrong, and
  > forsen.sex (added by 1.7.0 itself) spent five weeks demonstrating it. `public/index.html`
  > contained no `OWN_HOSTS`; the array was called `PUBLIC_HOSTS`, and forsen.sex was never added to
  > it. Nor were "all pinned by tests": `test/smoke.test.mjs` was rewritten the same day to check one
  > direction only, that every domain the page offers is one the worker serves, and that direction
  > cannot catch this. Pasting a forsen.sex link into the converter returned
  > `mbedfx.app/forsen.sex/...`, labelled "Unrecognised host, treated as a fediverse instance", and
  > that url renders "Not found" in production. See 1.16.0.

- A spinner while a video is being muxed. `settleMux` degrades an unfinished video to its poster
  still and keeps working in the background, which left the card payload indistinguishable from a
  post that only ever had a picture. A reader saw a frozen frame with no reason given, which is why
  "why is this just an image" kept being asked about links that were fine. `/_card` now reports
  `muxing`, and the page shows an indeterminate spinner and polls until it clears.

  The spinner cannot show progress: yt-dlp and ffmpeg run inside the container, and the Worker only
  sees a Durable Object that has either finished or not. The label says the link is already correct
  and can be sent now. The poll is capped at 25s, after which a sentence replaces the spinner.

### Fixed
- A video too long to mux advertised a video url that could never resolve. The over-ceiling degrade
  was computed and then thrown away. `settleMux` ended with `if (!degraded) return { post }`,
  returning the original post, and that arm does not set `degraded`, because its verdict is permanent
  and re-deciding it every view was the cost the path exists to avoid. One flag was being asked to
  mean both "the array changed" and "the card is incomplete". The card went on naming `og:video` at
  `/_media/{key}/0`, which the container refuses forever, so the url the card promised answered a
  permanent 503. The Dailymotion fixture caught it: 4830s against a 1500s ceiling.

  The still shape is now one function, `stillOf`. The over-ceiling arm had hand-rolled its own with a
  spread, which kept `remux` and lacked `posterOnly`. That combination renders as nothing at all, and
  it is the defect `posterOnly` was introduced to fix.

- `settleMux` armed a 9-second timer it never cleared, on every render that reached the race, even
  when the container answered instantly. The `deadline()` helper already existed and already cleared
  its timer, and its own comment records that this cost the test suite 6 seconds before it was fixed
  there. `settleMux` now uses it too.

- The muxing spinner was tied to the one kind of entry that can never be muxing. The first version,
  `m.video ? (muxing ? spinner : play) : ''`, never fired, because a degrading video becomes kind
  `image`: the entry the spinner exists for reported `video: false` and took the empty branch.

---

## [1.6.2] - 2026-08-03

**Upgrading:** nothing to do.

### Fixed
- A `youtu.be` link came back as `/watch?v=`. The converter page already turns that short form into a
  bare `/{id}` correctly, and `/_prep` then overwrote it, because the link it returns was rebuilt
  from the platform's canonical every time, and YouTube's canonical is the long watch form. The
  rewrite added no information and handed back a longer link than the one pasted.

  The rewrite stays for the case it exists for: a share code or a shortlink names no post until a hop
  resolves it, so the page must be given the resolved permalink. The test is now whether resolving
  changed which post the link addresses, not whether the spelling is canonical. When it didn't,
  whatever was pasted comes back untouched. Both halves are pinned.

1154 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.6.1] - 2026-08-03

**Upgrading:** nothing to do.

### Fixed
- Toggling media-only now keeps the copyable link and the preview on screen. It used to blank both,
  and both causes were introduced with the toggle.

  The link vanished because the handler called `hidePreview()`, whose name says card and whose body
  also runs `outClass(false)`, hiding the result row and the Copy button. That is correct where the
  function is otherwise used, when the input doesn't parse and there is nothing to show. On a toggle
  the link is valid and has only changed host, so every toggle blanked the output until the next card
  landed, and left it blank for good if that fetch was slow or failed.

  The preview raced because the toggle refetched. Both drawings are built from one `/_card` payload
  and only the rendering differs, so a second request bought nothing and could land out of order
  behind the first. The toggle now redraws the payload already in hand, and bumps `cardSeq` so an
  in-flight answer cannot land on top of it.

  Verified in a browser with six rapid toggles against a deliberately slow stub: the row stayed
  visible at every step, the kind alternated correctly, and the toggles caused zero extra requests.

1152 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.6.0] - 2026-08-03

**Upgrading:** self-hosters run a full `wrangler deploy` so the container rebuilds with the new 25-minute and 375 MB limits. The code already carries the `RESOLVER_GENERATION` bump.

Reported: a 24-minute YouTube video "still just pulling up as a frozen image". The still was correct,
because the video is past the mux ceiling, which the README and the site both already documented.
Three things around it were wrong.

### Changed
- The mux ceiling is 25 minutes, up from 20 (`MAX_SECONDS` 1200 → 1500). `MAX_BYTES` moved with it,
  300 MB → 375 MB, and the two have to move together, because the mux is a stream copy so output size
  is source bitrate × duration. Raising only the duration would move the refusal from the duration
  filter to the size filter for exactly the videos the change was meant to admit, with an identical
  symptom.

### Added
- The card now says why a long video is a picture. The README promises that a post which cannot be
  shown says why, and private, age-gated and deleted all kept that promise where a too-long video
  did not. The reason is applied on both seams, because the activity document is what Discord reads
  for a post with media, which is every video.
- `CREDENTIAL_KEY` and `CREDENTIAL_BUNDLE` are declared so the secrets can be set ahead of the work.
  They are read by nothing yet, and the type, the README and a `credentialSeamArmed` predicate all
  say so, because a variable that looks live and is inert is worse than one that does not exist.

### Fixed
- A video past the ceiling no longer costs a full deadline on every view. The duration is known, in
  the meta record kept 30 days, but nothing consulted it, so every render dispatched a mux the
  container refuses and then waited out the budget. Measured on the reported video: 5.2s on the HTML
  seam, 9.1s on the activity seam, and 5.1s again on a second view, because a degraded card is
  deliberately not response-cached. The render now skips the dispatch and does not set `degraded`.
  That flag means "incomplete, something is still coming", which is true of a slow mux and false of a
  permanent verdict about an immutable property.
- The media-only toggle disables itself for a post with no media. A `d.` link to a text post can only
  404, and the page already had the card payload that says so. The toggle is disabled with a reason
  instead of hidden, and switched off if it was on.

### Notes
- `RESOLVER_GENERATION` g8 → g9. The stored record gained `duration`. A warm g8 record has none, and
  a long video would keep paying the full deadline this change exists to stop.

1151 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.5.0] - 2026-08-03

**Upgrading:** nothing to do.

### Fixed
- `d.` did nothing on a share link. Reported on
  `d.megapenispoopenfarten.sex/r/linuxmemes/s/VRg1iSFn4k`, which behaved identically to the version
  without it. The host check had been wired into the pasted-permalink route only, and a Reddit
  `/r/{sub}/s/{code}`, a Meta `/share/` code and every shortlink are different route kinds, so three
  of the four ways to reach a post ignored the host entirely. The check moved into the one function
  they all converge on, so a future route that resolves to a post inherits it.

  Every one of those routes also bounces a person to the original post before rendering, since the
  card is only ever for a crawler. On a `d.` host that sent someone who asked for the file to the post
  they already had, so those redirects are now guarded too.
- Media-only intermittently lost its `d.`, reported as "it seems to intermittently not work when
  changing links". `/_prep` answers with a url the Worker built from the request's origin, the host
  serving the page, so it knows nothing about the domain toggle or media-only. When a share code
  unfurled, that answer overwrote a correct link and the `d.` reverted, with nothing on the page to
  show it.

  The same line discarded the domain toggle too, so the defect was pre-existing and wider than
  media-only. Nobody had noticed, because losing a whole `d.` is visible where losing a swap between
  two domains isn't. Both are fixed by re-pointing whatever `/_prep` returns at the host the reader
  chose.
- Media-only previewed nothing, reported as "antithetical to the purpose of previewing on the site".
  Half the original reasoning still holds, since a `d.` link does not unfurl and drawing the mock
  Discord card would be a lie. But the preview of "Discord attaches this file" is the file itself, so
  the preview now shows the media, with no card chrome, and the payload fetch that used to be skipped
  runs.

### Changed
- Post bodies are capped at 253 characters, the last three being `...`. The cap was measured before
  it was built. Across the captured fixtures the median caption is 81 characters and two thirds are
  under 200, so Twitter, Instagram and Bluesky were never the problem.
  The walls of text come from the long-form platforms, where Lemmy's median fixture is 3,239
  characters and PieFed's 1,228. A real Lemmy post that rendered at 2,224 characters now renders at
  252.

  The cap is applied in one place that both heads reach. Capping the Mastodon spoof and not the plain
  OpenGraph head would look, from a reader's side, like no cap at all.

  It runs after translation. `withTranslation` composes English first, so a translated post long
  enough to hit the cap keeps the English and loses the original. A test covers that ordering.
- YouTube's own clamp now uses the same three dots as the render cap, in place of `…`, which leaves
  one truncation marker in the codebase. The clamp stays at 300 characters, since its job is bounding
  what is stored in R2 for 30 days. The render cap is tighter at 253, and the clamp's marker can no
  longer reach a card.
- The `staging.*` custom domains are retired. Testing is Workers Builds previews now, where each
  branch gets its own `*-mbedfx.<account>.workers.dev` and costs no DNS record, no route and no
  second certificate. The converter page's prefix logic moved with it, so a preview deployment emits
  its own links. A branch handed production links checks the live worker and leaves the change
  untested. The smoke test now asserts staging's absence, because a custom domain re-added by hand
  in a dashboard would serve on a hostname nobody is testing.
- The README's test-count badge became a last-commit badge. A test count says something about the
  project and nothing about what the project does, and a hand-maintained one stays true only while
  somebody remembers to update it. This one was already wrong, hardcoded at "1100+" against a suite
  of 1,145. Shields reads the commit date, so the new badge cannot drift.

### Notes
- The SSRF own-host list was checked and needed no change. `platforms/fedihost.ts` already carries
  `workers.dev` and matches subdomains, so preview hosts were never fetchable as fediverse
  instances.
- The ~45 test files that use `staging.megapenispoopenfarten.sex` merely as a request hostname are
  left alone. `route()` is host-agnostic, so they assert nothing about staging, and rewriting them
  would be churn across 23 files for no change in behaviour.

1145 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.4.0] - 2026-08-02

**Upgrading:** nothing to do.

### Added
- A "media only" checkbox on the converter, emitting the `d.` link from 1.3.0. It sits beside the
  domain buttons, because the two are different kinds of choice: the domain is one-of-two and this is
  an independent on/off. Every conversion routes through one function, so the two cannot disagree
  about the link.
- The preview stops drawing a card while it is on. A `d.` link doesn't unfurl: Discord fetches the
  url and attaches the file. Leaving the mock card up would be the largest disagreement between
  preview and reality this page could ship, against its own rule that a preview which re-implements
  the renderer drifts from it. The preview says what will happen instead, and the card fetch is
  skipped.

### Fixed
- Three visible em dashes that later work had re-introduced: one in the new media-only note, one in
  the `#convert` pitch and one in the document title added with the channel router. The no-em-dash
  and no-second-person rules are now asserted by a test over the page's visible copy, because a rule
  enforced only by memory gets re-broken by the next edit. Here later edits had re-broken it twice.

1141 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.3.0] - 2026-08-02

**Upgrading:** self-hosters who want the new `d.` media host add a `d.` DNS record that reaches the Worker, unless a wildcard record already does; nothing else changes.

### Added
- A `d.` host that answers with the media itself, following fxTikTok's convention.
  `d.megapenispoopenfarten.sex/jack/status/20` redirects to that post's own `/_media/` url, the route
  that already owns byte-range serving, the R2 mux cache, the container dispatch and the degrade
  rules, so there is no second place for those four to disagree.

  It is the one route with no human/bot split. Everywhere else a person is redirected to the original
  post, because a card is for a crawler. Here a person gets the bytes too, since someone pasting a
  `d.` link wants the file, not the post they already had.

  A post with nothing to serve answers a plain-text 404, never an HTML card. Answering a failure with
  an embed hands a media player a document, and hands `curl -O` a page of markup saved under a
  video's name.

### Notes
- The host check lives in dispatch and not in `route()`. `route()` reads pathname and query and
  nothing else, a property it states and verifies by grep, and other features depend on it: it is
  why `/dm/`, `/st/` and `/im/` forcing can exist at all, since `dai.ly`, `streamable.com` and
  `imgur.com` all collapse onto one undecidable bare `/{id}`. With a host-sensitive router, every one
  of those decisions would need re-measuring per domain. So the route is decided host-blind, and the
  response shape is chosen afterwards. A test asserts that five paths route identically under `d.`
  and under the apex.
- The prefix is anchored, so a host merely containing `d.` keeps rendering cards. A substring test
  would have turned an ordinary domain into a file server, and nothing would have failed.
- `d.` works on `megapenispoopenfarten.sex` immediately, because that zone has a wildcard record
  which already reaches this Worker. `d.mbedfx.app` has no DNS record yet and won't resolve until
  someone adds one.

1138 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.2.1] - 2026-08-02

**Upgrading:** nothing to do.

### Fixed
- The `fx` mark in the README banner still read as off centre. The 1.1.1 fix baked it to a PNG so it
  no longer depended on the viewer's font, and centred it on its ink box, which measured exactly
  0.00, 0.00 against the tile and still looked wrong. "fx" has an ascender and no descender, so its
  visible weight is not where its bounding box is. The alpha-weighted centroid sat at 54.02, 57.71 in
  a 112 tile, about two units left and 1.7 down, and the mark is now placed on that centroid.

1133 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.2.0] - 2026-08-02

**Upgrading:** self-hosters can set the new `IG_GRAPHQL_DOC_ID` var to re-pin Instagram's GraphQL query when Meta rotates it; nothing else changes.

A copyright-blocked Instagram reel now has three independent recoveries, tried cheapest first.
Reported on `/reel/DX7byl-oyGR/`, which a competitor (instagram7) played and mbedfx drew as a photo.

### Added
- A shortcode-scoped GraphQL recovery, tried first. Instagram has an anonymous, cookie-free GraphQL
  query that answers with the same v1 media shape the user feed does, and unlike the feed it is
  addressed by the post. Measured with a real `fetch()` (not curl, which has burned this project on
  the neighbouring endpoint): HTTP 200, 21.6 KB, 429ms, `video_versions` intact, and no
  `copyright_blocked` key anywhere in the payload. Paging the account feed instead costs five
  requests and 2.45 MB, about 113 times the egress, and it does not fit the 5s response ceiling the
  GraphQL call meets.
- `IG_GRAPHQL_DOC_ID`, because Meta rotates the `doc_id` that query needs, and one is known to have
  died inside about a month. Re-pinning it is now a config change.

### Changed
- The recovery chain is GraphQL → account feed → yt-dlp container, and the tiers are built to fail
  in different ways. The first dies to a rotated `doc_id`, the second to a post older than the
  account's twelve most recent, and the third only to a missing container or an extractor break.
  Only Instagram refusing this Worker's egress outright takes all three, and that lands on the cover
  still that already ships. The yt-dlp tier is the durable floor because it isn't a private Instagram
  endpoint, and its maintainers chase Meta's changes for every user of it.
- Three counters (`copyright_gql`, `copyright_recovered`, `copyright_remux`) instead of one. Their
  ratio is the only way a rotated `doc_id` shows up, because the cards keep rendering from a slower
  tier and the failure is otherwise silent.

1133 tests, `node --test`; `tsc --noEmit` clean.

### Notes
- This entry absorbs what was briefly published as 1.1.2. That version was written up and then
  superseded before it ever shipped: no tag, no release, no deploy. Its content and its measurements
  are folded in below.


### Fixed
- A copyright-blocked Instagram reel older than the account's last 12 posts rendered as a photo.
  Instagram strips `video_url` from the embed payload when a post's audio is major-label catalogue,
  and the existing recovery asks the v1 user feed for the account's recent posts and picks the target
  post out by shortcode. That feed is account-scoped and serves exactly 12 items whatever `count`
  requests (verified at 33 and 50), so anything further back fell outside the window. That is the
  case reported on `/reel/DX7byl-oyGR/`, which sits about 60 posts deep and which instagram7 played
  while mbedfx drew a still. Paging to it with `max_id` measured five sequential requests and
  2.45 MB, which neither fits a 5s response ceiling nor is safe to expose to unauthenticated callers.

  It now falls through to the yt-dlp container, the same tier YouTube and Facebook already use.
  yt-dlp addresses the post by url, so the window cannot apply to it. On that reel it resolved
  cookie-free to a better rendition than the feed offers (1080x1920 against 720x1280) in one request.
  The cheap path still runs first, so a recent blocked reel resolves without booting a container.

### Notes
- The still's own dimensions now ride along as `posterW`/`posterH`. Both degrade paths rebuild the
  cover as `{ kind: 'image', w: posterW ?? w }`, and a remux video's own `w`/`h` are 0 by design, so
  omitting them would have produced a 0x0 image. Discord draws that as no picture at all, on exactly
  the deploys and races where the still is all that is left.
- yt-dlp's success here was measured from a residential host and is not confirmed from Cloudflare's
  egress. It fails safe: no container, a refused extract or an oversized result all leave the cover
  still exactly as it is today. The one precedent for optimism is Facebook, where Meta decoys the
  crawler from the datacenter and yt-dlp extracts the video anyway, and a precedent is not proof.

---

## [1.1.1] - 2026-08-02

**Upgrading:** nothing to do.

### Fixed
- The footer only existed on `#nope`. It was written when the page was one long scroll, where "at the
  bottom" and "under the last channel" were the same place. Once channels started hiding each other,
  the source link, the licence and the trademark disclaimer vanished from four channels out of five.
  It now sits outside every section, the only arrangement a future channel cannot take it away from.
  It is also tighter, since it has to earn its height under a two-line channel. The one claim in it
  worth keeping ("reads the post itself rather than handing you off to someone else's fixer") moved
  into the `#convert` pitch.
- The `fx` mark in the README banner was off centre, and only for some readers. Measured in Chrome it
  was off by 0.75px in 112, which is correct. It was wrong on the reporter's phone because the SVG
  asked for `system-ui`, which is not embedded, so every viewer rendered the mark in whatever font
  their OS supplied, while the baseline had been hand-tuned to one font's metrics. A nudge tuned in
  Chrome wouldn't have moved what the reporter saw. The mark is now baked to a cropped PNG and placed
  dead centre, so it is identical everywhere. Its size was solved for the width the design rendered,
  and it landed within 1% of nominal, close enough to confirm the bake reproduces the original.
- The README version badge was hardcoded and still read 1.0.0 two releases later. It now reads the
  latest GitHub release, so it cannot go stale again.

### Changed
- The comparison table's footnotes are gone. They had been through three shapes (a bunched
  paragraph, GitHub `[^n]` and a numbered list), and three failed shapes meant the footnotes
  themselves were the problem, whatever the rendering. The qualifications that mattered moved into
  the cells they qualified. The two fairness points a table cannot show, FxEmbed's depth on Twitter
  and mbedfx's remux being a workaround rather than an advantage, moved into the prose above it.
- "How it works" moved out from between Features and Caveats to sit with Contributing, Security and
  Credits. It is architecture, and it was interrupting the part a visitor reads to decide whether to
  paste a link.

1130 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.1.0] - 2026-08-02

**Upgrading:** nothing to do.

The page borrowed Discord's chrome without borrowing its behaviour. Four reports made that same
observation from different angles.

### Added
- The channels behave as channels. Every one used to render into a single long scroll, with a
  scroll-spy renaming the sticky bar as each divider passed under it. Now one channel is on screen at
  a time and the URL hash is the channel, which brings the expected behaviours for free:
  `mbedfx.app/#limits` deep-links, the back button steps through channels, and a stale link to a
  channel that no longer exists falls back to the first one.
- A channel drawer on portrait mobile. Below 800px the sidebar was `display: none` with nothing in
  its place. That was survivable while everything was one scroll, and it became a dead end the moment
  channels started hiding each other, because a phone could reach only the channel it landed on. A
  toggle in the header now opens the channel list as a drawer, which closes on the scrim, on Escape,
  or when a channel is picked. It reports its state with `aria-expanded`.
- A version badge on the site, beside the server name where Discord puts a server's own identity. The
  page is a static asset with no template step, so the number is in the markup, pinned to
  `package.json` by a test, because a badge that disagrees with the release makes every bug report
  ambiguous.

### Fixed
- The `convert` channel had no bold header. Every other channel had a bold `# name` divider, and
  `convert` sat at the top, where the sticky bar already stood in for one. With a single channel on
  screen a divider repeats the bar directly above it, so the dividers went and `convert` never gained
  one. Discord does the same.

### Changed
- Channels are each a `<section class="chan">` around their own content. Before, they were not
  wrapped at all: a channel's header bar was a sibling of the article holding its body, so there was
  no single element per channel to show or hide. A test now fails if a future channel is added
  unwrapped, or if the sidebar and the sections stop naming the same set.

1129 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.0.1] - 2026-08-02

**Upgrading:** nothing to do.

Three defects found in the first day of real use, all on the converter page or the seam behind it.
Two of them share a shape: work that only ever got done by Discord unfurling a link, on a page where
nobody has unfurled anything yet.

### Fixed
- The preview always said "no upload date". YouTube's upload date comes from the container and is
  cached in R2, but that cache is warmed by the activity route, which is Discord unfurling the link.
  `/_card` only ever read it, so the record was cold for exactly the links a person previews, the
  ones they haven't sent. Measured live: the same video returned the epoch on its first view and the
  correct 2009 date on its second and third. On the converter page every view is a first view, so the
  self-heal that hid this everywhere else could never fire. The preview now warms the record the same
  way the card does, which adds no container call: it only moves the call the reader was about to
  trigger by pasting into Discord a few seconds earlier.
- The preview now runs the mux and the translation concurrently, on its own ceiling, because
  translations were arriving unreliably. `/_card` had awaited the mux and then given the translation
  whatever was left of the deadline. A cold mux doesn't finish early: it spends whatever budget it is
  handed, so on any post with video the mux took the whole ceiling and the translation fell to its
  300ms floor. Google is measured at 217-798ms, so a 300ms race wins some of the time, and the same
  link got two different answers.
- The same defect on the OpenGraph seam. Found while measuring a live Instagram reel: the activity
  document came back translated while the plain head, for the same post at the same moment, carried
  the raw Chinese caption. Two seams disagreeing about one post is the failure this project has
  repeated more than any other, and tests now assert against it in both directions.

### Added
- `pending` in the `/_card` response. A translation that loses its race already set this flag, and
  `renderPostRoute` already read it to suppress the response cache so the next render heals. The
  converter page has no next render, because it fetches once and draws the answer. It now re-fetches
  once, 2.5s later, when the flag is set, and never polls. The losing work is still running and
  writes to R2 as the response goes out, so the retry reads a warm record instead of paying a second
  inference.

### Changed
- Site copy moved out of second person into third: "when you get a wall" became "when a link hits a
  wall". First person stays, and the page still says "slot me in" and "so I won't guess".
- The footer claimed a "Zero-dependency Cloudflare Worker", which is not true, because
  `package.json` carries `@cloudflare/containers`. It now says "No-framework", which is true.
- The comparison table's footnotes sit under the table again. GitHub's own footnote syntax fixed
  their run-on rendering but relocated them below the licence, ~160 rendered lines from the table
  they annotate.
- Staging hostnames dropped from the published domain list.

### Notes
- The activity route's uncapped translation budget is unchanged. It looks like the same bug, and it
  isn't: there the mux and the translation are already concurrent on a 9s budget that a cold mux is
  expected to spend anyway. Capping the translation would abandon it early to save time the response
  spends regardless, which would make translations worse.
- Each of the three fixes has a test that was verified to fail against the previous code. Two of
  those tests cost ~5s of wall clock each, by design. The budget they prove cannot be exhausted is
  `HTML_DEADLINE_MS`, so the mux has to actually outlast it, and a faster test would pass either way.

1125 tests, `node --test`; `tsc --noEmit` clean.

---

## [1.0.0] - 2026-08-01

**Upgrading:** nothing to do.

The first public release. Everything below already ran in production. This is where the repository,
the licence and the release history caught up.

### Added
- Seventeen sites: Twitter, TikTok, Instagram, Threads, Reddit, Bluesky, YouTube, Facebook, Twitch,
  Pinterest, Dailymotion, Streamable, Imgur, and any Mastodon, Misskey, Lemmy or PeerTube instance.
  Short links and share codes resolve before the card is drawn.
- Inline video. A companion container runs `yt-dlp` and `ffmpeg`, remuxes to a progressive MP4 and
  caches it in R2, and the worker serves it with byte-range support so Discord's own player seeks. A
  video still muxing degrades to its cover image, and that degraded card is deliberately not cached.
- Translation. A non-English caption is rendered in English above the author's own words, with the
  language named. Non-Latin scripts are detected locally, and Latin-script languages go to a
  detector, because guessing Spanish-from-English is how a marker ends up on an English post.
- The converter page. `mbedfx.app` rewrites a link in the browser, names the site it read the link
  as and allows a correction, unfurls share codes, and previews the Discord card before it is sent.
- Failure cards that say what happened. Private, age-gated, deleted and ambiguous each say which of
  those they are.
- Tracking parameters stripped from anything handed onward, including Meta share tokens, which are
  minted per sharing act and carry the sharer's identity.

### Fixed
These are backfilled from the pull requests that got the project here, and written from the reader's
side, because every one of them was reported as "the card looks wrong" rather than as a stack trace.

- Translation now reaches the card at all (#21, #22, #26). It went to the OpenGraph head while
  Discord, for a post with media, reads the Mastodon-shaped status, so it landed in a document nobody
  read.
  Then the cache was keyed on the post's raw text alone, so fixing the engine could not invalidate a
  stale answer. The key now carries a generation.
- The translation engine was chosen by measurement (#25, #29, #30, #31). Every candidate was raced on
  identical inputs from a Worker. The model the project shipped with turned out to be the worst of
  five, giving "White is delicious." for 白菜おいしいね, and was replaced. The English translation now
  leads and the author's own words follow it, per the owner's call.
- Language detection on top of script detection (#41, #42). Script detection is free and certain,
  and cannot see Spanish or Portuguese, so a caption in a Latin-script language now goes to a
  detector.
- Card colours were never read (#35). `theme-color` was spelled `property=` for the entire life of
  the feature; it is a standard HTML meta and takes `name=`. Every card had been falling back to
  Discord's default. The question was settled by a fixer that ships both spellings with different
  values, whose cards show the `name=` one.
- Facebook's ordinary post permalink was unroutable (#39, #40). The router knew Facebook's video
  shapes and no post shape at all, so `/story.php` offered a chooser between x.com and instagram.com
  and `/{owner}/posts/{id}` was "Not found". The same work fixed group-post media, which had been
  404ing since group posts shipped because the ref could not survive the wire.
- Meta share links leaked the sharer (#19, #20, #32). A resolved link forwarded the share token and
  its tracking parameters, which are minted per sharing act. Links are now stripped to an allowlist
  of the parameters that actually identify the post, because a denylist could not keep up with what
  Meta invents.
- YouTube cards were nearly empty (#37, #38): no description, no counts, and a 1970 date. The
  description had been arriving from the container all along and was dropped on arrival for want of a
  field to put it in, and the date was a deadline set below the time the extract takes.
- A quote-tweet lost its video (#28), a byline rendered as a bare `(@)` (#16), and an image post drew
  nothing at all when a degraded still was addressed at the video's dimensions (#17).
- Imgur albums and single photos (#17), and the four-image cap that never existed (the limit was
  misread from Mastodon's server-side rule).

### Changed
- The converter page grew from a placeholder into the site: a Discord-styled shell, a light and dark
  theme, the site it read the link as (correctable), share-code unfurling, and a preview of the
  actual card (#17, #18, #23, #24, #33, #36, #43).
- Two back-to-back merges race their deploys and the older one can win (#14), which was discovered
  the hard way. Wait for one deploy before merging the next.

### Notes
- Two zones serve the identical worker. The original hostname is kept alive because a link already
  pasted into a channel resolves only while its host does.
- The container is optional. Without it bound, video degrades to a cover image and every other card
  renders normally.
- Deploys have exactly one deployer, Cloudflare Workers Builds, watching `main`. `npm run deploy`
  refuses on purpose.
- A throwaway worker (`bakeoff/`) existed briefly to race the translation engines and was deleted
  once it had answered (#29, #31). It is in the git history and not in the tree, on purpose, because
  a measuring instrument left lying around becomes a service nobody owns.

---

## [0.11.0] - 2026-08-01

**Upgrading:** nothing to do.

### Changed
- The translation engine was chosen by measurement. A throwaway worker raced every candidate on
  identical inputs from a Worker. The model the project shipped with turned out to be the worst of
  five, giving "White is delicious." for 白菜おいしいね, and was replaced by `gemma-4-26b-a4b-it`.
  English now leads and the author's own words follow it. (#29, #30, #31)
- Language detection on top of script detection. Script detection cannot see Spanish or Portuguese,
  so a Latin-script caption is resolved by a detector rather than a heuristic, because guessing
  English-from-Spanish is how a "Translated from" marker ends up on an English post. (#41, #42)

### Fixed
- Card colours were never read. `theme-color` was spelled `property=` for the life of the feature; it
  is a standard HTML meta and takes `name=`. Every card had been falling back to Discord's default.
  Both spellings ship now, from one value. (#35)
- Facebook's ordinary post permalink was unroutable. `/story.php` offered a chooser between x.com and
  instagram.com, and `/{owner}/posts/{id}` was "Not found". The same work fixed group-post media,
  which had been 404ing since group posts shipped. (#39, #40)
- YouTube cards were nearly empty: no description, no counts, a 1970 date. The description had been
  arriving from the container all along and was dropped for want of a field to put it in. (#37, #38)
- The card preview landed, then had to be taught the stat order, the poster frame, the quoted post
  and the footer date, each caught by a side-by-side against the real card. (#33, #34, #36, #43)

## [0.10.0] - 2026-07-31

**Upgrading:** nothing to do.

### Added
- Translation. Non-English captions rendered in English beside the original. (#17, #25)
- The converter page. A Discord-styled shell with light and dark themes, the site it read the link as
  (correctable), share-code unfurling and a background mux warm-up. (#17, #18, #23, #24)
- Imgur albums and single photos, uncapped. The four-image limit never existed; it was misread from
  Mastodon's server-side rule. (#17)

### Fixed
- Translation now reaches the card at all. It was written to the OpenGraph head while Discord, for a
  post with media, reads the Mastodon-shaped status. Then the cache was keyed on the post's raw text
  alone, so fixing the engine could not invalidate a stale answer.
  (#21, #22, #26)
- Meta share links leaked the sharer. A resolved link forwarded the share token and its tracking
  parameters, which are minted per sharing act. (#19, #20)
- A quote-tweet lost its video (#28), and an image post drew nothing at all when a degraded still was
  addressed at the video's dimensions (#17).

## [0.9.0] - 2026-07-30

**Upgrading:** self-hosters create the new `mbedfx-media` R2 bucket, delete `fxeverything-media` once traffic moves, and list every route in `OWN_HOSTS`, which a test now checks.

Renamed to mbedfx, on mbedfx.app. PeerTube joined as the fourth fediverse platform, YouTube
learned to say when a video is age-restricted, and Facebook group posts became routable. (#5-#16)

The original zone is retained and still serves. A link already pasted into a Discord
channel resolves only while its host does, so cutting over would break every message
anyone has already sent. Retiring it is a later, separate decision.

- Four routes across two zones (`mbedfx.app`, `staging.mbedfx.app`, plus the two original
  hostnames). The response cache already keys on origin, so each hostname keeps its own
  rendered card and cannot serve another's urls. That property was added for the 2026-07-25
  apex cutover, and serving two zones now depends on it as well.
- `OWN_HOSTS` gained `mbedfx.app`, and a test now enforces the coupling. A fediverse ref
  names its own origin, so `/{own-host}/post/1` would induce the Worker to fetch
  itself back through the edge, where Cloudflare's default subrequest behaviour bypasses
  the zone's own WAF. Adding a route while forgetting `OWN_HOSTS` is a silent SSRF hole,
  because the domain serves normally and nothing fails. `test/smoke.test.mjs` now asserts
  every configured route is refused by `fetchableInstance`, verified to fail when the
  entry is removed. wrangler.jsonc had claimed this coupling before, but nothing made it true.
- The R2 bucket and analytics dataset were renamed, and neither migrates. R2 buckets cannot
  be renamed in Cloudflare: `mbedfx-media` is a new, empty bucket and `fxeverything-media`
  keeps its objects. That is safe only because every object in it is a regenerable mux
  artefact keyed by refKey, at the cost of each video muxing once more. Delete the old
  bucket once traffic has moved or it bills for storage nobody reads. Likewise
  `mbedfx_counters` starts at zero, and the history stays queryable in the old dataset.
- The response-cache namespace moved (`cache.fxeverything.internal` →
  `cache.mbedfx.internal`), which flushes every cached card. That is deliberate: the cached
  markup carries the old `og:site_name`, and the flush is what makes the rename visible.
- Dated docs under `docs/research/` and `docs/superpowers/` were not rewritten. They record
  what was designed and measured on specific days, including the literal commands run, so
  renaming inside them would falsify the record.

## [0.8.0] - 2026-07-29

**Upgrading:** nothing to do.

### Added
- The fediverse family: Mastodon, Pleroma, Akkoma, Misskey, Sharkey, Iceshrimp and PieFed, any
  instance, no per-instance configuration. (#4)

## [0.7.0] - 2026-07-27

**Upgrading:** nothing to do.

### Added
- Twitch clips, Lemmy and Pinterest. (#3)

### Fixed
- Instagram false-private and copyright-blocked reels, Facebook share links, the Twitter age
  gate (#1), and an Instagram carousel that served a square crop of a wider image (#2).

## [0.6.0] - 2026-07-26

**Upgrading:** nothing to do.

### Added
- Dailymotion, Streamable and Imgur, the yt-dlp tier, where the platform hands out no useful
  metadata surface and the container does the extraction.

## [0.5.0] - 2026-07-24

**Upgrading:** nothing to do.

### Added
- YouTube and Facebook.

## [0.4.0] - 2026-07-21

**Upgrading:** nothing to do.

### Added
- Twitter, Threads and Reddit.

## [0.3.0] - 2026-07-19

**Upgrading:** nothing to do.

### Added
- TikTok and Instagram, the first platforms needing a browser-shaped request, which is where
  "assert on content, never on status" was learned.

## [0.2.0] - 2026-07-18

**Upgrading:** nothing to do.

One Discord embed carries all four images, formatted text, and quote and reply context, by
advertising a Mastodon instance and letting Discord fetch the post as a Mastodon
`Status`. NOT YET VERIFIED IN A REAL DISCORD CLIENT; see the gate below.

- For a post with usable media, Discord now gets a head with zero `og:image`, a
  `rel=alternate application/activity+json` link and a `json+oembed` link. Discord
  takes the last path segment of the activity href and calls
  `GET /api/v1/statuses/{id}`, which returns a Mastodon Status carrying every image in
  `media_attachments`. `/_oembed/{id}` supplies the author line.
- Every platform, phase and decision here was derived from probing live FxEmbed and
  reading its MIT source, not from the docs. See
  `docs/research/2026-07-18-phase-2-mastodon-spoof-wire-spec.md`, where four things the
  original plan had wrong are recorded with the evidence that overturned them.
- The status id is pure digits with a nonzero leading sentinel, so it looks like a
  Mastodon snowflake and no layer can eat a leading zero by numeric normalization.
- `api`, `users` and `_oembed` are shape-matched with fallthrough and never reserved.
  `@api` is a live X account, so `/api/status/123` still routes as a real post, the
  same defect class Phase 1 had to fix for `/x/status/123`.
- Newlines use two U+FE00 per `<br>`, because Discord trims a bare blank line. Structural
  gaps use a bare `<br><br>`, which is how a user's blank line stays distinguishable.
- Counts live in the Mastodon `content` and the oEmbed `author_name`, and never in
  `og:description`. That pairing is the double-render trap.
- A quoted post's media is hoisted into the parent's attachments, so a quote-only post
  is no longer imageless. Parent indices are unchanged, and the change is purely additive.
- Telegram gets its own renderer: one image plus the richer text, no spoof. FxEmbed
  serves Telegram a mosaic composite, and not matching that is an accepted divergence.
- Text-only Discord posts stay on Phase 1's plain-og path, the one rendering a human has
  confirmed in a real client.

215 tests, `node --test`; `tsc --noEmit` clean. `megapenispoopenfarten.sex` untouched.

**REMAINING GATE (needs a human):** paste a multi-image Bluesky post into real Discord
clients, on desktop, Android and iOS. The embed debugger does not render these paths
faithfully. If the gallery does not appear, revert the gate's second operand in
`src/render/discord.ts`; the plan's native-multi-og fallback was never built.

## [0.1.0] - 2026-07-17

**Upgrading:** nothing to do.

The full request pipeline, proven end to end with the one non-adversarial platform.

- `classify` (UA → client class) → `route` (path → Route) → two-layer Cache API →
  `fetch` → `normalize` → `render`, all wired in `src/worker.ts`.
- Bluesky posts render a correct Discord embed. Verified live on staging: a real post
  produces `og:title`/`og:image`, and the `/_media/` route 302s to a real `cdn.bsky.app`
  image (HTTP 200, `image/webp`).
- Root replacement works for permalinks; ambiguous paths (`/mrbeast`) return a chooser,
  never a guess.
- Media is served via `/_media/{refKey}/{index}` → 302, never proxied. The refKey segment
  is percent-encoded so it survives edge/proxy colon-normalization.
- Bluesky HLS video renders as its thumbnail image, because Discord can't play `.m3u8`. Real
  playback deferred to Phase 2.
- Analytics are counters only: no URLs, post IDs, or IPs.
- Deployed to `staging.megapenispoopenfarten.sex`, a specific route that beats the fxtiktok
  `*.megapenispoopenfarten.sex/*` wildcard by specificity. `megapenispoopenfarten.sex` still
  serves the live `fxtiktok` worker, untouched, until the Phase 3 cutover.

95 tests, `node --test`; `tsc --noEmit` clean.

[Unreleased]: https://github.com/shamu4life/mbedfx/compare/v1.17.0...HEAD
[1.17.0]: https://github.com/shamu4life/mbedfx/compare/v1.16.0...v1.17.0
[1.16.0]: https://github.com/shamu4life/mbedfx/compare/v1.15.2...v1.16.0
[1.15.2]: https://github.com/shamu4life/mbedfx/compare/v1.15.1...v1.15.2
[1.15.1]: https://github.com/shamu4life/mbedfx/compare/v1.15.0...v1.15.1
[1.15.0]: https://github.com/shamu4life/mbedfx/compare/v1.14.7...v1.15.0
[1.14.7]: https://github.com/shamu4life/mbedfx/compare/v1.14.6...v1.14.7
[1.14.6]: https://github.com/shamu4life/mbedfx/compare/v1.14.5...v1.14.6
[1.14.5]: https://github.com/shamu4life/mbedfx/compare/v1.14.4...v1.14.5
[1.14.4]: https://github.com/shamu4life/mbedfx/compare/v1.14.3...v1.14.4
[1.14.3]: https://github.com/shamu4life/mbedfx/compare/v1.14.2...v1.14.3
[1.14.2]: https://github.com/shamu4life/mbedfx/compare/v1.14.1...v1.14.2
[1.14.1]: https://github.com/shamu4life/mbedfx/compare/v1.14.0...v1.14.1
[1.14.0]: https://github.com/shamu4life/mbedfx/compare/v1.13.1...v1.14.0
[1.13.1]: https://github.com/shamu4life/mbedfx/compare/v1.13.0...v1.13.1
[1.13.0]: https://github.com/shamu4life/mbedfx/compare/v1.12.3...v1.13.0
[1.12.3]: https://github.com/shamu4life/mbedfx/compare/v1.12.2...v1.12.3
[1.12.2]: https://github.com/shamu4life/mbedfx/compare/v1.12.1...v1.12.2
[1.12.1]: https://github.com/shamu4life/mbedfx/compare/v1.12.0...v1.12.1
[1.12.0]: https://github.com/shamu4life/mbedfx/compare/v1.11.1...v1.12.0
[1.11.1]: https://github.com/shamu4life/mbedfx/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/shamu4life/mbedfx/compare/v1.10.1...v1.11.0
[1.10.1]: https://github.com/shamu4life/mbedfx/compare/v1.10.0...v1.10.1
[1.10.0]: https://github.com/shamu4life/mbedfx/compare/v1.9.1...v1.10.0
[1.9.1]: https://github.com/shamu4life/mbedfx/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/shamu4life/mbedfx/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/shamu4life/mbedfx/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/shamu4life/mbedfx/compare/v1.6.2...v1.7.0
[1.6.2]: https://github.com/shamu4life/mbedfx/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/shamu4life/mbedfx/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/shamu4life/mbedfx/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/shamu4life/mbedfx/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/shamu4life/mbedfx/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/shamu4life/mbedfx/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/shamu4life/mbedfx/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/shamu4life/mbedfx/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/shamu4life/mbedfx/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/shamu4life/mbedfx/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/shamu4life/mbedfx/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/shamu4life/mbedfx/releases/tag/v1.0.0
