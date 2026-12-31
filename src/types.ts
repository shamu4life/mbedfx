export type Platform = 'x' | 'tt' | 'ig' | 'th' | 'rd' | 'bs' | 'yt' | 'fb' | 'dm' | 'st' | 'im' | 'tw' | 'lm' | 'pn' | 'ms' | 'mk' | 'pt'

/**
 * Per-platform identity. Carries every field needed to both fetch the post and
 * rebuild its canonical URL. A bare {platform, id} cannot express Bluesky
 * (handle + rkey) or Instagram stories (user + id).
 *
 * Note `bs.handle` may be a DID (`did:plc:…`), which contains colons — see refkey.ts.
 */
export type PostRef =
  | { p: 'x'; id: string }
  | { p: 'tt'; id: string }
  | { p: 'ig'; kind: 'p' | 'reel' | 'tv'; code: string }
  | { p: 'ig'; kind: 'story'; user: string; id: string }
  | { p: 'th'; code: string }
  | { p: 'rd'; sub: string; id: string }
  | { p: 'bs'; handle: string; rkey: string }
  /** YouTube: the 11-char video id is the whole identity (watch / shorts / embed / live all share it). */
  | { p: 'yt'; id: string }
  /**
   * Facebook video. `kind` picks the url the container's yt-dlp is handed: 'watch' -> /watch/?v={id}
   * (also where /{page}/videos/{id} lands), 'reel' -> /reel/{id}, 'share' -> /share/v/{id} (id is the
   * opaque share code, which yt-dlp resolves). The video itself is a remux:{page}.
   */
  /**
   * `kind: 'group'` CARRIES A COMPOSITE ID, `{groupId}_{postId}` — the only fb kind whose url needs
   * two numbers. That spelling is Facebook's OWN historical post-id format, not an invention, and it
   * keeps refKey's `fb:{kind}:{id}` shape intact rather than adding a field every other arm ignores.
   * Both halves are digits, so the separator can never be ambiguous.
   */
  /**
   * `post` IS THE ORDINARY PERMALINK, added 2026-08-01 — /{owner}/posts/{id}, story.php and
   * permalink.php, all three spellings Facebook itself emits for one post. Its id is the composite
   * `{ownerId}_{postId}`, exactly mirroring `group`, because a Facebook post is identified by the
   * PAIR: story.php carries both as separate query params and neither alone names the post.
   *
   * It was missing, and its absence was not cosmetic: metashare's own comment already promised
   * "story.php / permalink.php  story_fbid + id  the post IS the pair" as a shape "the router already
   * parses", and stripMetaTracking preserves exactly those keys for it. The router never built its
   * half, so a resolved share code landed on a url nothing could route.
   */
  /**
   * `photo` IS A SINGLE PICTURE'S PERMALINK, added 2026-08-11 — and it is the ONE fb kind whose id is
   * a LONE number rather than the `{owner}_{post}` pair, because the photo's `fbid` alone names it.
   *
   * MEASURED FROM CLOUDFLARE EGRESS (wrangler dev --remote), 2026-08-11, over the six spellings
   * Facebook emits for one picture. Handed to Meta's embed plugin, all six return the SAME fragment:
   *
   *   /{page}/photos/{fbid}/                     74,474 bytes, the post
   *   /{page}/photos/pcb.{postId}/{fbid}/        74,502 bytes, the same post
   *   /photo.php?fbid={fbid}&set=pb.…&type=3     74,536 bytes, the same post
   *   /photo/?fbid={fbid}                        74,471 bytes, the same post   <- NO owner, NO set
   *
   * The last line is why the id is the fbid alone: the query spellings carry no owner at all, so a
   * composite id would have a hole in it on two of the six, and the fbid needs no company to resolve.
   * All six therefore converge on ONE cache entry instead of six.
   *
   * THE TRAILING NUMBER IS THE PHOTO, NOT THE POST, and building a `post` ref out of it would name
   * nothing: measured on the reported link, photo 1596906755391068 belongs to post 1596906778724399,
   * and on a second page photo 1632169048280519 belongs to post 1632169068280517. The two id spaces
   * look alike and are not the same number.
   *
   * TWO PICTURES OF ONE POST ARE TWO REFS, and that is accepted rather than fixed. Measured on a
   * four-photo post, fbid …900257527 and fbid …666570257660 return the same 86,865-byte fragment and
   * therefore the same card. They are two cache entries for one card, which costs a second fetch and
   * nothing else; collapsing them would need the parent post id, which the url does not carry.
   */
  | { p: 'fb'; kind: 'watch' | 'reel' | 'share' | 'group' | 'post' | 'photo'; id: string }
  /**
   * THE yt-dlp TIER — Dailymotion and Streamable. One opaque id is the whole identity on each (like
   * yt), because exactly ONE surface per platform is routable: no `kind` discriminator can earn its
   * keep. Both share the Facebook shape end to end — the card's metadata comes from the container's
   * `{page, meta:true}` (`yt-dlp -J`) and the video is a `remux: {page}` — so neither has a platform
   * fetcher that touches the network. Measured 2026-07-26: both extract, and both mux to a real
   * `ISO Media, MP4` file. Imgur WAS a third member and is no longer; see its own note below.
   *
   * NEWGROUNDS IS DELIBERATELY ABSENT. Every path 403s behind a JS challenge served by Newgrounds' own
   * proxy (`<title>NG Guard</title>`, /_guard/assets/main-*.js), INCLUDING the site root, independent
   * of UA and with no cookie set — yt-dlp cannot pass it because it cannot execute the guard's JS. That
   * was measured from a RESIDENTIAL host, which bot guards normally treat more favourably than
   * datacenter, so Cloudflare egress is very unlikely to be better. Its route shapes
   * (/portal/view/{digits}, /audio/listen/{digits}) are free and collision-proof, so adding it later
   * costs nothing — but it must not be half-added on the strength of an older measurement.
   */
  | { p: 'dm'; id: string }
  | { p: 'st'; id: string }
  /**
   * IMGUR LEFT THE TIER ABOVE, and the paragraph above no longer describes it. It kept the tier's
   * shape for as long as `.gifv` was the only routable surface; it now has three, because Imgur's own
   * JSON API turns out to answer for albums and stills that yt-dlp refuses outright:
   *
   *   ERROR: [Imgur] QAcLnaf: QAcLnaf is not a video or animated image   (measured 2026-07-31)
   *
   * That refusal is in yt-dlp's extractor, not in Imgur, so no amount of container work reaches a
   * photo. The API does, cookie-free, in one request — see platforms/imgur/fetch.ts.
   *
   * THE `kind` EARNS ITS KEEP THE WAY TWITCH'S DOES: the three surfaces need three different
   * canonicals (`/a/{id}`, `/gallery/{id}`, `/{id}`) and, for 'album' and 'gallery', a different API
   * endpoint — and canonical() runs in the ROUTER, long before any fetch could disambiguate them.
   * 'post' still covers gifv, animated and still singles alike, because the API reports which it is
   * and nothing upstream of the fetch needs to care.
   */
  | { p: 'im'; kind: 'post' | 'album' | 'gallery'; id: string }
  /**
   * A TWITCH CLIP, and clips ONLY — the slug is the whole identity, exactly like `yt`. The channel
   * segment in `twitch.tv/{channel}/clip/{slug}` is DECORATION: the GraphQL surface resolves by slug
   * alone, and `clips.twitch.tv/{slug}` (the share button's own output) carries no channel at all, so
   * putting it in the ref would make one clip mint two cache entries.
   *
   * VODS AND LIVE CHANNELS ARE DELIBERATELY ABSENT, not forgotten. A VOD (`/videos/{id}`) is HLS only
   * — there is no progressive mp4 to hand Discord — so it could be at best a cover still, and a
   * multi-hour VOD is not a remux candidate the way a 44-second clip is. A bare `/{channel}` is a
   * LIVE-STATE surface whose card is stale the moment the stream ends, and its name shape (lowercase,
   * 4-25 chars) is indistinguishable from the Twitter/Instagram handles the ambiguity chooser already
   * owns at depth 1. Both are honest notfound today; both are additive later.
   */
  | { p: 'tw'; kind: 'clip'; slug: string }
  /**
   * LEMMY — AND THE ONLY REF IN THIS UNION THAT CARRIES A HOSTNAME, which is a deliberate break from
   * every sibling above and needs its reason stated.
   *
   * Every other platform here is ONE site, so replacing the host is lossless. The fediverse is not
   * one site, and a Lemmy post id is LOCAL TO THE INSTANCE THAT SERVES IT: the same post is
   * sopuli.xyz/post/49387259 and lemmy.dbzer0.com/post/72978307. Ids are per-instance dense, so a
   * bare /post/{id} resolved against a default instance does not usually 404 — it returns a REAL BUT
   * COMPLETELY DIFFERENT POST. Measured 2026-07-27: 10 of 50 lookups in the shared dense id range,
   * and 2 of 12 current lemmy.world ids against lemmy.dbzer0.com. Roughly ONE IN FIVE, silently.
   *
   * That is the worst failure mode this project recognises, so the instance is part of the identity
   * and the URL must carry it. There is no default instance and there will not be one.
   *
   * `host` IS ATTACKER-SUPPLIED AND IS FETCHED. It is the only field in any ref that becomes the
   * ORIGIN of a request rather than a path component of a fixed one, which is why refkey.ts
   * shape-checks it (see FEDI_HOST) and platforms/lemmy/fetch.ts guards it again at the boundary.
   *
   * NO DEFAULT AND NO ALLOWLIST. An allowlist was the obvious answer and the precedent argues
   * against it: FixTweetBot hardcodes exactly ten Mastodon instances, and the fixer those ten point
   * at is now DEAD (connection refused on 443). A curated list rots and truncates a long tail that
   * is genuinely long — 481 instances in the public census.
   */
  | { p: 'lm'; host: string; kind: 'post' | 'comment'; id: string }
  /**
   * THE MASTODON-API FAMILY — the second host-carrying ref, and everything the 'lm' comment above
   * says about why the instance is part of the identity applies here unchanged.
   *
   * ONE REF FOR MANY SOFTWARES, deliberately. `/api/v1/statuses/{id}` is the de-facto standard of
   * the microblogging fediverse, so ONE client covers several products. That is why this arm names an
   * API rather than a product: calling it `mastodon` would invite a near-identical `pleroma` arm.
   *
   * WHAT IT ACTUALLY COVERS, measured 2026-07-28 against real permalinks rather than assumed from
   * the API's reputation — an earlier draft of this comment claimed GoToSocial and Pixelfed and was
   * WRONG about both, the same false-coverage mistake this project just spent two commits undoing
   * for PieFed:
   *
   *   Mastodon    ✅  200, id from the URL
   *   Pleroma     ✅  /notice/{id}; the flake id in the URL is verbatim the API id
   *   Akkoma      ✅  same
   *   Iceshrimp   ✅  answers BOTH this and the Misskey API
   *   GoToSocial  ❌  401 `token not supplied`, on 0.21 and 0.22, on two instances. Unsigned
   *                   ActivityPub is 401 too. There is no unauthenticated path; only its OG tags.
   *   Pixelfed    ❌  HTTP 500 carrying `{"error":"Unauthenticated."}` on pixelfed.social and a 302
   *                   to /login on pixey.org. (A 500 whose body is an auth error is a good reminder
   *                   why this project asserts on content, never on status.)
   *
   * The router therefore mints NO ref for a Pixelfed `/p/{user}/{id}` url: a shape that always fails
   * the liveness assert is worse than an honest notfound, because it looks supported.
   *
   * MISSKEY IS NOT IN THIS FAMILY — see the 'mk' arm below.
   *
   * FRIENDICA IS DELIBERATELY ABSENT even though it answers this API, because its URL does not carry
   * the id the API wants: the permalink is `/display/{guid}` while `/api/v1/statuses/` takes a
   * NUMERIC uri-id, and `/api/v1/search?resolve=true` — the documented way to map one to the other —
   * is 401 `This API requires login`. The mapping exists only inside the HTML page, so supporting it
   * means an HTML scrape rather than a URL derivation. Not worth it for the traffic.
   *
   * THERE IS NO `kind`. This family has exactly one addressable object — a status — where Lemmy has
   * posts and comments. A reply is a status too, so it needs no distinct arm.
   *
   * THE USERNAME IS NOT PART OF THE IDENTITY, verified rather than assumed: `/@anything/{id}` on
   * mstdn.social 302s to exactly the same `/redirect/statuses/{id}` as the true handle. Only the
   * trailing id is identity, so the ref carries no user — the same finding as Pinterest's slug.
   */
  | { p: 'ms'; host: string; id: string }
  /**
   * THE MISSKEY FAMILY — Misskey, Sharkey, Iceshrimp — read through `POST /api/notes/show`. The
   * instance-in-the-path reasoning from 'lm' applies here too.
   *
   * IT IS A SEPARATE CLIENT BECAUSE THE MASTODON ONE DOES NOT REACH THEM, measured rather than
   * assumed:
   *
   *   Misskey            `/api/v1/statuses/{id}` → 404 `UNKNOWN_API_ENDPOINT`. No compat layer at all.
   *   Sharkey 2025.4.7   404 `NO_SUCH_NOTE` for ORIGINAL notes while boosts succeed — the same split
   *                      on three separate instances over 60 notes (blahaj.zone 13/20,
   *                      transfem.social 6/20, woem.men 10/20 via the Mastodon API; 20/20 via
   *                      notes/show). The version correlation is measured; the cause is not.
   *   Sharkey 2025.5.2+  both APIs work.
   *   Iceshrimp         both APIs work.
   *
   * So `notes/show` is preferred for EVERYTHING Misskey-derived rather than trying the Mastodon
   * endpoint first: all three answer it, all three take the id straight out of `/notes/{id}`, and it
   * has no version hole to fall into.
   *
   * THE SHAPES DIFFER FROM MASTODON'S IN WAYS THAT MATTER, all handled in the normalizer: an
   * attachment's `type` is a MIME STRING (`image/webp`, `video/mp4`) rather than an enum, dimensions
   * live in `properties` and are `{}` for video, the body is `text` not `content` and is PLAIN TEXT
   * rather than HTML, the content warning is `cw`, and there is NO note-level sensitive flag — only
   * `files[].isSensitive`.
   */
  | { p: 'mk'; host: string; id: string }
  /**
   * PEERTUBE — the fourth host-carrying ref, and the reasoning in the 'lm' comment applies unchanged.
   *
   * IT NEEDS NO REMUX CONTAINER, and BOTH FILE SHAPES EXIST IN THE WILD — which is the part worth
   * writing down, because each of the two surveys that looked at this saw only one of them:
   *
   *     framatube.org      files[]: 1080p (185 MB), 480p 854x480 (25 MB), 360p, Audio only
   *     video.blender.org  files[]: 1080p, 480p, Audio only
   *     tilvids.com        files[]: **Audio only, and nothing else**
   *                        streamingPlaylists[0].files[]: 1080p, 360p (33 MB), 144p — FRAGMENTED
   *
   * Whether an instance publishes progressive "web videos" at all is an ADMIN SETTING, so neither
   * shape can be assumed. Both are served, because both are real mp4s:
   *
   *     progressive (framatube 480p)  206, video/mp4, `ftypisom`, ranges honoured
   *     fragmented  (tilvids 360p)    206, video/mp4, `ftypiso5`, ranges honoured, and ffprobe
   *                                   decodes it as h264 + aac — a CMAF mp4, not a manifest
   *
   * So PeerTube is a DIRECT-SERVE platform like Pinterest, not a container one. The HLS MASTER
   * (`playlistUrl`, an .m3u8) is still ignored: Discord cannot play a manifest, and advertising one
   * as og:video is the dead-player defect fixed in Phase 1. Only the per-rendition mp4s are used.
   *
   * THE ID IS THE shortUUID OR THE UUID. Both address the same video through
   * `/api/v1/videos/{idOrUUID}`, and so does the numeric id — verified byte-identical bodies for all
   * three. Only the two that appear in a pasted URL are routed.
   *
   * LIVE STREAMS AND PLAYLISTS ARE DELIBERATELY ABSENT. `isLive` has no file to serve and its card
   * would be stale the moment the stream ends; `/w/p/{id}` is a playlist, a different object with no
   * single video to embed.
   */
  | { p: 'pt'; host: string; id: string }
  /**
   * A PINTEREST PIN. The numeric id is the whole identity: Pinterest itself IGNORES the slug in
   * `/pin/{slug}--{id}/` (verified — an invented slug returns the same pin), and every regional
   * domain serves the same id, so neither belongs in the ref.
   *
   * `pin.it/{code}` IS STILL ABSENT FROM THIS REF, though it routes now. It is an opaque short code
   * that names no pin until a network hop resolves it, so it rides the 'shortlink' Route (spelled
   * `/pin.it/{code}`, because a host swap alone collapses it to the bare /{code} the ambiguity chooser
   * owns) and only the resolved numeric id ever reaches this arm. Until 2026-11-25 it was refused
   * outright because no live code had been captured to measure the success path; the owner's report
   * supplied one. See router.ts pinShortlink().
   */
  | { p: 'pn'; id: string }

/**
 * AN ACCOUNT, NOT A POST — and it is a separate type from PostRef rather than a new arm of it,
 * which is the first of the two decisions this feature turns on.
 *
 * A PostRef names something that was published once and never changes. An account is a LIVE
 * surface: its counts move every minute and its bio moves whenever the owner edits it. The
 * machinery hung off PostRef assumes the first — the post cache stores a normalized Post for
 * POST_TTL, /_media/ hands Discord a url whose bytes are expected to be stable, and the Mastodon
 * spoof turns a refKey into a status id. None of that is right for a profile, and pretending
 * otherwise is how a card ends up promising numbers that were true fifteen minutes ago.
 *
 * IT ALSO KEEPS refkey.ts ALONE. refKey/parseRefKey are the security boundary for what crosses
 * the wire and comes back, and their kind lists are allowlists; a profile mints NO refKey at all
 * (see render/profile.ts for why the avatar needs no /_media/ hop), so nothing new crosses that
 * boundary and its allowlists are untouched. A profile arm on PostRef would have had to be added
 * there, and forgetting it is silent — the `fb:group:` scar.
 *
 * ONE PLATFORM TODAY, spelled as a literal so a second is a deliberate type change rather than a
 * widening nobody reviews. See router.ts's profile() for the measurement that made Bluesky the
 * only member.
 */
export type ProfileRef = { p: 'bs'; handle: string }

/**
 * WHAT A PROFILE CARD IS ALLOWED TO SAY. Every field is either measured from the platform's own
 * payload or ABSENT — there is no field here whose value can be inferred, and that is the second
 * decision this feature turns on.
 *
 * WHY IT IS NOT A `Post` WITH THE HOLES FILLED IN. Post makes two demands a profile cannot meet
 * honestly:
 *   - `createdAt: Date` is REQUIRED, and a profile has no post date. Reusing the field would put
 *     either the account's join date (a different thing, mislabelled) or `new Date()` (a
 *     fabrication) on every card.
 *   - `counts` is {likes, reposts, replies, views} — engagement on ONE post. Followers, follows
 *     and post totals are none of those, and mapping followers onto `likes` to reuse the renderer
 *     would print a number under an emoji that means something else.
 * Both are the kind of "plausible value filling a hole" this project forbids on the card, so the
 * type refuses to have the holes.
 *
 * EVERY COUNT IS OPTIONAL, INDIVIDUALLY. A platform that publishes followers and not posts gets a
 * card with followers and no posts line, rather than a zero. `0` is a real answer (a new account
 * genuinely has 0 followers) and is rendered as one; `undefined` means nobody told us.
 */
export type Profile = {
  ref: ProfileRef
  canonical: string
  /** The handle as the PLATFORM spells it, which is not always what the url carried (a DID resolves). */
  handle: string
  /** The display name. Empty string when the account has none — never backfilled from the handle. */
  name: string
  /** The bio, plain text. Empty when the account has none. */
  bio: string
  /**
   * The avatar, as an ORIGIN url rather than a /_media/ one — the only place in this codebase that
   * does that, and it is admitted only under the allowlist in normalize (see there). Absent means
   * the account has no avatar, never a placeholder.
   */
  avatar?: string
  /**
   * WHEN THE ACCOUNT WAS CREATED, and only when the platform states it. This is NOT a post date and
   * is never rendered as one; the card says "joined". Absent on any platform that does not publish
   * it, which is why it is optional rather than defaulted to the epoch — the 1970 card is a defect
   * this project has already shipped once.
   */
  createdAt?: Date
  counts: { followers?: number; following?: number; posts?: number }
}

export type Media = {
  kind: 'image' | 'video' | 'gif'
  /**
   * Origin CDN URL as of this Post's fetch. May be signed and expiring; staleness
   * is bounded by the Post cache TTL plus the /_media/ 302's max-age.
   * Never emitted to a client — always via /_media/{refKey}/{index}.
   */
  url: string
  w: number
  h: number
  duration?: number
  alt?: string
  /**
   * THE POSTER FRAME OF A VIDEO — a still IMAGE, never the video itself. Same staleness bound
   * and the same never-raw rule as `url`: it reaches a client only as /_media/{refKey}/poster{i}.
   *
   * Mastodon's `media_attachments[].preview_url` on a video attachment is this picture, and
   * getting it wrong is a MEASURED defect rather than a theoretical one (2026-07-19). The Phase 2
   * mapper set preview_url = url for every attachment; on an image that is harmless — an image is
   * its own poster — but on a video it told Discord to fetch a poster and handed it mp4 bytes,
   * and Discord answered by dropping the rich activity card back to the plain OpenGraph one.
   * Production fxtiktok's own payload sends a real cover image here and keeps the card.
   *
   * OPTIONAL, and its absence must degrade to an OMITTED preview_url rather than to `url` —
   * falling back to the video is the defect itself and must not survive as a fallback.
   */
  poster?: string
  /**
   * THE POSTER'S OWN PIXEL SIZE, which is NOT the video's and is only needed when the two differ.
   *
   * THE DEFECT THAT REQUIRES IT, reported 2026-07-31 on yt:Jky5ZXI0axc — "not a single one has
   * generated a card", across four url spellings. Every piece worked in isolation: the spoof carried
   * one attachment, `/_media/{key}/poster0` 302'd to a real 20,338-byte JPEG. What was missing was
   * `meta.original`, and mastodon.ts omits that block when the dimensions are unknown. Discord will
   * not lay out an IMAGE attachment it has no size for, so it drew nothing at all.
   *
   * The zero came from YouTube by design: a remux video carries `w: 0, h: 0` so Discord reads the
   * muxed mp4's real dimensions and a Short plays portrait without a per-surface hint. That is right
   * for the VIDEO and wrong for the STILL settleMux degrades it to, which copied `w`/`h` straight
   * across and inherited 0x0. Compare Pinterest, whose plain image carries 1152x620 and renders.
   *
   * Set it wherever the poster's size is known independently of the video's; the degrade prefers it
   * over `w`/`h`. Absent means "same as the video, or unknown", which is the old behaviour.
   */
  posterW?: number
  posterH?: number
  /**
   * A video that is NOT a directly-playable url — it is DASH/HLS or a yt-dlp page that a bare fetch
   * cannot serve as og:video. When present, the /_media/ route resolves it to a progressive MP4 via
   * the media-resolver container (cached in R2) instead of 302-ing to `url`; `url` stays the plain
   * source. Either explicit tracks we already extracted (`video` [+ `audio`]) or a `page` for yt-dlp.
   *
   * SAFE WHEN THE CONTAINER IS ABSENT: liveFetchPost downgrades a remux video to its poster still
   * when the MEDIA_RESOLVER binding is unset, so a deploy without the container renders the cover
   * rather than a dead player — the same behavior the DASH/HLS platforms had before playback existed.
   */
  /**
   * `file` IS A FINISHED MP4 that needs no container: the Worker copies it into R2 (copyFinished, worker.ts), and
   * whatever stands beside it is the fallback. Only a Facebook page gives one (since 2026-12-31).
   */
  remux?: { video?: string; audio?: string; page?: string; file?: string }
  /**
   * "THERE IS NO FINISHED FILE BEHIND THIS `remux` — IT IS STILL BEING BROADCAST, OR HAS NOT STARTED."
   *
   * The sibling of `duration` for settleMux's refusals, and it exists because duration cannot express
   * this state: an unfinished broadcast reports a length of ZERO, so it is not over any ceiling and
   * the over-ceiling arm waved it through. The container then refuses it on its own
   * `--match-filter "duration<?1500 & !is_live"`, the card degrades, a degraded card is not cached,
   * and the whole 1.7s round trip repeats on every render forever — measured on yt:xDWQ3LkccY8 (Sky
   * News, permanently live), which sat pinned at `muxing: true` and never cached.
   *
   * PERSISTED, unlike `posterOnly`: it is set by the normalizer, so it rides the post cache and the
   * next render refuses the mux without asking anything. That also bounds how wrong it can be — a
   * stream that ends is re-fetched at POST_TTL and the fresh verdict wins (see worker.ts's yt arm).
   *
   * Only ever set on a video that still carries its `remux`. settleMux's degrade carries it onto the
   * still (worker.ts's stillOf) so a later overlay can still see WHY that entry is a picture;
   * withResolver's does not, and does not need to — with no container bound there is no mux to
   * refuse, and the note is already in `text` by then.
   */
  live?: true
  /**
   * "THIS VIDEO IS AGE-GATED, SO NO FINISHED FILE CAN EVER BE PRODUCED FOR IT." The sibling of
   * `live`, added 2026-09-12, and it exists because the two refusals are the same shape: an entry
   * carrying a `remux` that settleMux must not dispatch and that nothing may promise.
   *
   * REPORTED BY THE OWNER: an age-gated video drew a PLAY BUTTON that played nothing. Measured on
   * yt:G0sORVBL4kM the same day, and it was two defects stacked on one entry:
   *
   *   activity doc  type:"video"  url .../_media/yt%3AG0sORVBL4kM/0  meta:null
   *   GET that url  ->  HTTP 503, 0 bytes, permanently
   *   GET poster0   ->  302 to i.ytimg.com/.../hqdefault.jpg, fine
   *
   * So Discord drew a player over a slot that can never answer — and with `meta:null` it had no
   * dimensions to lay the attachment out with either, which is the second half of the report ("the
   * gallery has nothing"): types.ts's own 2026-07-31 measurement is that Discord "will not lay out an
   * IMAGE attachment it has no size for, so it drew nothing at all".
   *
   * WHY IT COULD NOT BE INFERRED FROM WHAT WAS ALREADY THERE. `duration` cannot express it (an
   * age-gated video has a perfectly ordinary length, which is exactly why promisable() waved it
   * through), `live` is false, and `adult` (spelled `sensitive` until 2026-11-29) is a POST-level
   * flag about content, not an entry-level statement about playability. /_api/v1 already showed the correctly degraded still,
   * so the fact was reachable — just not on the seam Discord reads.
   *
   * WHY THE VIDEO CAN NEVER PLAY, so nobody re-opens it: yt-dlp's age-gate bypass died in 2024.10.22
   * and `tv_embedded` was deleted in 2026.01.31. A partial `web_embedded` bypass survives only for
   * videos whose uploader allows embedding. PO tokens are irrelevant — they address a different
   * error. See AGE_NOTE in platforms/youtube/normalize.ts.
   *
   * "WITHOUT A CREDENTIAL" IS THE QUALIFIER THAT MATTERS, corrected 2026-11-29. With YT_ACCOUNTS set the
   * jarred mux DID play the measured video: production held a complete 176.54 s mp4 for it while this
   * flag kept refusing it. So the flag is now set only for a WALLED video (normalize.ts ytWalled):
   * age-restricted and not known to play through the jar. One the jar plays carries no flag at all
   * and muxes like any other video, while the post stays rated `adult`.
   *
   * PERSISTED and set by the normalizer, exactly like `live`: it rides the post cache, so the very
   * first render refuses the mux with no container call, and a gate that is lifted is re-fetched at
   * POST_TTL. Carried onto the still by stillOf for the same reason `live` is — a later overlay can
   * still see WHY that entry is a picture.
   */
  gated?: true
  /**
   * "THIS ENTRY'S BYTES ARE AT /_media/{refKey}/poster{i} — NOT AT /_media/{refKey}/{i}."
   *
   * Set by exactly ONE line: settleMux's DEADLINE degrade, which turns a `{page}` remux VIDEO into
   * its poster STILL *without moving it in the array*. The /_media/ route re-derives the post from
   * the cache, and a degraded card is deliberately not response-cached, so the route still finds the
   * remux VIDEO at that index, tries the mux again, fails again, and answers 503 no-store. Measured
   * on yt:Jky5ZXI0axc (1431s, over the container's MAX_SECONDS): `/0` -> 503 while `/poster0` -> 302
   * -> i.ytimg.com/vi/Jky5ZXI0axc/hqdefault.jpg. The card was naming the wrong one of two
   * already-correct urls, so Discord fetched an IMAGE url that 503s: no picture, no player.
   *
   * A FIELD, NOT A ROUTE CHANGE, and that is the whole safety argument. Nothing here alters what any
   * url ANSWERS: `{i}` stays video-bytes-or-503 forever (serveMuxed/notReady, the 2026-07-24
   * poisoned-url rule) and `poster{i}` stays an image-or-404 forever (router.ts's poster matcher
   * allows IMAGE extensions only, so `poster0.mp4` 404s). The two url classes stay disjoint across
   * the degrade and back, which is exactly what Discord's per-url media cache needs.
   *
   * withResolver's BINDINGS degrade MUST NOT SET IT. That rewrite runs inside getPost, so the
   * /_media/ ROUTE sees the same degraded entry and the bare `{i}` already resolves to the poster
   * there (pinned by test/media-resolver.test.mjs's "resolver absent … 302 to the thumbnail") — and
   * that degrade DROPS `poster`, so a poster slot would read a field that is not there and 404.
   * The two degrade shapes differ deliberately; see the comment at each site.
   *
   * READ DEFENSIVELY AND NEVER TRUSTED ALONE: bytesIndex also requires a string `poster` and a
   * non-video `kind`, because deserializePost validates nothing about media[] and pickMedia's poster
   * branch has NO FALLBACK TO m.url — a slot minted for an entry without a poster is a guaranteed
   * 404, the og:image=".../undefined/avatar" scar. Not persisted today either: both degrades run
   * after the post cache is written.
   */
  posterOnly?: true
  /**
   * "A MUX FOR THIS ENTRY IS RUNNING, AND THE ACTIVITY DOCUMENT IS GOING TO PROMISE THE VIDEO."
   *
   * Set by settleMux's deadline degrade, on the STILL, when promisable() holds (src/muxpolicy.ts).
   * The head and the document are two independent renders of one post, and the head must tell
   * this still from the three others that look identical — the live rewrite, the over-ceiling
   * rewrite, and withResolver's no-container degrade all produce a `posterOnly` still, and only
   * this one has a video coming. renderSpoof reads it to stand the stock player down and keep the
   * activity link (src/render/discord.ts). Transient like `posterOnly`: never persisted.
   */
  pendingMux?: true
  /**
   * "THIS ENTRY IS ANOTHER POST'S MEDIA, AND ITS BYTES ARE AT THAT POST'S /_media/ URL."
   *
   * Set by exactly one function, worker.ts tagLinked, at RENDER time, on the entries a Reddit link post
   * borrows from the post it links to (Post.link). render/embed.ts mediaUrl reads it, so every url any
   * head, the API or the converter mints for the entry names `ref`'s key and `index`, and the /_media/
   * route, the mux, its R2 object and the cookie pool all see the linked post exactly as a direct paste
   * of its url would. The borrowing post's own key is never used for it, so no url under that key ever
   * changes kind.
   *
   * Never persisted: composition runs after the post cache is written, on a copy. A cached entry that
   * somehow carries it is still only read through mediaUrl, which mints a url the /_media/ route parses
   * through the same refKey allowlist as any other.
   */
  via?: { ref: PostRef; index: number }
}

/**
 * Everything /_media/{refKey}/{…} can address. Named once, because four modules spell it and a
 * fifth parses it off the wire: router.ts mints it, embed.ts's mediaUrl serializes it, media.ts's
 * pickMedia resolves it, and the renderers pass it through.
 *
 *   number            media[i] itself — the picture, or the video file
 *   'avatar'          the author's avatar
 *   {poster: i}       media[i]'s POSTER FRAME, a still image (see Media.poster)
 *
 * The poster form is an OBJECT rather than a string so it cannot be confused with either sibling
 * by any consumer: `typeof === 'number'` and `=== 'avatar'` both stay total, and a `{poster}` that
 * reached a numeric path would be a type error rather than a silently-coerced index.
 */
/**
 * ONE VIDEO'S MUX, HANDED TO SOMETHING THAT IS ALLOWED TO TAKE LONGER THAN A REQUEST.
 *
 * WHY THIS TYPE EXISTS AT ALL — the defect it closes, measured 2026-08-23. Every mux was dispatched
 * through `ctx.waitUntil`, and Cloudflare documents that as a HARD 30-SECOND ceiling, shared across
 * every `waitUntil` in the same request: "If any Promises have not settled after 30 seconds, they are
 * canceled." The container was allowed 180s then (PROC_TIMEOUT + 60; it is MUX_PAGE_TIMEOUT = 360s
 * now, split out 2026-08-29 once the alarm made that wall reachable at all) and the duration filter
 * admits 1500s of video, so there were THREE ceilings and only the smallest was ever real. A cancelled
 * attempt left NOTHING behind — the container buffers the whole file before sending a byte, and it
 * writes to a fresh `mkstemp` with `--force-overwrites` — so every re-paste restarted at byte zero.
 * That is the reported "a 10-minute video took nearly ten minutes to warm": a repeated 30-second
 * lottery, throwing away 100% of its bytes on every losing roll.
 *
 * A Durable Object alarm handler gets 15 MINUTES (Cloudflare's documented limit, the same as a cron
 * trigger and a queue consumer), which is 30x the old budget and still past the container's own
 * page-mux wall — 180s when this was written, MUX_PAGE_TIMEOUT (360s) now, so the margin went from
 * 5x to 2.5x. This is what crosses that boundary, so it must be plain JSON.
 *
 * NO CREDENTIAL AND NO PLATFORM RIDE HERE, deliberately. Both are re-derived from `slotKey` at the
 * far end (parseRefKey, then jarPlatform), because a cookie jar serialized into Durable Object
 * storage is a session sitting at rest for the life of the job — and the pool is picked from at
 * random per call anyway, so a stored one would also be stale.
 */
export type MuxJob = {
  /** The R2 key the muxed mp4 lands at (`mux/{refKey}/{index}`), and the runner's own DO name. */
  key: string
  /** `refKey(ref)` — the container slot, and what the platform and credential pool are re-derived from. */
  slotKey: string
  /**
   * What to mux from. A `page` is preferred over resolved track urls when both exist: those urls are
   * bound to the egress IP that resolved them and expire in hours, and this job may not run for
   * minutes. See Media.remux.
   */
  source: NonNullable<Media['remux']>
}

export type MediaIndex = number | 'avatar' | { poster: number }

export type Post = {
  /** Identity AND platform. Use ref.p; there is deliberately no `platform` field. */
  ref: PostRef
  canonical: string
  author: {
    name: string
    handle: string
    url: string
    /** Same staleness bound as Media.url. Renderers MUST emit /_media/{refKey}/avatar. */
    avatar?: string
  }
  /**
   * A headline distinct from the body — Reddit posts have one, and future link/article/video cards
   * will too. Renderers draw it as a BOLD leading block above `text`; platforms with no title concept
   * (Twitter, Bluesky, …) leave it undefined and render exactly as before. Not identity: a title can
   * be empty, change, or be absent, so it never enters the ref or a cache key.
   */
  title?: string
  text: string
  /**
   * THE URL A LINK POST POINTS AT — a Reddit post whose content is a YouTube video, a tweet, a clip.
   * Set by the Reddit normalizer only, from what the poster submitted, and never by anything a renderer
   * draws: the worker reads it at render time (src/linkref.ts linkedRef, worker.ts linkedFor) to give
   * the card the LINKED post's own media under the linked post's own /_media/ key. Untrusted: it comes
   * from whoever posted, so it reaches a fetcher only as a ref route() minted for a fixed-origin platform.
   */
  link?: string
  /**
   * THE WHOLE POST IS TAGGED A SPOILER, which Reddit draws blurred under "This post may contain spoilers."
   * Set by the Reddit normalizer only, which has already replaced the body with `[spoiler]`, so no surface
   * can show the text. Renderers read this to keep the MEDIA out of sight as well: the activity document
   * marks the status `sensitive`, Mastodon's blur, which Discord is being tried on (the owner's call,
   * 2026-10-11), and the Discord head names no picture or video of its own (render/discord.ts).
   *
   * NOT `adult`, which says the platform rates the content 18+, and not `sensitive`, which is a warning the
   * author wrote. A spoiler gives a story away, and the API publishes the three separately so none is read as
   * another.
   */
  spoiler?: true
  /**
   * Required, so a post with no known date carries `new Date(0)`: the epoch means "unknown" here, never
   * 1970. Read it through render/embed.ts knownDate, which every surface that publishes a date shares.
   */
  createdAt: Date
  media: Media[]
  counts: { likes?: number; reposts?: number; replies?: number; views?: number }
  /** Depth-limited to exactly 1: post.quote.quote is always undefined. */
  quote?: Post
  /** Depth-limited to exactly 1: post.replyTo.replyTo is always undefined. */
  replyTo?: Post
  /**
   * THE POST CARRIES A CONTENT WARNING: one the author wrote, media they marked sensitive, or Bluesky's
   * `graphic-media` label. Set by the Mastodon-API and Misskey normalizers (a CW, sensitive media) and by
   * Bluesky's (graphic-media, whoever applied it; bluesky/normalize.ts says why), and false everywhere
   * else. The cards label it `[sensitive]` (render/embed.ts isSensitive), and do not blur it: the activity
   * document asks for Discord's blur on a spoiler only.
   *
   * NARROWED 2026-11-29, ON THE OWNER'S DECISION. Until then it also carried every platform's adult rating,
   * and every such post was labelled. Those ratings moved to `adult`, which no card draws. A content
   * warning stays here, because it can hide a plot point, a death or anything else the author chose to
   * fold away, and the owner was asked only about 18+ ratings.
   */
  sensitive: boolean
  /**
   * THE POST CARRIES AN 18+ RATING, set by the platform or by the poster through the platform's own flag:
   * YouTube's age restriction, Instagram's and X's age gates (on a post a logged-in read drew), Reddit's
   * and Lemmy's NSFW flag, X's possibly_sensitive, Bluesky's porn, sexual and nudity labels, Imgur's
   * mature flag, PeerTube's NSFW
   * flag, Twitch's sexual-themes and drugs labels. Each normalizer that reads one sets this. Only Bluesky
   * can set `sensitive` beside it, for a post that also carries graphic-media.
   *
   * NO CARD DRAWS IT, the owner's call of 2026-11-29: an 18+ post unfurls in Discord like any other post,
   * with no blur and no `[sensitive]` label. /_api/v1 still publishes it, as `adult` and folded into its
   * `sensitive`, so a consumer that filters adult content keeps working (worker.ts contentFlags).
   *
   * IT STILL STEERS ONE CHOICE THAT IS NOT A LABEL: the stock YouTube player is never offered for an
   * age-restricted video, because YouTube's embed answers it with a sign-in wall (render/embed.ts
   * stockState).
   *
   * OPTIONAL, `true` or absent, like `spoiler`, so the normalizers that have no rating to read did not
   * change. Read it through render/embed.ts isAdult: a cache record is not a normalizer's output.
   */
  adult?: true
}

export type ClientClass = 'discord' | 'telegram' | 'other-bot' | 'human'

/**
 * WHICH WAY A MULTI-ITEM GALLERY IS RENDERED. A property of the RENDER, never of the post — the
 * normalizers keep emitting the true `kind` for every entry and /_api/v1 keeps publishing it, so
 * this changes what one card looks like and nothing about what was fetched. That boundary is why it
 * keys the RESPONSE cache and not the post cache (see cache.ts).
 *
 *  'videos' — the DEFAULT since 2026-09-11. The first usable video is promoted to the front of
 *             media_attachments as a real `type:'video'` so Discord draws a player; every other
 *             video still flattens to its poster still, and the content body carries a fixed-prose
 *             note that the post holds more.
 *  'stills' — the behaviour that was the unconditional default from 2026-07-20 to 2026-09-11: every
 *             video in a multi-item gallery becomes its poster still, so every item is visible and
 *             none of them plays, marked by "🎬 Contains video — tap to watch".
 *
 * WHY 'videos' CANNOT MEAN "all of them". Measured 2026-07-20 and unrevised: "a 10-video post drew
 * a single player" and "DISCORD KEEPS THE TYPE OF THE FIRST ATTACHMENT". One player is the whole
 * inventory; promoting a second buys nothing and would reinstate the Imgur multi-mux latency bug
 * (imgur/normalize.ts). The note is what covers the difference.
 *
 * A SINGLE-ITEM POST IGNORES THIS ENTIRELY. galleryHasVideo requires usableCount > 1, so a lone
 * reel or TikTok renders its real player under both modes — the load-bearing line mastodon.ts says
 * must not move.
 *
 * THE DEFAULT LIVES IN src/statusid.ts, not here. This file carries no runtime export at all — it is
 * types only — and the codec that maps a mode onto a status-id sentinel is the one place that has to
 * know every mode by name anyway, so it owns DEFAULT_GALLERY_MODE and the mode-to-wire mapping
 * together rather than letting the two drift apart in two files.
 */
export type GalleryMode = 'videos' | 'stills'

export type Route =
  | { kind: 'site'; path: string }
  /**
   * `asVideo` is set when the index segment carried a VIDEO extension (`/_media/{key}/0.mp4`; router.ts
   * reads `.mp4`, `.m4v`, `.mov` and `.webm`). Only the spoof head's og:video and twitter:player mint one,
   * so a url spelled that way was handed to a client AS A VIDEO, and worker.ts's media arm refuses to
   * answer it with anything else (notReady, never a 302 to an image). Added 2026-10-05, when Reddit gif
   * posts moved from #98's mp4 rendition to the original .gif and a day of cards still promised the mp4.
   *
   * `asImage` is its mirror, set when the index carried an IMAGE extension (`.jpg`, `.jpeg`, `.png`,
   * `.gif`, `.webp`). Only mastodon.ts mints one, `.gif` on a gif's media_attachment, which Discord is
   * handed as an image; the media arm refuses to answer it with a video (notReady, never a 302 to an
   * mp4). Added the same day, after review found the new `.gif` url could meet a colo whose post cache
   * still held #98's Post, whose index 0 was the mp4 (worker.ts's media arm records the scenario).
   *
   * Both are absent on the extensionless spelling, so its routes are byte-identical to before. A
   * property of the REQUEST, never of identity: the ref, the index and every cache key are the ones
   * without the suffix, so neither needs a refKey or parseRefKey change.
   */
  | { kind: 'media'; ref: PostRef; index: MediaIndex; asVideo?: true; asImage?: true }
  /**
   * The two Mastodon-spoof callbacks Discord makes after reading the head's
   * <link rel="alternate"> tags. Machine-facing siblings of 'media': the ref is the
   * whole payload, there is no canonical to redirect a human to, and neither carries
   * the advertised handle — that segment is decoration (see router.ts).
   *
   * `gallery` is the mode the HEAD minted this id with, absent when the id names none. It rides in
   * the id rather than the path because Discord rebuilds these urls from the {id} and discards the
   * href we advertise (measured 2026-09-02, 5 of 5) — so for a gallery, this field is the ONLY way
   * a /p or /v the reader typed reaches the document their card is actually drawn from.
   */
  | { kind: 'activity'; ref: PostRef; gallery?: GalleryMode }
  | { kind: 'oembed'; ref: PostRef; gallery?: GalleryMode }
  /**
   * A spoof-SHAPED path whose {id} did not decode. Separate from 'notfound' because the
   * shape already tells us the caller is a JSON consumer, and handing that caller the HTML
   * error embed makes it parse-fail rather than degrade — the one thing the renderer's
   * contract forbids. Decided last, so it only ever replaces what was already a notfound:
   * the spoof matchers' fallthrough is untouched.
   */
  | { kind: 'badid' }
  /**
   * THE FIXER PAGE ASKING US TO GET READY — `/_prep?p={path}`.
   *
   * Two jobs, both requested by the owner 2026-07-31: resolve a share code so the page can show the
   * real permalink instead of a host-swapped opaque token, and START THE MUX so the video is warm by
   * the time the link is pasted into Discord. Today the first paste of a cold video degrades to a
   * still, and the page is the one moment we know a link is about to be shared.
   *
   * IT GRANTS NO NEW REACHABILITY, which is the whole safety argument and the reason it can do real
   * work. Everything it does is what a Discordbot GET of the same url already does, seconds later,
   * from anyone who sets a UA — the same fetch, the same container dispatch, behind the same
   * SPECULATIVE_MUX_CAP and the same muxOnce dedupe. It buys latency, not permission.
   */
  | { kind: 'prep'; target: string }
  // /_card?p={path} — describe the card Discord will draw, for the fixer page's preview.
  | { kind: 'card'; target: string }
  /**
   * /_api/v1?url={the whole original url} — the public JSON API.
   *
   * `target` IS NULLABLE HERE AND NOWHERE ELSE IN THIS UNION, deliberately: a request with no `url`
   * parameter is a malformed REQUEST, and the one thing this endpoint must not do is answer it the
   * same way it answers "that url has no post". Every other internal route falls through to notfound
   * for a missing target because the page that calls them never omits it; a public endpoint is asked
   * wrongly all the time, and telling the caller so is most of what makes it usable.
   */
  | { kind: 'api'; target: string | null }
  /**
   * `direct` is set by a trailing `.mp4` on the pasted path (router.ts DIRECT_SUFFIX) and asks for the
   * post's BYTES rather than its card, the path spelling of the `d.` host. A property of the RESPONSE
   * shape, never of identity: the ref, canonical and every cache key are those of the url without the
   * suffix, so it needs no refKey or parseRefKey change. The same field rides on the shortlink,
   * redditshare and metashare arms, the other kinds that converge on serveDirectMedia.
   */
  | { kind: 'post'; ref: PostRef; canonical: string; gallery?: GalleryMode; direct?: true }
  /**
   * AN ACCOUNT PAGE — `/profile/{handle}`, which is bsky.app's own permalink with the host swapped
   * and nothing else edited.
   *
   * IT IS ITS OWN KIND, not a 'post' with a profile-shaped ref, because every consumer of 'post'
   * (renderPostRoute's mux prewarm, the translation race, /_media/, the Mastodon spoof, the post
   * cache) is written against a Post and would need a profile branch. One route kind keeps the
   * profile path visible to a reader instead of hidden inside five `if`s.
   *
   * WHY ONLY THIS SHAPE IS UNFORCED, and why the other candidates are not here at all, is argued
   * at router.ts's profile() — the shadowing analysis is the dangerous half of this feature.
   */
  | { kind: 'profile'; ref: ProfileRef; canonical: string }
  /**
   * A short code that NAMES no post yet. Deliberately not a 'post' with a ref: a short code is
   * not a post id, and TikTok and Threads mint the identical /t/{code} shape — putting one into
   * a PostRef would be guessing, and every downstream consumer would then treat it as an id.
   *
   * `p` names WHICH RESOLVER TO RUN, not which platform the link belongs to. worker.ts resolves
   * it asynchronously (route() is synchronous and always will be); if the resolver says no, the
   * answer is the ambiguous chooser, which is what this path would have served with no resolver
   * at all.
   *
   * `canonical` is the short URL itself, so a human costs us zero upstream fetches — it resolves
   * in their browser exactly as it does in ours.
   *
   * 'pn' IS THE SECOND RESOLVER (2026-11-25): `/pin.it/{code}`, Pinterest's share link, which names
   * one platform and needs no chooser. The two share a kind because they are the same thing to every
   * consumer that only asks "does this name a post yet" (guesthost.ts, the router's suffix layer,
   * /_prep). The worker branches on `p` FIRST, before any TikTok vocabulary (the ['tt','th']
   * chooser, the short-code caches), and the pn arm never sends a human to `canonical`: following
   * pin.it lands on a url carrying the sharer's Pinterest user id. See router.ts pinShortlink().
   *
   * ONE ARM WITH A UNION `p`, not one arm per platform: test/prep.test.mjs reads the kinds out of
   * this union, and a second 'shortlink' arm would list the kind twice.
   */
  | { kind: 'shortlink'; p: 'tt' | 'pn'; code: string; canonical: string; direct?: true }
  /**
   * Reddit's mobile-app "copy link" share form — /r/{sub}/s/{code} (or /user/{name}/s/{code}). Like
   * 'shortlink' the {code} is an OPAQUE token that names no post until a network hop resolves it, so
   * it is deliberately not a 'post' ref. UNLIKE 'shortlink' it is UNAMBIGUOUS (the /r/ or /user/
   * prefix names Reddit), and Reddit resolves it with a plain 301 to the /comments/{id} permalink —
   * so worker.ts follows that redirect, re-routes the permalink through route(), and hands the
   * resolved ref to the ORDINARY reddit post path. No chooser, no separate gate vocabulary: a
   * resolve miss is the same generic "couldn't load" card a permalink gets. `canonical` is the share
   * url itself (a human resolves it in their own browser at zero upstream cost); `sub` is carried for
   * clarity only — the resolver reads the post id from the redirect, never from these fields.
   */
  | { kind: 'redditshare'; sub: string; code: string; canonical: string; gallery?: GalleryMode; direct?: true }
  /**
   * META'S BARE SHARE CODE — `/share/{code}`, which BOTH Threads and Facebook mint in the identical
   * shape. Like 'redditshare' the code is an OPAQUE token naming no post until a network hop resolves
   * it; UNLIKE it, the code does not even name the PLATFORM, which is why this carries no `p`.
   *
   * IT WAS A CROSS-SITE MISROUTE BEFORE THIS EXISTED (reported 2026-07-30): facebook()'s bare-share
   * arm claims any `[A-Za-z0-9]{5,}`, so a THREADS share token was 302'd to facebook.com — a site the
   * sharer never pasted. The resolver asks both hosts and follows whichever 302s; see
   * platforms/metashare/fetch.ts for the measurement.
   *
   * `canonical` IS THE THREADS URL rather than either resolution, because a bare code cannot be
   * attributed before the hop and Threads is the shape that was BROKEN. It is only ever used as a
   * last-resort failure link, never as the card's canonical — a resolved share takes the ordinary
   * post path and gets that platform's own canonical, with every share parameter stripped.
   */
  | { kind: 'metashare'; code: string; canonical: string; gallery?: GalleryMode; direct?: true }
  | { kind: 'ambiguous'; path: string; candidates: Platform[] }
  | { kind: 'notfound' }

export type Outcome =
  /**
   * `pending` is true when part of this post is still arriving and the next render will have it: a
   * translation that lost its race, a post that loaded incomplete, a linked post that missed its budget.
   * It is the same condition that keeps renderPostRoute's head out of the response cache. false means the
   * caller ran the translation step and nothing is still coming. Left out means the caller never asked
   * (the short-link arm). Only the Discord head reads it, to decide on the gallery card
   * (render/componentembed.ts takesGalleryCard, which says what each value does and why).
   */
  | { kind: 'post'; post: Post; pending?: boolean }
  /**
   * A rendered ACCOUNT. Separate from 'post' for the reason ProfileRef is separate from PostRef:
   * render()'s post arm reaches renderPost/renderTelegram/renderSpoof, all of which read a Post,
   * and the Mastodon spoof in particular exists to draw media attachments a profile does not have.
   */
  | { kind: 'profile'; profile: Profile }
  | { kind: 'ambiguous'; path: string; candidates: Platform[] }
  /**
   * `gate` marks a failure that is a known LIMIT rather than an error, and NAMES which limit — the
   * three-way distinction this replaced the earlier boolean `ageRestricted` to express:
   *   'age'     — an age-restricted post (Twitter TweetTombstone; TikTok isContentClassified + no video).
   *   'private' — a private / login-required post (Twitter protected account via the guest reason;
   *               TikTok statusCode 10216 private-post / 10222 private-account).
   * render() gives each a distinct, calmer embed (the owner's copy) naming the specific limit; every
   * other failure — a deleted post, a network error, a platform with no such signal — leaves `gate`
   * undefined and falls to the LOUD DEFAULT: a calm neutral "couldn't load this post" card (same grey
   * as the gate cards), NOT the old alarm-red "…extraction failed" that read as our bug. Optional, so
   * only the gated paths set it; its absence is the honest-hedged default (see render/index.ts).
   */
  /**
   * `subject` names WHAT could not be loaded, and exists because the default card says "post" in
   * words. A profile route that fails would otherwise render "Couldn't load this Bluesky post" for
   * a url that names an account and no post at all — a card that misdescribes what was asked for is
   * the same class of small lie as an invented count. Optional, so every existing failure site is
   * untouched and still means 'post'.
   */
  | {
    kind: 'failure'; canonical: string | null; platform: Platform | null; reason: string
    gate?: 'age' | 'private'; subject?: 'profile'
  }
