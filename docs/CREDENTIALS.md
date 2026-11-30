# Account pools for age-gated posts

For an age-gated post, Twitter answers a `TweetTombstone`, Instagram answers `"failure_reason":"MA"`
beside `"restricted_age":\d{1,3}`, and YouTube answers `age_limit: 18` with `formats: 0`. Each was
measured from a laptop and from the Worker's own egress: Twitter on 2026-07-19, `yt:G0sORVBL4kM` on
2026-07-30. That video returns a title, thumbnail, `duration=177` and `timestamp=1605871096` with
`formats: 0`. With no pool filled, those posts render `🔞 This post is age-restricted` over "Can't
preview age-restricted posts." in `#657786` (`src/render/index.ts:99`), which is the correct answer
when there are no accounts. A filled secret turns them into ordinary cards wherever the account can
open them, and changes nothing else. On YouTube that is decided per video, as "How YouTube decides"
below explains.

**A pool is for the age gate and for nothing else, and a PO token is not one of these.** An operator
arriving from yt-dlp's PO Token Guide will reasonably assume that a token provider belongs beside
these pools. It does not, and this was measured. On 2026-08-28 `/_clients` extracted one video with
six player clients from the production container and range-fetched each chosen format. Five of the
six served bytes with no token at all, including `tv_simply` and `mweb`, the two clients that guide
lists as requiring a GVS token. Ordinary YouTube playback from this egress needs no credential and no
token. Five minters were built and tested before that measurement existed, and every positive result
had an equally green no-token control.

## Throwaways only

Every account in a pool is eventually lost. Use a throwaway, never a personal or primary account. A
pooled jar is spent from Cloudflare's datacenter egress at whatever rate mbedfx sees traffic, and
that gets an account flagged, rate-limited or locked.

The exported `cookies.txt` is the credential. Whoever holds the file is that account, from any IP,
until the account's session is revoked, and revoking that session is the only thing that helps. A
fresh export does not invalidate a leaked copy, and nobody changes the password until somebody has
already noticed something is wrong (`.gitignore:51-53`). `.gitignore:58-65` covers `cookies.txt`,
`*cookies.txt`, `*.cookies`, `cookies*.json`, `accounts.json`, `*accounts.json`, `secrets.json` and
`*.secrets`. The patterns are slashless so they match at any depth, and `!accounts.example.json` at
`:70` keeps the example committable. Those eight arrived with the pools in `75c2e7a` on 2026-08-03;
`.dev.vars`, `.env` and `.env.*` matched none of them. A browser export lands in whatever directory
the terminal was already in, which is `container/cookies.txt` more often than the repo root.
`test/credentials.test.mjs` asserts that each path is ignored and that `accounts.example.json` is
not.

## Which platforms spend them

| Secret | Spent today | Where the gate is beaten | Fields an entry must carry |
|---|---|---|---|
| `YT_ACCOUNTS` | Yes, since `g10` | inside yt-dlp, `container/server.py` | `cookies` |
| `IG_ACCOUNTS` | Yes, on an age gate, since 2026-11-29 | in the Worker, `igLoggedIn` (`src/worker.ts`), one logged-in read per gated post. The container's Instagram mux takes a jar too | `cookies`, holding an Instagram `sessionid` |
| `X_ACCOUNTS` | No | `fetchWithCredentials`, `src/platforms/twitter/fetch.ts` | `auth_token` + `ct0` |

`fetchWithCredentials` returns `null` today, so `X_ACCOUNTS` is staged ahead of the logged-in
`TweetResultByRestId` call that would spend it. The seam stays empty on purpose: a half-built path
returns *something*, and a wrong answer from a logged-in request is what gets a pool flagged. A
gated tweet still fails once the secret is set, and each one increments `x`/`pool_unused`
(`src/worker.ts`) through `twitterAccounts()` (`src/credentials.ts:162`). That function keeps only
entries holding both `auth_token` and `ct0`, so an entry with only a cookie jar counts for nothing
there.

### Instagram

The Worker still finds Instagram's age gate without an account. Its own page fetch reads
`"failure_reason":"MA"` (`instagramAgeGate`, `src/platforms/instagram/normalize.ts`), and for a reel
that came back without its video, Instagram's oEmbed answer can call it age-restricted
(`instagramAudienceGate`). Only after one of those does the Worker spend an account, on one request:
`GET https://www.instagram.com/api/v1/media/{id}/info/` with that account's cookies
(`fetchInstagramLoggedIn`, `src/platforms/instagram/fetch.ts`). yt-dlp 2026.11.23 makes the same
request when it's logged in. If the answer is about the post, the card is an ordinary one. The video
plays from Instagram's CDN through `/_media/`, and the card isn't blurred. An ordinary post never
spends an account.

How often an account gets spent:

- Each Worker instance reads a gated post at most once every 15 minutes (`POST_TTL`) and keeps what
  came back in memory, card or not. Two views arriving together share one read.
- On a custom domain the whole colo shares that limit: a card sits in the post cache, and a read that
  drew no card leaves a marker there. Cloudflare documents working Cache API operations only for
  custom domains, so on `*.workers.dev` count on the per-instance limit alone.
- Each instance makes at most 3 reads a minute and 20 an hour, across all posts. `/_card` and
  `/_api/v1` are public, so anyone can name gated posts. Past the limit the 🔞 card goes out with no
  read, and `ig`/`login_capped` counts it. Real traffic was about 6 to 14 gated posts a day in late
  November 2026.
- The read gets whatever is left of the request's time budget, at most 2.5 seconds. With under half
  a second left it isn't made, and `ig`/`login_late` counts that.

Accounts take turns, starting from a random one. Sometimes Instagram's answer shows the session has
ended: a redirect to the login page, a checkpoint or a suspension, `login_required`,
`challenge_required`, or `require_login` without a rate-limit message. That post gets the 🔞 card,
`ig`/`login_dead` counts it, and that Worker instance skips the account for 15 minutes. `login_dead`
is the counter that tells you to replace an account. A rate limit ("Please wait a few minutes") and
an HTML page in place of JSON count as `ig`/`login_miss` instead. Instagram sends both to Cloudflare's
addresses whatever the account, and this repo has caught it serving 538-598 KB decoy pages at 200
on surfaces that need no account at all. `ig`/`pool_unused` counts every 🔞 card served while
`IG_ACCOUNTS` holds an account, so it should fall once the pool works. The query is "Are the account
pools working" in `docs/METRICS.md`.

None of this has been run against Instagram. The secret wasn't set on mbedfx.app when it shipped, so
the request, the shape of the answer and the signs of a dead session come from yt-dlp's and
instagrapi's source. Not yet measured:

- Whether Instagram answers the read from Cloudflare's addresses. yt-dlp sends it with Chrome's TLS
  fingerprint, which a Worker can't copy. The logged-out query goes out the same way in yt-dlp and
  does answer the Worker.
- Whether the video URLs in a logged-in answer play without the account's cookies. Discord fetches
  them with none.
- What Instagram says to an account that's alive but too young. The walls measured so far are 25+
  ("People under 25 can't see this content"), so give each throwaway a birthday more than 25 years
  back. An account under 25 will most likely show up as `login_miss` and no cards.
- How soon a session used from datacenter addresses in many cities gets a checkpoint.

#### After filling `IG_ACCOUNTS`

1. Check that each export holds a session cookie. This prints a count, never the cookie:
   `grep -c sessionid alt1-cookies.txt` should print 1.
2. Build `accounts.json` as in "Building the JSON" below, then push it:
   `npx wrangler secret put IG_ACCOUNTS -c wrangler.production.jsonc < accounts.json`, and
   `rm accounts.json`.
3. Paste an age-gated reel that nobody has pasted in the last half hour, since Discord keeps its own
   copy of a card for about that long. It should play, with no 🔞.
4. A day later, run "Are the account pools working" in `docs/METRICS.md`. `login_recovered` above
   zero means it works. The notes under that query cover the other `login_` columns.
5. Check that a card's picture links say nothing about the account. A picture's `/_media/` link
   answers with a 302 straight to Instagram's CDN, so the CDN URL from a logged-in answer is public in
   that `Location` header. Get the card's `og:image` with
   `curl -s -A 'Discordbot/2.0' https://mbedfx.app/reel/<code>/ | grep og:image`, run
   `curl -sI` on that URL and read the `location`. URL-decode and then base64-decode its `efg`
   parameter, and look through that and the `_nc_*` parameters for the account's numeric id (the
   `ds_user_id` line of your export; compare on your own machine and paste neither anywhere). If
   anything matches, those links have to be proxied instead of redirected, and that is a code change.
   Nobody has looked yet, because no logged-in answer exists to look at.

### How YouTube decides

`age_limit` can't say whether the jar worked. yt-dlp sets it from the video's own labels
(`isFamilySafe` and the page's age metas), signed in or not, so a jar that opens the video still
gets `age_limit: 18`. Until 2026-11-29 that number alone kept the 🔞 note on the card. That day,
with the pool filled, mbedfx.app showed the note for `yt:G0sORVBL4kM` while
`/_media/yt%3AG0sORVBL4kM/0` served a complete 176.54-second mp4 that the signed-in mux had stored.

The container's meta call now also reports `format_selected`: whether its format selection picked
something to download (`_format_selected`, `container/server.py`). The record keeps it as
`formatSelected`, `false` included. An age-restricted video plays when its record is `jarred`, says
`formatSelected: true`, and a jar is still configured (`ytJarPlays`, `src/worker.ts`). Anything else
keeps the note and the still picture: an answer fetched without cookies, a record from before the
field, a pool that has since been emptied, or a jar that went out and found nothing. The post stays
rated `adult` either way, which labels nothing on the card.

The first card for such a video is built before the signed-in lookup answers, so it can show the
note. While that lookup is outstanding, mbedfx keeps the card out of its caches (`/_api/v1` and
`/_card` say `pending`), so the next paste reads the lookup's record and plays. A message already
posted in Discord keeps the card Discord drew for it.

Emptying the pool walls these videos again on their next build. A post built while the jar was
configured can still be served from the post cache for up to 15 minutes, and in that window its
card can carry the note above a video that still plays from R2.

## Getting a cookies.txt

Use a browser extension that exports Netscape format; "Get cookies.txt LOCALLY" is the usual one. A
JSON cookie export will not work.

1. Open a private / incognito window.
2. Log into the throwaway account.
3. Open a new tab, then close the login tab.
4. Export cookies for the site.
5. Close the private window without logging out.

Logging out at step 5 invalidates the session just exported, and a jar of dead cookies fails exactly
as if the gate had never lifted. The private window also stops ordinary browsing in the main profile
from rotating that session out. Once a YouTube account is exported, stop using it in a browser:
YouTube rotates cookies, and a session used in two places tends to invalidate the older one.

### YouTube Premium accounts

**Never use a Premium account.** `9cab036` added this section on 2026-08-04, the first time this
file mentioned upload dates at all, and recorded the mechanism. yt-dlp picks its player clients from
the cookies, and a Premium session selects a set with no `web_safari` (checked against yt-dlp
2026.07.04's source). Only `web_safari` carries the timezone-bearing microformat that
`ytDateSeconds` (`src/worker.ts`) parses `timestamp` from. A free throwaway was safe because
`web_safari` sits in the same position in both the anonymous and the ordinary logged-in client
lists. A Premium jar made the intermittent missing-date bug permanent on every YouTube video, and the
card read as a broken extract.

Two changes since then have put that mechanism out of reach, so today this is a standing precaution
and not a live defect. Since 2026-08-18 the container names its own clients on both the mux and the
meta call (`player_client=web_embedded,tv_simply,mweb`, `YT_PLAYER_CLIENTS`,
`container/server.py`). That list replaces yt-dlp's default instead of extending it, so cookies
choose nothing, and no `web_safari` is asked for with or without a jar. On the rung above the
container, the date, description, duration and view count come from `youtubei/v1/player` first
(`fetchInnertube`, `src/platforms/youtube/innertube.ts`), which is cookie-free and touches no client
list at all. Both are reversible. `container/server.py` argues that dropping the client override
needs its own production measurement, and Innertube is refused often enough from Cloudflare's egress
that the container fallback is ordinary traffic (WEB answered 5 of 10 ids there on 2026-08-27). So
keep using a free throwaway. The warning this section supersedes, that any cookie jar worsened the
epoch bug, was never written here; the 1.9.0 entry in `CHANGELOG.md` records how yt-dlp's source
refuted it.

### Dead jars

**An expired jar is worse than no jar.** yt-dlp decides whether it is logged in from the presence of
cookies, never from whether they work, and this service records the same thing. `jarred` is set from
`'cookies' in body` (`youtubeMeta`, `src/worker.ts`), so it says a credential was sent, not that it
was accepted. A dead jar's extract selects no format, so it writes `formatSelected: false`, the same
record a live account that can't open the video writes, and that record is believed for the full 30
days. Putting working accounts in the pool afterwards heals nothing. Only a `META_GENERATION` bump
does, per "Rotating" below. This warning used to make a client-coverage argument as well; the pinned
`YT_PLAYER_CLIENTS` list above superseded it, because that list chooses the clients whatever the jar
says. Watch `pool_unused` after filling a pool. Since 2026-11-29 it counts only that
`formatSelected: false` record, so a rise means the jar went out and found nothing to download. A
dead jar is one cause. An account YouTube won't show the video to is another; whether a throwaway
needs its age confirmed for that hasn't been measured here. Rotate the jar out either way.

A jar that dies after it played a video leaves a different trace. The record still says
`formatSelected: true` for 30 days, and `jarAvailable` only checks that a jar is configured, not that
it works. So the card drops the note and offers the video, every mux fails, and the card shows the
cover picture until the retries give up and it says "The video couldn't be loaded here".
`pool_unused` doesn't count that; `yt`/`mux_gate` does. A pool that mixes live and dead accounts
does the same some of the time, because the lookup and the mux each pick an account at random.

## Building the JSON

Each secret is a JSON array of entries. A cookies.txt is multi-line and tab-separated, so
hand-pasting one into a JSON string means escaping every newline and tab. The commands below need
`jq`.

```sh
jq -n --rawfile a alt1-cookies.txt --rawfile b alt2-cookies.txt \
  '[{label:"alt1",cookies:$a},{label:"alt2",cookies:$b}]' > accounts.json
```

This prints the labels and no cookie values:

```sh
jq '[.[].label]' accounts.json
```

`accounts.example.json` in the repo root has the finished shape: two labelled entries, each jar
starting `# Netscape HTTP Cookie File`, and every value spelled `EXAMPLE-NOT-A-REAL-VALUE`.
`test/credentials.test.mjs` parses it with `parseAccounts` and fails if a value stops looking
invented.

## Pushing it

```sh
npx wrangler secret put YT_ACCOUNTS -c wrangler.production.jsonc < accounts.json
rm accounts.json
```

The `-c` is what sends this to mbedfx.app. Leave it off and wrangler reads the root
`wrangler.jsonc`, the generic config, whose Worker is `mbedfx-selfhost`. If that Worker doesn't
exist yet, wrangler would normally ask before creating it, but with the value coming from a file
there is no prompt and the answer defaults to yes. Either way the pool lands on `mbedfx-selfhost` and
wrangler prints `Success!`. Only the output line naming the Worker shows the mistake, and mbedfx.app
keeps the old pool. On your own deployment of the generic file, drop the `-c`.

`IG_ACCOUNTS` takes the same command. Twitter entries hold a session pair:

```json
[ { "label": "alt1", "auth_token": "...", "ct0": "..." } ]
```

Delete the cookie exports afterwards. Nothing encrypts them, and Cloudflare now holds the copy the
Worker reads. A Worker secret is per-Worker and encrypted at rest, and it cannot be read back from the
dashboard or the CLI, so no command reports what was set. To check a pool, use the `docs/METRICS.md`
recipe "Are the account pools working", which reads the analytics counters.

### Cached gate verdicts

Filling a pool needs no deploy, no TTL wait and no cache flush, and `wrangler secret put` does not
have to be timed against a merge. A gated record carrying no `jarred` flag counts as unmeasured
while `jarAvailable(env, 'yt')` holds (`ytGateUnmeasured`, `src/worker.ts`), and the next activity
callback asks the jar. The conditional shipped in 1.9.0 on 2026-08-04 (its entry in `CHANGELOG.md`)
as a refusal of the whole record. Since 2026-11-29 the record keeps its date and description and
only its gate is reopened. It adds no second bump.
Without it, filling a secret heals none of the gated records written while the pool was empty, and
`pool_unused` reports the fresh accounts as dead.

A gated record that is `jarred` but has no `formatSelected` counts as unmeasured the same way. Every
record written before 2026-11-29 is like that, and until then one was read as "signed in, still
walled", which yt-dlp's label never said. Reopening it costs one signed-in lookup per video, run
behind the response, and the lookup writes the field. With no pool no gate is reopened, so this isn't a
`META_GENERATION` bump either. It does need every container answer to carry the field, which is why
`RESOLVER_GENERATION` moved to `g18` with it: an instance on the old image answers without one.

`YT_META_TTL_MS` is 30 days (`src/worker.ts`; a record that says `isLive` expires in an hour
instead, which is the only exception and does not apply to a gate verdict). So every age-gated video
viewed before fill-day left a record saying `ageLimit: 18`, written by a jar-capable build with no
jar to send. Those were `g10` records, the generation the build of the day still wrote, so 1.8.0's
bump to `g10` retired nothing here. `metaCacheKey` (`src/worker.ts`) namespaces every record by
generation, and a bump would orphan these along with a month of good dates, descriptions and counts.

Three bumps have landed since, and the running build writes `g13`: `g11` on 2026-08-18 for the
player-client change, `g12` on 2026-08-28 with 1.11.0's single-extraction change, then `g13` the same
day. Each one paid that cost, so the pre-fill-day records are long gone. The `g13` bump was not spent
to invalidate a wrong record. It forced brand-new container instances out of a 501 outage, so keep
that outage in mind before reading a bump as evidence that the records were suspect. The 2026-08-29
split moved exactly that case to `RESOLVER_GENERATION`, where it costs no meta record.

Rotating a dead pool leaves the cached verdicts in place. A record whose signed-in extract selected
no format is treated as correct, because the extract was logged in and found nothing anyway. Only a
`META_GENERATION` bump (`metaCacheKey`, `src/worker.ts`) clears it, **not** `RESOLVER_GENERATION`.
Since the two split on 2026-08-29, `RESOLVER_GENERATION` renames the pooled container instances and
invalidates no meta record. They held the same value on the day they were split, so a reader coming
from an older copy of this page will find both saying `g13`, with no way to tell from the value alone
which one matters.

## When something is wrong

`parseAccounts` (`src/credentials.ts:83`) never throws, and every malformed secret becomes an empty
pool with nothing reported. It runs on the request path for ordinary posts too, where a stray comma
in a credential nobody has looked at for a month would otherwise 500 every card on that platform. If
filling a pool changes nothing, check the JSON first:

```sh
jq . accounts.json    # if this errors, so did the Worker, just quietly
```

- A non-array is not coerced: a bare `{…}` object is an empty pool (`src/credentials.ts:91`).
- An entry carrying neither `cookies` nor `auth_token` is dropped (`src/credentials.ts:109`), so
  `{"label":"alt1"}` is not an account. A pool of two with one bad entry runs as a pool of one, at
  twice the load on the survivor.
- An `IG_ACCOUNTS` jar with no `sessionid` for `instagram.com` isn't logged in, and the Worker skips
  it without asking Instagram. If no entry has one, every gated post counts `ig`/`login_nojar`. A jar
  exported after logging out, or exported from the wrong site, looks like this. `cookieHeaderFor`
  (`src/credentials.ts`) reads the jar the way yt-dlp does, which is looser than a browser: a cookie
  for `instagram.com` reaches `www.instagram.com` even where the export marks it host-only.
- yt-dlp rejects a jar whose first line is not `# Netscape HTTP Cookie File`, answering `does not
  look like a Netscape format cookies file` with no other symptom. `_CookieJar.__enter__`
  (`container/server.py`) prepends the line and adds a trailing newline.
- The jar is a `tempfile.mkstemp` file at 0600, unlinked in `__exit__` even when yt-dlp raises or
  times out (`_CookieJar.__exit__`, `container/server.py`). yt-dlp reads cookies from a path and has
  no argv form, and must not gain one here. argv is world-readable in `/proc` on this box, so a jar
  passed as a flag would be readable by every process in the container (`_CookieJar`'s own note,
  `container/server.py`).
- `--cookies` splices at `cmd[1:1]` in both `_mux_page` and `_meta_page`, fixed in
  `d2c0b85` on 2026-08-03. The first version spliced at a negative index and landed between `-o` and
  its value, producing `-o --cookies <path> <out> -- <url>`. yt-dlp read `--cookies` as the output
  template, so every jarred mux wrote to the wrong place, and the bug could not show until a pool was
  filled.

## Rotating

### When one secret is not enough

A Worker secret holds about 5.1 kB, and Cloudflare refuses a bigger one with code 10054. A YouTube
jar trimmed to its sign-in cookies is about 2.3 kB, so `YT_ACCOUNTS` fits two accounts. Put the
rest in `YT_ACCOUNTS_2` and `YT_ACCOUNTS_3`, in the same JSON shape. The Worker reads all three and
joins them into one pool (`OVERFLOW_SUFFIXES`, `src/credentials.ts`), and a broken overflow empties
only itself. `IG_ACCOUNTS_2`/`_3` and `X_ACCOUNTS_2`/`_3` work the same way.

Replace the whole array and push it again. `wrangler secret put` has no partial update, so one dead
account means re-pushing every entry, then bumping `META_GENERATION` per "Cached gate verdicts"
above.

Instagram needs no bump. Its logged-in read keeps nothing past the post cache and its marker, both
15 minutes, so a new `IG_ACCOUNTS` reaches every gated post within 15 minutes of the push.

`pickAccount` (`src/credentials.ts:138`) picks an account at random on each request. Round-robin
needs state the edge does not share between isolates, and taking the first entry puts the whole load
on one account. Instagram's logged-in read is the exception: each Worker instance starts at a random
account and then takes them in turn, skipping one it found dead in the last 15 minutes. It knows a
dead account by a hash of its cookies held in memory, and that hash goes nowhere else.

`label` is for the operator, to tell one throwaway from another between exports, and it is the only
field here safe to write down. The runtime never reads it and no counter carries it. The other
fields never reach a log line, an analytics blob, a cache key, an error body or a card: `count()`
(`src/analytics.ts`) accepts fixed enum strings only. `pool_unused` records, per platform, that a
jar was spent and the gate held. Instagram's `login_dead` records that some account died, never which one.
Making either per-account would put an account identifier where a log could reach. To find the dead
one, push the accounts one at a time and watch `login_dead`.
