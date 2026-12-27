#!/usr/bin/env python3
"""
media-resolver — the mbedfx remux/resolve container.

A PURE muxer: given a video source, it produces one progressive, faststart MP4 and streams it back.
It holds NO state. The Worker owns R2 and streams this response into it, so each video is muxed once.

Two input modes (POST /resolve, JSON body):
  { "video": "<url>", "audio": "<url>"|null }   -> ffmpeg -c copy mux of tracks we already extracted
  { "page": "<url>" }                           -> yt-dlp resolves + merges (yt-dlp-supported sites)

Either {page} mode also accepts an optional "cookies": the CONTENTS of a Netscape cookies.txt, which
becomes a 0600 temp jar for the length of the call and is unlinked after it, whether it succeeded or
raised. It is what makes an age-gated source resolvable at all -- without it yt-dlp answers
`formats: 0` for those and the card degrades honestly rather than wrongly. It is NEVER logged,
echoed into an error, or returned; see _CookieJar.

Response: 200 video/mp4 (streamed) on success; 4xx/5xx application/json {"error"} on failure. GET
/health -> 200. Wherever ffmpeg writes the file (a {video} tracks mux, a yt-dlp merge, the HLS fixup)
it is a REMUX, not a transcode: `-c copy -movflags +faststart`, lossless, milliseconds of CPU. A
single-format {page} download is the site's own file written verbatim, so it is neither remuxed nor
necessarily faststart, and not necessarily ISO-BMFF: WebM, FLV and MPEG-TS are passed through
unjudged. An ISO-BMFF result is sent only when its top-level boxes are all whole and an mdat carries
data (_mux_result_verdict); otherwise it answers 502 "incomplete result". That catches a file cut off
inside a box, which is what a verbatim download that stops early leaves. It does NOT catch a short
input that ffmpeg rewrote into whole boxes; see the note above _mux_result_verdict.

SECURITY. The Worker reaches this over its container binding (an internal path, not a public route),
but this defends in depth anyway:
  * AUTH — if RESOLVER_SECRET is set, every /resolve must present it in X-Resolver-Secret, else 401.
  * SSRF — every url is scheme-checked (http/https only) and its host is resolved and REFUSED if it
    lands on a private / loopback / link-local / reserved / multicast address (e.g. 169.254.169.254).
    That, plus ffmpeg's -protocol_whitelist (no file:/concat:/data:), stops a crafted manifest or url
    from reading local files or hitting internal services.
  * ARGUMENT INJECTION — a url beginning with '-' is rejected outright, subprocesses are argv lists
    (never a shell), and yt-dlp gets a `--` end-of-options guard so a url is never parsed as a flag.
"""
import contextlib
import glob
import ipaddress
import json
import os
import random
import re
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlsplit

# 25 min. This bounds WORK, not the user's patience — and it is deliberately NOT set to "whatever plays on
# the first paste". A {page} mux downloads the whole video before we can serve a byte, so time-to-play
# scales with length; a 10-min ceiling made long videos fail FOREVER, which is strictly worse than making
# them arrive late. They now mux like anything else: the first paste renders the still card (the card only
# promises a video that exists), the mux keeps running, R2 keeps it, and every later view plays it
# instantly. Above this the download stops being worth a container slot at all.
MAX_SECONDS = int(os.environ.get("MAX_SECONDS", "1500"))
MAX_BYTES = int(os.environ.get("MAX_BYTES", "393216000"))     # 375 MB output ceiling
# RAISED WITH MAX_SECONDS, 2026-08-03, and they must move together. The mux is `-c copy`, so
# output size is the SOURCE bitrate times the duration — a 25% longer ceiling with an unchanged
# byte ceiling would just move the refusal from the duration filter to the size filter for the
# videos the duration change was meant to admit, and the symptom would be identical.
PROC_TIMEOUT = int(os.environ.get("PROC_TIMEOUT", "120"))     # per-subprocess wall clock

# THE {page} MUX GETS ITS OWN WALL, because PROC_TIMEOUT was one number doing three jobs and only one
# of the three is a whole-video download.
#
# WHAT PROC_TIMEOUT STILL DOES, AND WHY IT IS NOT THE THING BEING RAISED. It walls `_mux_tracks`
# (ffmpeg, given direct format urls) and `_meta_page` (a `-J` extract that downloads nothing), and
# src/muxpolicy.ts derives MUX_FIRST_ATTEMPT_TRACKS_MS = 140s from it so the tracks alarm cannot wake
# while that ffmpeg is still pulling. Raising PROC_TIMEOUT here would silently move that alarm's
# premise in another repo half, and a mux alarm that fires early is the double-mux muxOnce exists to
# prevent. So the page mux is split out instead of the shared number being nudged.
#
# WHAT THIS FIXES. `_mux_page` ran under PROC_TIMEOUT + 60 = 180s while MAX_SECONDS admits 1500s of
# video. That wall was UNREACHABLE until the MuxRunner alarm landed, because ctx.waitUntil cancelled
# the attempt at 30s first, so nothing ever hit it and nobody noticed. It is now the first ceiling
# that actually bites: a long video is SIGKILLed at 180s, the container buffers the whole file before
# sending a byte and writes to a fresh mkstemp, so R2 gets nothing, and all three alarm attempts
# restart from byte zero and die at the same wall. A 20-minute video never plays, on any paste, ever.
#
# 360 IS NOT A DERIVATION AND THIS COMMENT WILL NOT PRETEND IT IS. The arithmetic that would justify a
# specific number needs a throughput figure, and the one on file is ~267 KB/s measured 2026-08-23 on
# the OLD quarter-core container with yt-dlp 2026.7.4. Both terms have since moved: the container is
# standard-2 (extraction went 14-17s to 3.1-4.7s) and yt-dlp is 2026.8.19. 360 is a round number
# picked to be clearly past 180 and clearly short of holding a slot for the alarm's whole 15 minutes.
#
# THE DIRECTION IS WHAT IS DEFENSIBLE. Raising a wall spends slot-seconds only on videos that
# currently fail 100% of the time: a mux that finishes inside 180s is untouched by this, and one that
# does not currently produces nothing at any wall, so there is no case this makes worse. The blast
# radius stays bounded by RESOLVER_SLOTS (4) and MAX_BYTES, neither of which this touches.
#
# THE OPEN QUESTION, for whoever measures next: what is sustained yt-dlp throughput from Cloudflare
# egress on standard-2 with 2026.8.19, and does MAX_SECONDS (1500) still fit under a wall we are
# willing to hold a slot for? If it does not, the honest fix is lowering MAX_SECONDS to what this wall
# can finish, not raising the wall again — a video admitted and then killed is worse than one refused.
#
# WHAT WAS CHECKED ON THE WORKER SIDE BEFORE RAISING IT, and what was not. 360s is longer than any
# container subrequest this repo has previously exercised, so the question is whether something above
# the container cuts it off first. Three things say no and one is untested:
#   - the caller is the MuxRunner alarm handler, which Cloudflare gives 15 minutes.
#   - Cloudflare's limits page says "There is no set time limit on individual subrequests"
#     (quoted in src/smoke.ts, read 2026-08-12).
#   - `sleepAfter` is an IDLE timer; an instance serving a request is not idle (see LEAVING below).
#   - UNTESTED: no request through this binding has actually run past 180s in production. If some
#     ceiling does sit between the Worker and the container below 360s, the effective wall is that
#     one — the change is still a strict improvement over 180, but the arithmetic above would want a
#     correction, and mux_timeout on a {page} platform is where it would show.
# The DO runtime's own alarm retry is NOT a hazard here: `alarm()` in src/muxrunner.ts catches every
# throw precisely so that loop never runs, so a long attempt cannot be raced by a retried alarm.
MUX_PAGE_TIMEOUT = int(os.environ.get("MUX_PAGE_TIMEOUT", "360"))  # {page} mux only, see above

# THE YOUTUBE PLAYER CLIENTS, SPELLED OUT RATHER THAN LEFT TO yt-dlp's DEFAULT — and this is a
# workaround for a live upstream/YouTube fight, not a preference. Re-measure before touching it.
#
# WHAT BROKE. yt-dlp 2026.7.4 (the pinned stable) defaults to `android_vr, web_safari`. YouTube began
# enforcing GVS PO tokens on `android_vr` roughly two weeks AFTER 2026.7.4 shipped, so the default
# client now gets format urls that googlevideo answers with HTTP 403. Metadata is unaffected, because
# it comes from the Innertube `player` endpoint which needs no token — which is exactly why the cards
# looked healthy (right title, channel, date, counts) with no video for weeks.
#
# MEASURED 2026-08-18 with this file's own argv, on a video uploaded eight days earlier:
#   default (android_vr, web_safari)  -> 0 bytes, "unable to download video data: HTTP Error 403"
#   player_client=web_embedded        -> 37,601,278 bytes
# A members-only video failed on BOTH, which is the control: this changes which client asks, it does
# not bypass a gate YouTube means to enforce.
#
# RE-MEASURED 2026-08-28, AND UPSTREAM HAS FIXED THE DEFAULT. yt-dlp 2026.8.19 carries the POT handling
# that 2026.7.4 predated, and the two images side by side, same video, same minute, residential:
#   2026.7.4  default -> 0 bytes, HTTP 403          2026.8.19  default -> 11,829,048 bytes
#   2026.7.4  web_embedded -> 11,829,048 bytes      2026.8.19  web_embedded -> 11,829,048 bytes
#
# THE OVERRIDE STAYS ANYWAY, and this is a decision rather than inertia. It still buys the full format
# ladder — web_embedded returns 19-23 video formats where tv_simply and mweb return exactly one — so
# dropping it would cost headroom even on a release where the default works. And the measurement above
# is RESIDENTIAL: the egress that actually fails is Cloudflare's, where ~40-50% of YouTube requests are
# refused regardless of client. Removing the override is a separate change that needs its own
# production measurement; do not fold it into a version bump.
#
# ORDER MATTERS, AND `default` MUST NEVER APPEAR IN IT. `player_client=default,web_embedded` still
# 403s: android_vr's format 18 and web_embedded's format 18 are indistinguishable by format_id, so
# selection lands on the poisoned one. The list REPLACES yt-dlp's default; it does not extend it.
#
# web_embedded IS FIRST BECAUSE IT IS THE ONLY WORKING CLIENT THAT KEEPS THE FULL FORMAT LADDER —
# 19-23 video formats, the same count the old default returned. tv_simply and mweb expose exactly
# ONE format, so they are usable fallbacks but leave no headroom if that format is throttled. They
# follow web_embedded rather than replacing it. Upstream reached the same conclusion independently:
# master promoted `web_embedded` into its own `_DEFAULT_AUTHED_CLIENTS`.
#
# DO NOT PICK A CLIENT FROM yt-dlp's TABLE. 2026.7.4's own GVS_PO_TOKEN_POLICY was stale in BOTH
# directions: it said android_vr needs no token (it 403'd) and that android/mweb/tv_simply do (they
# worked). Only measurement decides this, and the same goes for the next time it moves — including
# after the 2026.8.19 bump, whose table has NOT been re-verified claim by claim against live behaviour.
#
# THIS CANNOT AFFECT ANY OTHER PLATFORM. `--extractor-args` is keyed by extractor, and the `youtube:`
# prefix scopes it to the YouTube extractor alone — Dailymotion, Streamable, Imgur and Facebook go
# through the same binary and are untouched by construction, not by luck.
#
# THE EVIDENCE GAP, STATED. Every number above was measured from a RESIDENTIAL ip. Production egress
# is Cloudflare's, which is the axis YouTube polices hardest, and no community report confirms this
# override from a datacenter ip on 2026.7.4 — upstream's answer to that symptom is "use nightly".
# So this is the best available fix, NOT a proven one. Confirm on a preview build before believing it.
YT_PLAYER_CLIENTS = "web_embedded,tv_simply,mweb"

# THE FORMAT SELECTOR, HOISTED SO _meta_page AND _mux_page CANNOT DRIFT APART. It used to live inline
# in _mux_page while _meta_page mirrored its `height<=?720` ceiling in PYTHON to guess the dimensions
# the mux would produce. Two expressions of one rule is the bug shape that comment was apologising
# for; now the meta call passes this string to yt-dlp and reads the answer instead of predicting it.
#
# RESOLUTION CAP — for a long time the single biggest lever on mux LATENCY, which is a correctness
# issue, not a nicety: Discord's media proxy fetches og:video within seconds of reading the head and
# CACHES a failure, so a slow first mux renders as "a still that never plays". Measured 2026-07-24: an
# uncapped 4K source took 27s (Discord had long given up) — capping to <=720p cuts the download to a
# fraction, and an embed is displayed far smaller than 720p anyway. `height<=?720` is NON-STRICT
# (the `?`), so a format with no height still qualifies rather than failing the whole selection.
#
# BUT THE LEVER IS BYTES, NOT RESOLUTION — and at the SAME resolution there is a third to give back on
# exactly the videos that need it.
#
# WHY THE SAME PICTURE COSTS LESS: it is the H.264 PROFILE, not the resolution. Format 18 is
# `avc1.42001E` — BASELINE, which is what it has always been, because it exists for players that
# predate everything else. Format 134 is `avc1.4d401e` — MAIN, which has CABAC and B-frames and so
# spends far fewer bits on the same frames. 140's AAC is slightly larger than 18's muxed audio, and
# that is the whole of the trade; it is written here rather than hidden behind "same resolution".
#
# IT IS NOT A UNIFORM WIN, AND THAT IS THE PART WORTH KNOWING. Measured 2026-08-24 across 27 real
# videos from nine channels (yt-dlp's reported source filesizes, pinned yt-dlp, this file's own
# player-client list; the muxed output differs by tens of KB of container overhead):
#
#   duration          pair smaller on   aggregate bytes
#   under 2 min           8 / 13            mixed, small either way
#   2 - 10 min            5 / 7             -30.8%
#   10 - 25 min           6 / 7             -30.6%     <- the band this exists for
#
#   Yid9cO7peXg  1008s  57,595,754 -> 34,783,673   (-39.6%)
#   7Wiw42ZlBKs  1060s  62,122,070 -> 36,935,926   (-40.5%)
#   I07RBedXRYA  1122s  67,125,390 -> 41,728,766   (-37.8%)
#   J1WoNuemKOg  1365s  66,276,948 -> 71,861,868   (+8.4%)   <- the one long regression measured
#
# THE REGRESSIONS CLUSTER WHERE BYTES DO NOT MATTER: short 202x360 news clips run +26% to +43%, and
# they are 1-4 MB files that finish in a second at any bitrate. Videos past MAX_SECONDS are excluded
# from the table above because the match filter refuses them regardless — a 2873s sample ran +28.5%
# and can never be muxed.
#
# SO DO NOT "FIX" THE SHORT-VIDEO REGRESSION by conditioning this arm on duration. `_mux_page` does
# not know the duration before it extracts, and buying back a megabyte on a clip that already works
# is not worth a second extraction on the videos that do not. If you want per-video optimality the
# honest form is a size-aware sort (`-S "res:360,+size"`), which needs measuring across all ten
# platforms this selector serves before it goes anywhere near here.
#
# WHAT IT BUYS. At the ~267 KB/s measured off Cloudflare's egress on 2026-08-23, ~31% fewer bytes on a
# 10-25 minute video is ~31% less wall clock on the only axis that was ever binding — and those are
# precisely the videos that could not finish at all.
#
# WHY ITAGS RATHER THAN A SORT KEY. `-S "res:360,vcodec:h264,acodec:aac"` is the principled form and
# needs no literal — but it would change selection on all ten platforms this container serves, and
# this change is meant to move YouTube only. The itag arm falls through everywhere else because 134
# and 140 do not exist there. Note that is a MEASURED fact, not a structural one: Imgur emits
# format_id '0', so the numeric namespace is not YouTube's alone. If a platform ever ships a format
# literally called 134, this arm will take it.
#
# TWO THINGS DELIBERATELY NOT DONE. Hoisting `bv*` above `b` selects AV1 at 720p and costs ~29% MORE
# bytes. Adding `height<=?360` breaks portrait video — see hFQ-UPZ77kA above, which is 360x640, so
# the 360 is its WIDTH and a height cap would refuse it or drop it to something far smaller.
#
# ALREADY-CACHED OBJECTS KEEP THE OLD BYTES: the R2 key is `mux/{refKey}/{index}` and carries no
# format, so this applies to new muxes only.
YT_FORMAT_SELECTOR = (
    "134+140"
    "/b[ext=mp4][height<=?720]"
    "/bv*[ext=mp4][height<=?720]+ba[ext=m4a]"
    "/b[height<=?720]"
    "/bv*[height<=?720]+ba"
    "/b[ext=mp4]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b"
)

RESOLVER_SECRET = os.environ.get("RESOLVER_SECRET")           # shared secret; enforced when set
# ffmpeg protocols we permit: enough for http(s) media and HLS/DASH segment fetches, and NOTHING that
# reaches the local filesystem (no file, concat, subfile, data, pipe).
FFMPEG_PROTOCOLS = "http,https,tcp,tls,crypto"
# HTTP robustness for HLS/DASH whose segments redirect to ANOTHER host or drop mid-stream. Bluesky
# serves the playlist from video.bsky.app but its segments 302 to video.cdn.bsky.app, and a persistent
# connection cannot be reused across hosts — an older ffmpeg aborts the whole mux on the first such
# segment ("Cannot reuse HTTP connection for different host"). `-http_persistent 0` uses a fresh
# connection per segment (one extra handshake per ~6s chunk, negligible); the reconnect flags retry a
# dropped read rather than failing. Verified 2026-07-22: turns a failing Bluesky mux clean. Applied per
# INPUT (before each -i), which is where ffmpeg reads http options.
HTTP_OPTS = ["-http_persistent", "0", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
# THE SAME OPTIONS WITH CONNECTION REUSE LEFT ON (ffmpeg's default), tried first for REDDIT_HLS_HOST only.
# `-http_persistent 0` above exists for Bluesky's cross-host segment redirects, and it was applied to
# Reddit too, so every playlist and segment of a Reddit video paid a fresh TLS handshake. Cold Reddit
# muxes measured 8-11 s in production (Analytics Engine `mux_ok` on `rd`, 2026-11-24) against a
# Discord fetch that gives up at about 10 s, so the first paste of a Reddit video often froze with no
# player. Whether v.redd.it redirects segments across hosts could not be checked from the dev sandbox
# (Reddit refuses it anonymously), so this is NOT trusted blind: _mux_tracks retries once with
# HTTP_OPTS when the reuse run fails fast, and reports which variant served (x-mux-variant).
HTTP_OPTS_REUSE = [o for i, o in enumerate(HTTP_OPTS) if not (o == "-http_persistent" or (i > 0 and HTTP_OPTS[i - 1] == "-http_persistent"))]
# A REUSE FAILURE IS RETRIED ONLY IF IT FAILED THIS FAST. A cross-host redirect breaks on the first
# segment, in well under a second; a run that dies after this long failed for some other reason, and
# a second full run would push the attempt past the Worker's tracks budget (MUX_FIRST_ATTEMPT_TRACKS_MS).
REUSE_FALLBACK_WITHIN_S = 30
# REDDIT'S HLS IS OPENED WITH THE HLS DEMUXER'S EXTENSION CHECK OFF, and only Reddit's.
#
# WHAT BREAKS WITHOUT IT. No Reddit video WITH AUDIO uploaded between about 2024-05-01 and
# 2025-11-01 muxes on this image. Whether any ever played in production is not recorded: the base
# image is unpinned, and git history only reaches the 2026-08-09 squash, so the ffmpeg in earlier
# builds is unknown. Those uploads carry their audio renditions as MPEG-TS in files named .aac
# (HLS_AUDIO_64.aac / HLS_AUDIO_128.aac; served as audio/MP2T; first bytes 47 40 00 10; Raygun's are
# last-modified 2024-08-14, its upload date). FFmpeg 7.1.1 added `extension_picky` to the hls
# demuxer, on by default, and it refuses MPEG-TS from a url that does not end in a TS-ish extension:
# "detected format mpegts extension none mismatches allowed extensions". ffmpeg exits 183 while
# still OPENING the input, so `-map` cannot route around it, this server answers 502 "mux failed",
# the Worker counts `mux_gate` and serves 503 no-store, and every alarm retry fails the same way, so
# the video never plays. The image's ffmpeg is a 7.1 point release no older than 7.1.1: production's
# own mux output is tagged Lavf61.7.103, the tag a 7.1.5 build writes, where 7.1.1 writes 61.7.100.
# It comes from Debian trixie through the unpinned `python:3.12-slim`.
#
# NOT A REDDIT CHANGE, though the post's age predicts it exactly: the age picks the packaging Reddit
# used at upload time. Earlier uploads put audio in .ts files or real ADTS in .aac, and uploads from
# 2025-11-11 on are CMAF fMP4. All of those pass the check. Across the boundary the master playlist
# text is structurally identical, so the Worker cannot tell a failing post from a passing one by its
# url.
#
# WHERE IT WAS MEASURED, 2026-10-04: in the Claude Code dev sandbox (a non-Cloudflare cloud IP), not
# on Cloudflare. This module's own `_mux_tracks`, run under a Debian-source 7.1.5 build, failed on
# the Raygun master (v.redd.it/muy8yipuynid1) with rc 183. Three changes each turned the same bytes
# into a 3,279,884 B h264 360x450 + aac faststart MP4: adding `-extension_picky 0`, renaming only
# the audio files .aac -> .ts, or running ffmpeg 6.1.1 with nothing changed. Production, asked as
# Discordbot the same day, matched that split: 8 of 8 videos from that window answered 503, and 12
# of 12 from every other window answered 206. `-allowed_extensions ALL` was tried and does NOT help,
# and `-allowed_segment_extensions ALL` could not: for MPEG-TS, hls.c's test_segment compares the
# url with a list hard-coded beside the check, and `extension_picky 0` is the one switch that skips
# it (read from 7.1.5's source).
#
# WHY REDDIT ONLY, rather than every HLS input. Off, test_segment returns before EITHER of its
# checks, so the segment-extension allowlist goes too. Both are defence in depth against a playlist
# that names a segment as something it is not, and this is the narrowest relaxation that fixes what
# was measured. Bluesky's segments are .ts and pass, so they keep both. What still bounds a Reddit
# input is FFMPEG_PROTOCOLS above: no file, data or concat, whatever a playlist names. (Nested
# segment urls never went through `_safe_url`, with or without this.)
#
# WHY IT IS PROBED, NOT ASSUMED. The option arrived with the check (in 7.1.1; absent from 7.0.2 and
# 7.1, read from source), so asking for the option is asking for the check. An unknown option aborts
# the whole mux before a byte is read (6.1.1: "Unrecognized option 'extension_picky'", rc 8), the
# same shape of trap the README records for `-http_persistent`. So an ffmpeg that does not list it
# (a self-hoster's, which container/README.md says to run; 6.1.1 measured) gets neither the check
# nor the flag, and the mux works as it did.
REDDIT_HLS_HOST = "v.redd.it"
HLS_PROBE_TIMEOUT = 3
_hls_picky_known: bool | None = None
CHUNK = 1 << 16
# WHEN THIS PROCESS STARTED, so a mux can say how warm its instance was (`uptime_s` on the 200's
# x-mux-uptime-s header and in a 502's body). A small number on a slow mux means the time went to a
# cold boot, not to the remux; the Worker records it in its `stage_times` row (docs/METRICS.md).
_STARTED = time.monotonic()


def _uptime_s() -> int:
    return int(time.monotonic() - _STARTED)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Turn a 3xx into an HTTPError instead of following it.

    Returning None from redirect_request is urllib's documented way to refuse a redirect; the 3xx
    then surfaces as an HTTPError carrying the response headers, which is where the Location we came
    for lives. Refusing rather than following is the point: this server resolves ONE hop and hands
    the answer back, so the caller keeps the decision about whether the destination is acceptable.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _safe_url(url: object) -> str:
    """Return the url if it is a public http(s) url, else raise ValueError. The SSRF gate."""
    if not isinstance(url, str) or not url or url.startswith("-"):
        raise ValueError("bad url")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("bad scheme")
    # Resolve every address the host maps to and refuse any that is not globally routable.
    for info in socket.getaddrinfo(parts.hostname, parts.port or (443 if parts.scheme == "https" else 80),
                                   proto=socket.IPPROTO_TCP):
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
            raise ValueError("blocked host")
    return url


def _ffmpeg_has_extension_picky() -> bool:
    """Whether this ffmpeg's hls demuxer has `extension_picky` (7.1.1 and later). Asked once.

    ONLY AN ANSWER IS CACHED. A probe that could not run (timeout, missing binary, non-zero exit)
    returns False for this call and asks again next time: caching it would pin the old behaviour,
    every 2024-05..2025-11 Reddit video with audio failing, for the life of a pooled instance over
    one slow start. `_hls_picky_known` stays None in that case, which is how /_clients tells "could
    not ask" from "no".

    Asked lazily, from the first Reddit HLS mux, rather than at import, which would run a real ffmpeg
    every time this module loads, every test run included. The cost is that the first Reddit mux on
    an instance records the probe's argv ahead of its own, which is why test_server.py's RedditHls
    stubs it.

    THE TIMEOUT COMES OUT OF THE TRACKS ALARM'S SLACK. This runs on the request path before the mux,
    which is walled at PROC_TIMEOUT, and src/muxpolicy.ts's MUX_FIRST_ATTEMPT_TRACKS_MS keeps 20 s
    over that wall. The listing took about 50 ms in the dev sandbox; 3 s is generous for it and
    leaves most of the slack, and an unanswered probe is asked again on the next mux.
    """
    global _hls_picky_known
    if _hls_picky_known is None:
        try:
            out = subprocess.run(["ffmpeg", "-hide_banner", "-h", "demuxer=hls"], capture_output=True,
                                 timeout=HLS_PROBE_TIMEOUT, stdin=subprocess.DEVNULL)
        except Exception:
            return False
        if out.returncode != 0:
            return False
        text = (out.stdout or b"").decode("utf-8", "replace")
        _hls_picky_known = any(line.lstrip().startswith("-extension_picky ") for line in text.splitlines())
    return _hls_picky_known


def _hls_picky_answer() -> bool | None:
    """The probe's answer for /_clients: True, False, or None when it could not be asked."""
    _ffmpeg_has_extension_picky()
    return _hls_picky_known


def _input_opts(url: str, reuse: bool = False) -> list[str]:
    """The options that go before one input's `-i`, which is where ffmpeg reads per-input options.

    Takes the url `_safe_url` has already passed, so a refused source never reaches the probe.
    `reuse` keeps ffmpeg's connection reuse on, and only for REDDIT_HLS_HOST (see HTTP_OPTS_REUSE).
    """
    parts = urlsplit(url)
    keep_alive = reuse and parts.hostname == REDDIT_HLS_HOST
    opts = ["-protocol_whitelist", FFMPEG_PROTOCOLS, *(HTTP_OPTS_REUSE if keep_alive else HTTP_OPTS)]
    if parts.hostname == REDDIT_HLS_HOST and parts.path.endswith(".m3u8") and _ffmpeg_has_extension_picky():
        opts += ["-extension_picky", "0"]
    return opts


_URL_RE = re.compile(r"(?:https?|wss?|ftp)://\S+|\b[\w.-]+\.googlevideo\.com\S*", re.IGNORECASE)


def _error_detail(stderr) -> str:
    """ONE LINE SAYING WHY A MUX FAILED, with every url removed. "" when there is nothing to say.

    WHY IT EXISTS, 2026-11-24. YouTube muxes failed 232 times in a week against 37 successes, every one a
    bare `mux failed`, averaging 2.3 s. The network, the cookie jar, the tracks route and the
    completeness walk were each ruled out by measurement, and the same argv downloaded the reported
    video from a residential line. The one fact left was the error itself, and it was thrown away here.

    WHY IT WAS THROWN AWAY, AND WHAT CHANGED. A yt-dlp or ffmpeg error can echo a signed googlevideo url,
    and this body reaches the Worker. That is still true, so the line is the last ERROR line (else the
    last line), every url and every googlevideo host is replaced with `<url>`, and it is cut to 160
    characters, the same bound _probe_error puts on /_clients. The Worker strips urls AGAIN before it
    logs (worker.ts logDetail), never puts it in a counter or a response, and only `wrangler tail`
    sees it.
    """
    text = stderr or b""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    lines = [ln.strip() for ln in text.replace("\r", "\n").splitlines() if ln.strip()]
    if not lines:
        return ""
    errors = [ln for ln in lines if "ERROR" in ln or "Error" in ln]
    line = (errors or lines)[-1]
    return _URL_RE.sub("<url>", line)[:160]


def _mux_tracks(video: str, audio: str | None, out: str, info: dict | None = None) -> None:
    """Remux `video` (+ `audio`) into a faststart mp4 at `out`. Raises like subprocess.run(check=True).

    `info`, when given, gets `variant`: `reuse` (Reddit, connection reuse on), `fallback` (Reddit, the
    reuse run failed fast and HTTP_OPTS served), or `default` (every other host, unchanged).
    """
    video = _safe_url(video)
    audio = _safe_url(audio) if audio else None
    reddit = urlsplit(video).hostname == REDDIT_HLS_HOST
    if not reddit:
        if info is not None:
            info["variant"] = "default"
        return _run_tracks(video, audio, out, reuse=False)
    started = time.monotonic()
    try:
        _run_tracks(video, audio, out, reuse=True)
        if info is not None:
            info["variant"] = "reuse"
    except subprocess.CalledProcessError:
        if time.monotonic() - started > REUSE_FALLBACK_WITHIN_S:
            if info is not None:
                info["variant"] = "reuse"
            raise
        if info is not None:
            info["variant"] = "fallback"
        _run_tracks(video, audio, out, reuse=False)


def _run_tracks(video: str, audio: str | None, out: str, reuse: bool) -> None:
    cmd = ["ffmpeg", "-nostdin", "-y", *_input_opts(video, reuse), "-i", video]
    if audio:
        cmd += [*_input_opts(audio, reuse), "-i", audio, "-map", "0:v:0", "-map", "1:a:0"]
    cmd += ["-c", "copy", "-movflags", "+faststart", "-fs", str(MAX_BYTES), "-f", "mp4", out]
    # stderr is CAPTURED, not shown: a failure's last line becomes the 502's `detail` after
    # _error_detail strips every url out of it. See _error_detail for why that is safe to send.
    subprocess.run(cmd, check=True, timeout=PROC_TIMEOUT, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


class _CookieJar:
    """A yt-dlp --cookies file that exists only for the length of one call.

    WHY A FILE AT ALL. yt-dlp reads cookies from a path; there is no argv form, and there must not be
    one -- argv is world-readable in /proc on this box, so a cookie passed as a flag would be visible
    to every process in the container. A 0600 file in the private temp dir is the narrow version.

    WHY IT IS A CONTEXT MANAGER. The jar MUST be unlinked even when yt-dlp raises, times out, or the
    handler returns early; a leaked jar is a live session sitting on disk for the life of the
    container, which is the one outcome worse than the age gate it was meant to defeat.

    NOTHING HERE IS EVER LOGGED. The contents are not returned, not echoed into an error, and not put
    in the response -- see the bare `except Exception` arms in the handler, which deliberately answer
    with a fixed string rather than the exception text for exactly this reason.
    """

    def __init__(self, cookies):
        self.cookies = cookies if isinstance(cookies, str) and cookies.strip() else None
        self.path = None

    def __enter__(self):
        if not self.cookies:
            return self
        # mkstemp is 0600 by the OS and never follows a symlink, so this cannot be pre-created by
        # something else in the container and read back.
        fd, self.path = tempfile.mkstemp(prefix="ck", suffix=".txt")
        try:
            with os.fdopen(fd, "w") as f:
                # yt-dlp requires the Netscape header line; a jar without it is rejected outright
                # ("does not look like a Netscape format cookies file") and the gate stays up with no
                # sign of why. Prepended rather than demanded of the caller, so an operator can paste
                # a browser export whether or not their extension emitted the header.
                if not self.cookies.lstrip().startswith("# Netscape HTTP Cookie File"):
                    f.write("# Netscape HTTP Cookie File\n")
                f.write(self.cookies)
                if not self.cookies.endswith("\n"):
                    f.write("\n")
        except BaseException:
            self._unlink()
            raise
        return self

    def __exit__(self, *exc):
        self._unlink()
        return False

    def _unlink(self):
        if self.path:
            try:
                os.unlink(self.path)
            except OSError:
                pass
            self.path = None

    def args(self):
        """The argv fragment, empty when there is no jar -- so callers need no conditional."""
        return ["--cookies", self.path] if self.path else []


# WHERE A YOUTUBE MUX'S TIME GOES (2026-12-26), sent as the `x-mux-phases` header for the Worker's `phase_times` row.
#
# WHAT IT IS FOR. On 2026-12-25 containers up for under two minutes took 22-31 s a mux and older ones 8-16 s, and
# run_ms cannot say on what. Cloudflare's own 10-second samples of those containers show some of those runs standing
# still, almost no CPU and no bytes received, between solving YouTube's JS challenge and the download. yt-dlp has a wait
# there: `[download] Sleeping N seconds as required by the site`. The download may start when the ad in front of the video
# is over or can be skipped, counted from YouTube's player answer, and `wait` is what is left of that once everything
# else is ready: a slower JS challenge makes it shorter and the run no faster. In a Preview of this file on 2026-12-26, with no account, 37 of 42 muxes in North
# America waited 2-5 s and 5 waited 12-14, as often in containers over seven minutes old as in new ones, and no other
# phase differed by age either. Whether production's new containers get the long ads more often is what its rows are for.
#
# NOTHING HERE MAY COST A MUX. yt-dlp's output is only ever read for the marks below and never kept, every step is
# guarded, and a clock that could not be made or read is no header and the same file.
_PHASES = ("start", "api", "js", "wait", "dl", "join")
_SLEEPING = re.compile(rb"^\[download\] Sleeping (\d{1,4}(?:\.\d+)?) seconds")
_LOCATION = re.compile(r"[a-z]{3}\d{0,3}")


class _PhaseClock:
    """Sorts one yt-dlp run into `_PHASES` by the lines it prints.

    start  process start, imports, options      api   player and API requests
    js     the JS challenge                     wait  what is left of the ad by the time all that is done
    dl     connecting and downloading           join  ffmpeg putting the file together
    """

    def __init__(self):
        self.ms = dict.fromkeys(_PHASES, 0.0)
        self._phase, self._since, self._awake = "start", time.monotonic(), 0.0

    def _to(self, phase, now):
        since = self._since
        if self._phase == "wait":
            # NOTHING IS PRINTED WHEN THE SLEEP ENDS, only once googlevideo has answered. The line said how long, so
            # the rest of the gap is the connection's.
            awake = min(max(self._awake, since), now)
            self.ms["wait"] += (awake - since) * 1000
            self.ms["dl"] += (now - awake) * 1000
        else:
            self.ms[self._phase] += (now - since) * 1000
        self._phase, self._since = phase, now

    def line(self, line: bytes) -> None:
        now = time.monotonic()
        slept = _SLEEPING.match(line)
        if slept:
            self._to("wait", now)
            self._awake = now + float(slept[1])
        elif line.startswith(b"[youtube] [jsc") and b"Solving" in line:
            self._to("js", now)
        elif line.startswith(b"[youtube]"):
            self._to("api", now)
        elif line.startswith(b"[info]") and b": Downloading " in line:
            self._to("dl", now)
        elif line.startswith((b"[Merger]", b"[Fixup")):
            self._to("join", now)

    def stop(self) -> None:
        self._to(self._phase, time.monotonic())


class _Screen:
    """`with _Screen(on_line) as out:` gives a subprocess a stdout whose lines reach `on_line` as they are printed.

    A PIPE NOBODY EMPTIES STOPS THE PROCESS WRITING TO IT, so the thread reads to the end whatever `on_line` makes of
    it. With no pipe or no thread to be had, `out` is DEVNULL, which is what every mux had before.
    """

    def __init__(self, on_line):
        self._on_line, self._w, self._thread = on_line, None, None

    def __enter__(self):
        try:
            r, w = os.pipe()
        except OSError:
            return subprocess.DEVNULL
        try:
            thread = threading.Thread(target=self._drain, args=(r,), daemon=True)
            thread.start()
        except RuntimeError:
            os.close(r)
            os.close(w)
            return subprocess.DEVNULL
        self._w, self._thread = w, thread
        return w

    def _drain(self, r) -> None:
        rest = b""
        try:
            while chunk := os.read(r, CHUNK):
                try:
                    *lines, rest = (rest + chunk).split(b"\n")
                    rest = rest[-4096:]
                    for line in lines:
                        self._on_line(line)
                except Exception:
                    rest = b""
        finally:
            os.close(r)

    def __exit__(self, *exc):
        if self._w is not None:
            os.close(self._w)
            # BRIEFLY. The end of the output comes when every holder of the pipe is gone, and a mux killed at its wall
            # can leave an ffmpeg or a Deno holding it.
            self._thread.join(0.5)


def _probe_cpu_us() -> int:
    """A fixed loop, in microseconds: about 7000 on an idle 2023 laptop-class core. The machine's speed at this moment."""
    started, x = time.perf_counter(), 0
    for i in range(60_000):
        x ^= i * 2654435761
    return int((time.perf_counter() - started) * 1e6)


def _probe_disk_us() -> int:
    """Microseconds per MB read from the image, off the disk and not out of memory. Asks for nothing more after 30 ms.

    ONE READ CAN TAKE FAR LONGER, so this never runs in a mux's way (_MuxReport). In a Preview on 2026-12-26 two first
    reads in 44 took 0.2 and 0.6 s for 64 KB, where the others were done in a few ms.
    """
    # A file of the image's own. `deno` on the PATH is a script, and what it runs was written after the start (deno.sh).
    fd = os.open(next(iter(glob.glob("/usr/local/lib/deno/part.*")), None) or shutil.which("ffmpeg") or "", os.O_RDONLY)
    try:
        want = 1 << 20
        at = random.randrange(0, max(1, os.fstat(fd).st_size - want)) & ~(CHUNK - 1)
        os.posix_fadvise(fd, at, want, os.POSIX_FADV_DONTNEED)
        started = time.perf_counter()
        got = 0
        while got < want and time.perf_counter() - started < 0.03:
            piece = len(os.pread(fd, CHUNK, at + got))
            if not piece:
                break
            got += piece
        return int((time.perf_counter() - started) * 1e6 * want / got)
    finally:
        os.close(fd)


def _cpu_times() -> dict:
    """What the kernel has counted so far, in ms: this machine's `busy`, `iowait`, `steal`, and its cgroup's `throttled`."""
    with open("/proc/stat") as f:
        user, nice, system, _idle, iowait, irq, softirq, steal = map(int, f.readline().split()[1:9])
    tick = 1000 / os.sysconf("SC_CLK_TCK")
    out = {"busy": (user + nice + system + irq + softirq) * tick, "iowait": iowait * tick, "steal": steal * tick}
    try:
        with open("/sys/fs/cgroup/cpu.stat") as f:
            out["throttled"] = next(int(ln.split()[1]) / 1000 for ln in f if ln.startswith("throttled_usec "))
    except (OSError, StopIteration, ValueError):
        pass   # no cgroup limit to be throttled by, or none this process can see
    return out


def _cpu_limit() -> int:
    """How much CPU this container may use, in percent of one: the cgroup's quota, else the number of processors."""
    try:
        with open("/sys/fs/cgroup/cpu.max") as f:
            quota, period = f.read().split()
        return int(quota) * 100 // int(period)
    except (OSError, ValueError):
        return (os.cpu_count() or 0) * 100


class _Peer:
    """One piece of yt-dlp or ffmpeg work, and the most that ran in this container while it did, itself included.

    A METADATA CALL AND THE CLIENT PROBE COUNT TOO: they are a yt-dlp on the same CPU. One `-J` beside a mux took its run
    from 4.4 s to 6.5 (measured in review, 2026-12-26).
    """
    most = 0


_peers: list[_Peer] = []
_peers_lock = threading.Lock()


def _enter_peer() -> _Peer:
    me = _Peer()
    with _peers_lock:
        _peers.append(me)
        for p in _peers:
            p.most = max(p.most, len(_peers))
    return me


def _leave_peer(me: _Peer) -> None:
    with _peers_lock:
        _peers.remove(me)


@contextlib.contextmanager
def _as_peer():
    me = _enter_peer()
    try:
        yield
    finally:
        _leave_peer(me)


class _MuxReport:
    """Everything the header says about one YouTube mux. Made before the run's own clock starts, in about 10 ms."""

    def __init__(self, me: _Peer):
        self.me = me
        self.once = {}
        for name, probe in (("cpu", _probe_cpu_us), ("limit", _cpu_limit)):
            self._ask(name, probe)
        try:
            # BESIDE THE RUN and not before it. One that is not back by the end is left out.
            threading.Thread(target=self._ask, args=("disk", _probe_disk_us), daemon=True).start()
        except RuntimeError:
            pass
        self.before = self._times()
        self.clock = _PhaseClock()

    def _ask(self, name, probe) -> None:
        try:
            self.once[name] = probe()
        except Exception:
            pass   # a number that could not be had is left out, and the Worker writes -1

    @staticmethod
    def _times() -> dict:
        try:
            return _cpu_times()
        except Exception:
            return {}

    def header(self, stage: dict, size: int = 0) -> str | None:
        """`name=number` pairs and one location code, and nothing that came from yt-dlp or the request."""
        try:
            after = self._times()
            place = os.environ.get("CLOUDFLARE_LOCATION", "").lower()
            numbers = {"run": stage["run_ms"], "up": stage["uptime_s"], **self.clock.ms, "bytes": size, **self.once.copy(),
                       **{k: after[k] - v for k, v in self.before.items() if k in after}, "peers": self.me.most}
            return ";".join([f"loc={place if _LOCATION.fullmatch(place) else 'none'}",
                             *(f"{k}={int(v)}" for k, v in numbers.items())])
        except Exception:
            return None


def _report_for(page, me: _Peer) -> _MuxReport | None:
    """A report for a YouTube page, and None for any other source or when one cannot be made."""
    try:
        host = urlsplit(page).hostname or "" if isinstance(page, str) else ""
        return _MuxReport(me) if host == "youtu.be" or f".{host}".endswith(".youtube.com") else None
    except Exception:
        return None


def _mux_page(page: str, out: str, jar=None, clock: _PhaseClock | None = None) -> None:
    # `--` ends option parsing so the (validated) url can never be read as a flag. yt-dlp shells out
    # to the ffmpeg in the image for the merge; it fetches media urls the site returns, which is why
    # the WORKER only ever hands this a page on an allowlisted site.
    cmd = [
        # --force-overwrites is LOAD-BEARING: the caller pre-creates `out` via tempfile.mkstemp, and
        # without this yt-dlp sees a file already at the output path, logs "already downloaded" and
        # SKIPS — exiting 0 with the 0-byte mkstemp file left in place, which the caller then reports as
        # "empty or oversized result". _mux_tracks does not need it (ffmpeg's -y overwrites); yt-dlp has
        # no -y, so this is the equivalent. (Measured 2026-07-22: every {page} resolve returned empty
        # until this was added — the bug masked whether the SITE was reachable at all.)
        "yt-dlp", "--no-playlist", "--no-warnings", "--quiet", "--force-overwrites",
        # `duration > 0` SILENTLY EXCLUDED EVERY SOURCE THAT DECLARES NO DURATION, and that is a class,
        # not an edge case: an Imgur gifv reports duration=None, so the old filter answered
        # `does not pass filter (duration < 1200 & duration > 0), skipping ..` and the video simply never
        # existed as far as the card was concerned (reproduced verbatim on i.imgur.com/A61SaA1.gifv,
        # 2026-07-26). `<?` is yt-dlp's own none-inclusive comparison ("use a '?' after the operator to
        # also match videos where the field is not present"), so the 1200s ceiling still binds everything
        # that DOES declare a duration — verified the same day: the gifv passes with dur=NA, a 12.0s
        # Streamable passes, and a 4830s Dailymotion is still rejected BY THIS FILTER (the same url
        # passes with no filter at all, so the rejection is the ceiling, not a dead link).
        #
        # `!is_live` IS NOT DECORATION — it PRESERVES a guarantee `duration > 0` was providing by
        # accident. A live stream reports duration=None, so the old lower bound rejected it; dropping
        # that bound without this would let a livestream through and it would download until
        # PROC_TIMEOUT burns a container slot. yt-dlp's unary `!` on a bool field is `v is False`, so
        # ordinary non-live videos pass. (There is no `|` operator inside a match-filter string —
        # `!duration | duration < 1200` is `ERROR: Invalid filter part`; OR exists only across
        # repeated --match-filter flags.)
        "--extractor-args", f"youtube:player_client={YT_PLAYER_CLIENTS}",
        "--match-filter", f"duration<?{MAX_SECONDS} & !is_live",
        "--max-filesize", str(MAX_BYTES),
        # The selector is YT_FORMAT_SELECTOR — see its definition for the resolution-cap argument.
        "-f", YT_FORMAT_SELECTOR,
        # DASH/fragmented sources download serially by default; 4 parallel fragments is a large latency win
        # on exactly the long-video case the cap above does not fully solve.
        "--concurrent-fragments", "4",
        "--merge-output-format", "mp4",
        "-o", out, "--", _safe_url(page),
    ]
    # RIGHT AFTER THE PROGRAM NAME, and deliberately not "just before the terminator".
    #
    # THE BUG THIS FIXES, caught by asserting on the built argv rather than by reading the code: the
    # first version spliced at a negative index counted from the end, and landed BETWEEN `-o` and its
    # value, producing `-o --cookies <path> <out> -- <url>`. yt-dlp reads that as an output TEMPLATE
    # named "--cookies", so every mux carrying a jar wrote to the wrong place and the jar path became a
    # stray positional. It could not fire until a pool was filled, so it would have shipped looking
    # fine and broken on the day the credentials arrived.
    #
    # Index 1 has no such hazard: yt-dlp options may appear anywhere before `--`, and nothing here is
    # positional except the url after it. It also cannot drift when the flag list below is edited,
    # which the negative index silently could.
    if jar is not None:
        cmd[1:1] = jar.args()
    # `--quiet` prints nothing, and the clock needs the lines. They go to stdout, so stderr is still only the errors.
    # YouTube only: everybody else's argv is the one they always had.
    if clock is not None:
        cmd[cmd.index("--quiet")] = "--no-progress"
    # MUX_PAGE_TIMEOUT, NOT PROC_TIMEOUT + 60. This one call downloads the whole video before it can
    # write a byte, so its wall scales with the source; the other two subprocesses do not, and one of
    # them is what src/muxpolicy.ts's tracks alarm is timed against. See MUX_PAGE_TIMEOUT's own note.
    # stderr is CAPTURED for the 502's `detail` (see _error_detail); `--quiet --no-warnings` above keep
    # it to the ERROR lines, so this is a few hundred bytes, not a progress log.
    try:
        with _Screen(clock.line) if clock is not None else contextlib.nullcontext(subprocess.DEVNULL) as screen:
            subprocess.run(cmd, check=True, timeout=MUX_PAGE_TIMEOUT, stdin=subprocess.DEVNULL,
                           stdout=screen, stderr=subprocess.PIPE)
    finally:
        if clock is not None:
            clock.stop()   # after the last line has been read


# A MUX RESULT HAS TO BE A WHOLE FILE, NOT MERELY A NON-EMPTY ONE.
#
# WHAT SHIPPED WITHOUT THIS. Measured 2026-10-05 from the Claude Code dev sandbox (a non-Cloudflare
# cloud IP) against production: /_media/yt%3AtxqiwrbYGrs/0 answered 200 video/mp4 with 59,576 bytes,
# which walk as ftyp(24) + moov(59,536) + free(8) + the first 8 bytes of an mdat whose header declares
# 4,398,607 bytes. The file stops right after that header, so not one sample is present. It is
# YouTube's own progressive mp4 written verbatim by `_mux_page`: ftyp `mp42`, "ISO Media file produced
# by Google Inc." and no Lavf tag, so no ffmpeg merge touched it. WHICH FORMAT it was is an inference,
# not a reading: one progressive file of h264 480x360 + aac fits format 18 and the selector's
# `b[ext=mp4][height<=?720]` arm, but nothing logged which format yt-dlp chose or why `134+140` was
# not taken. It came out short while yt-dlp still exited 0. The handler refused only size 0 or
# size > MAX_BYTES, so it answered 200, the Worker's putMuxed stored it at `mux/{refKey}/{index}`, and
# every later unfurl of that video is served the same broken file. WHY yt-dlp exited 0 on a short file
# was NOT determined.
#
# WHETHER IT HAPPENS EVERY TIME WAS NOT DETERMINED EITHER. The same check (a sibling run from the dev
# sandbox, 2026-10-05 around 00:50Z) fetched two other cold muxes from production, and both were
# complete, but neither took this path. Read from their saved bytes: YouTube _OBlgSz8sSM is an ffmpeg
# merge (Lavf61.7.103, h264 Main 480x360, which fits `134+140`), and Dailymotion x9hrdya is also
# ffmpeg-written (Lavf61.7.103). Only one of the two is YouTube, and they say nothing about the
# verbatim arm. Nobody re-muxed txqiwrbYGrs. If this video, or format 18 from this
# egress, comes back short every time, then after the stored object is deleted (see do_POST) every
# re-mux answers 502 and the card stays a still: honest, but not a playing video.
#
# WHY BOXES AND NOT ffprobe. The same 59,576 bytes, read in the dev sandbox with ffprobe 6.1.1, exit 0
# and report h264 480x360 + aac, duration 118.96s: the moov is intact, and a moov is all a probe reads.
# Only decoding finds the hole ("partial file", nothing written). Walking the top-level boxes finds it
# from the box sizes alone, without reading the file into memory and without a second subprocess.
#
# WHAT THE OUTPUT CAN BE, read from `_mux_tracks`, `_mux_page` and the pinned yt-dlp 2026.8.19 source:
#   * `_mux_tracks` is ffmpeg `-f mp4`: always ISO-BMFF.
#   * `_mux_page` with a SPLIT selection (`134+140`, `bv*+ba`) merges through ffmpeg into mp4, because of
#     `--merge-output-format mp4`: always ISO-BMFF.
#   * `_mux_page` with ONE format writes that format's bytes VERBATIM to `-o out`. A literal output path
#     is not re-extensioned (YoutubeDL._prepare_filename), and nothing remuxes it. That is the case that
#     broke. It is ISO-BMFF for every `ext=mp4` arm, and HLS with ext mp4 is too (FFmpegFixupM3u8PP
#     rewrites MPEG-TS into mp4), but the `b[height<=?720]` and bare `b` arms admit a progressive format
#     of ANY ext. So WebM/Matroska, FLV and MPEG-TS can reach this file under a .mp4 name.
#   Fragmented MP4 (ftyp, moov, then moof+mdat pairs) arrives from a fragmented HLS or DASH download,
#   and passes: every box in it is whole.
#
# THOSE THREE FOREIGN CONTAINERS ARE PASSED THROUGH AS BEFORE, explicitly, and not judged. This walk
# cannot say whether one is complete, and refusing them would turn a card that may play today into a
# 503 on a guess: whether Discord plays a WebM served as video/mp4 is not measured. Whether any platform
# this container serves reaches those arms at all is not measured either. They are recognised by their
# signatures, none of which can open a valid file here: each, read as a box size, is larger than the
# default MAX_BYTES.
# ANYTHING ELSE that does not walk is refused.
#
# WHAT "COMPLETE" PROVES. Every top-level box is whole, nothing trails the last one, there is a moov,
# and at least one mdat carries data. So it catches ONE OUTPUT FILE THAT STOPS INSIDE A BOX, or that
# has no moov or no media. A verbatim download keeps whatever bytes arrived, so a short one stops
# inside a box, and that is the measured defect.
#
# WHAT IT DOES NOT SEE: A SHORT INPUT THAT ffmpeg REWROTE. ffmpeg writes whole boxes around whatever it
# managed to read, and exits 0. Measured 2026-10-05 in the dev sandbox with ffmpeg 6.1.1 (production
# runs a 7.1.x, which was not tried), using `-c copy -movflags +faststart -f mp4`, the flags
# `_mux_tracks` and `--merge-output-format mp4` both reach:
#   * a 20s faststart mp4 cut to the production shape (ending 8 bytes into its mdat) logs "partial
#     file", exits 0, and writes 262 bytes: ftyp 32, a moov of 214 with no streams, free 8, and an mdat
#     of 8 with nothing in it. The empty-mdat rule below refuses that one.
#   * the same file cut halfway through its mdat comes out as a whole 9.87s file, and nothing here can
#     tell it from a real 9.87s video. It passes.
# So a short download on the merge arms (`134+140`, `bv*+ba`), on a `{video}` tracks mux, or through
# the HLS fixup is caught only when not one sample survived. A fragmented file that ends on a whole
# fragment passes too (measured the same way: an ffmpeg `frag_keyframe+empty_moov` file cut at a moof
# walks as complete), and so, by reading rather than measurement, does one missing a fragment from the
# middle: yt-dlp 2026.8.19 skips an unavailable fragment by default (`skip_unavailable_fragments`,
# options.py) and concatenates the rest. Whether any of these happens in production was NOT measured. Comparing the output's duration with the duration the
# extractor declared would cover them, and is a separate change. The walk also does not prove the
# moov's sample offsets land inside the mdat; that was not seen, and not looked for.
#
# THE RULES, and what each one stops:
#   * size 1 means a 64-bit largesize follows; size 0 means "to the end of the file" (ISO/IEC 14496-12).
#     Both are legal, and refusing either would refuse a valid file.
#   * a box smaller than its own header (8, 16 with a largesize, +16 for `uuid`'s extended type) is not
#     a box, and following it would loop or walk backwards.
#   * a box ending past EOF is THE measured defect.
#   * trailing bytes that do not form a box are refused, because a few bytes after the last whole box
#     are indistinguishable from a download that stopped inside the next box's header.
#   * every top-level type must be four printable ASCII characters, as every top-level type is (ftyp,
#     moov, mdat, free, skip, wide, moof, mfra, sidx, styp, uuid, ...). Without the rule, eight trailing
#     zero bytes would read as a size-0 box and pass as "the rest of the file".
#   * a moov, and AT LEAST ONE mdat WITH DATA IN IT, because a file without either has nothing to play.
#     "With data" is what refuses ffmpeg's 262-byte rewrite above, whose boxes are all whole. It is at
#     least one and not every one, so an empty mdat beside a real one is not refused on a reading the
#     measurement never made.
#   * at most MP4_MAX_BOXES top-level boxes. The walk runs after the subprocess, so no wall bounds it.
#     Timed in the dev sandbox: 1,000,000 eight-byte boxes walk in 1.05s, so a MAX_BYTES file made of
#     nothing else (~49M boxes) would hold a resolver slot for about a minute there, and longer on the
#     instance's fraction of a vCPU. The densest real layout, one moof+mdat pair per frame at 60 fps for
#     MAX_SECONDS, is 180,000 boxes, so a file past the cap is refused rather than walked to the end.
#     That refusal shares the "incomplete result" string although such a file need not be short.
MP4_COMPLETE, MP4_INCOMPLETE, MP4_FOREIGN = "complete", "incomplete", "foreign"
MP4_MAX_BOXES = 1_000_000


def _mux_result_verdict(path: str) -> str:
    """`MP4_COMPLETE`, `MP4_INCOMPLETE` or `MP4_FOREIGN` for the file at `path`. See the note above.

    Seeks from box to box and reads only headers, so the cost is one small read per top-level box
    rather than the file.
    """
    total = os.path.getsize(path)
    seen, media = set(), False
    with open(path, "rb") as f:
        head = f.read(189)
        if (head[:4] == b"\x1aE\xdf\xa3"                                  # EBML: WebM / Matroska
                or head[:3] == b"FLV"                                      # FLV
                or (len(head) == 189 and head[0] == 0x47 == head[188])):  # MPEG-TS: two sync bytes
            return MP4_FOREIGN
        offset = boxes = 0
        while offset < total:
            f.seek(offset)
            hdr = f.read(8)
            if len(hdr) < 8:
                return MP4_INCOMPLETE
            size, kind = struct.unpack(">I4s", hdr)
            header = 8
            if size == 1:
                large = f.read(8)
                if len(large) < 8:
                    return MP4_INCOMPLETE
                size, header = struct.unpack(">Q", large)[0], 16
            elif size == 0:
                size = total - offset
            if kind == b"uuid":
                header += 16
            if not all(0x20 <= c <= 0x7E for c in kind):
                return MP4_INCOMPLETE
            if size < header or offset + size > total:
                return MP4_INCOMPLETE
            seen.add(kind)
            if kind == b"mdat" and size > header:
                media = True
            offset += size
            boxes += 1
            if boxes > MP4_MAX_BOXES:
                return MP4_INCOMPLETE
    return MP4_COMPLETE if b"moov" in seen and media else MP4_INCOMPLETE


def _mux_sources(d: dict) -> tuple[str | None, str | None]:
    """The direct format urls `_mux_page` would resolve, or (None, None) to make the Worker use it.

    WHY THIS RE-IMPLEMENTS AN ADMISSION RULE INSTEAD OF JUST FORWARDING A URL. The duration ceiling
    is enforced by `_mux_page`'s `--match-filter duration<?MAX_SECONDS & !is_live`, which is a
    yt-dlp flag. `_mux_tracks` is ffmpeg, and ffmpeg has no such filter — so handing the Worker a url
    for a source that filter would REFUSE deletes the ceiling silently. A livestream would then run
    until PROC_TIMEOUT burned a container slot, which is the exact failure the filter was added for.

    DELIBERATELY STRICTER THAN THE FILTER IT MIRRORS. `duration<?N` is non-strict — a source with NO
    duration passes it — because yt-dlp still stops such a download on `--max-filesize`. Here the
    unknown-duration case returns (None, None) and takes the slow path instead, because the fast path
    has no equivalent stop. Refusing to shortcut is always safe; the cost is one re-extraction.
    """
    if d.get("is_live"):
        return None, None
    duration = d.get("duration")
    if not (isinstance(duration, (int, float)) and 0 < duration < MAX_SECONDS):
        return None, None
    # A SPLIT SELECTION ARRIVES AS requested_formats (video first, audio second) and a progressive one
    # as a bare top-level `url` — the same two shapes `_mux_tracks(video, audio)` already takes.
    requested = d.get("requested_formats")
    if isinstance(requested, list) and requested:
        video = requested[0].get("url") if isinstance(requested[0], dict) else None
        audio = requested[1].get("url") if len(requested) > 1 and isinstance(requested[1], dict) else None
        return (video, audio) if isinstance(video, str) and video else (None, None)
    url = d.get("url")
    return (url, None) if isinstance(url, str) and url else (None, None)


def _format_selected(d: dict) -> bool:
    """Did this extract's format selection pick something downloadable? The fact the Worker's YouTube
    age gate is decided on, so it has to be the extract's own answer and not an inference from age_limit.

    WHY age_limit CANNOT ANSWER IT. yt-dlp sets `age_limit` from the video's own labels
    (`isFamilySafe` in the microformat, the page's `isFamilyFriendly` and `og:restrictions:age` metas;
    read in the pinned 2026.11.23 source, yt_dlp/extractor/youtube/_video.py), never from whether the
    call got formats. A logged-in extract that can play the video still says 18. On age_limit alone the
    Worker refused a video its own jarred mux had already stored: measured 2026-11-29 through
    production's /_media route, mux/yt:G0sORVBL4kM/0 was a 10,740,562-byte mp4 (mvhd 176.54 s, one
    video and one sound track) while the card for that id still said "Sign-in required".

    THE SELECTION, NOT len(formats). The selector is what _mux_page downloads, so "it selected a format"
    is the closest this call can get to "the mux will have something to fetch". A non-empty `formats`
    list says less: it can hold storyboard images, which no selector arm here can pick. A selected
    format arrives in the two shapes _mux_sources already reads, `requested_formats` for a split pick
    and a top-level `url` for a progressive one. With none, --ignore-no-formats-error leaves neither.

    NOT _mux_sources, although it reads the same two fields. That one also answers (None, None) for a
    livestream, an unknown duration and anything over MAX_SECONDS, because it decides whether the
    Worker may skip a second extraction. Reusing it here would call a long or live video "no format
    selected" and put the age note on an ordinary age-restricted card for the wrong reason.
    """
    requested = d.get("requested_formats")
    if isinstance(requested, list) and requested:
        first = requested[0]
        return isinstance(first, dict) and isinstance(first.get("url"), str) and bool(first["url"])
    url = d.get("url")
    return isinstance(url, str) and bool(url)


def _meta_page(page: str, jar=None) -> dict:
    # Metadata ONLY (no download) — the title + thumbnail for the card, for platforms whose crawler/oembed
    # surface is gated from datacenter egress but whose video yt-dlp still resolves (Facebook: Meta decoys
    # facebookexternalhit from datacenter, but yt-dlp extracts the video). Same SSRF guard + `--` as the mux.
    # --ignore-no-formats-error IS WHAT MAKES AN AGE-GATED VIDEO RENDER AT ALL. Without it, a video
    # yt-dlp cannot get formats for exits non-zero and `check=True` raises, so the Worker gets NOTHING:
    # no title, no thumbnail, and no timestamp -- which is why an age-restricted YouTube card showed
    # 1 January 1970. Measured 2026-07-30 on yt:G0sORVBL4kM (age_limit 18, embedding disabled, so
    # genuinely unplayable without cookies): WITH the flag the same call returns _type=video,
    # title, uploader, thumbnail, duration=177, timestamp=1605871096 and age_limit=18, with
    # formats: 0. The post is still correctly unplayable -- it just stops being anonymous.
    # THE SAME CLIENT LIST AS THE MUX, deliberately. RESOLVER_GENERATION g4 exists because the
    # width/height this call reports have to describe the format `_mux_page`'s selector will pick;
    # asking a different client here would reintroduce that disagreement, and a card would advertise
    # dimensions for a format nobody downloads.
    # -f YT_FORMAT_SELECTOR IS WHAT LETS THE MUX SKIP A SECOND EXTRACTION. Without it this call
    # returned yt-dlp's default pick and no url, so `_mux_page` re-ran the WHOLE extraction — measured
    # 2026-08-22, ~5.0s of YouTube player-API round trips plus a Deno JS challenge, paid twice on
    # every cold card (a 20.4s cold mux against a 1.8s download of the same bytes).
    #
    # IT DOES NOT BREAK THE AGE-GATED CASE, which is the thing --ignore-no-formats-error exists for.
    # Measured 2026-08-22 on yt:G0sORVBL4kM (age_limit 18, formats: 0): WITH and WITHOUT -f the answer
    # is identical — title present, formats 0, age_limit 18 — because the flag suppresses the "no
    # formats" exit before selection is ever reached.
    cmd = ["yt-dlp", "-J", "--no-warnings", "--no-playlist", "--ignore-no-formats-error",
           "-f", YT_FORMAT_SELECTOR,
           "--extractor-args", f"youtube:player_client={YT_PLAYER_CLIENTS}",
           "--", _safe_url(page)]
    # WITH A JAR THIS IS THE CALL THAT STOPS RETURNING `formats: 0`. The comment above records the
    # measurement anonymously (yt:G0sORVBL4kM, age_limit 18, formats: 0, "genuinely unplayable
    # without cookies"); a logged-in jar is what makes that same id resolvable, and it is why the
    # meta path takes cookies too rather than only the mux.
    #
    # Index 1, matching _mux_page. This one was correct as a negative splice and is changed anyway, so
    # the two cannot be reasoned about differently — see the note there for what that cost.
    if jar is not None:
        cmd[1:1] = jar.args()
    proc = subprocess.run(cmd, check=True, timeout=PROC_TIMEOUT, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    d = json.loads(proc.stdout or b"{}")
    # WIDTH/HEIGHT ARE NOT DECORATION — without them the card ships og:video:width="0" (measured
    # 2026-07-25 on /share/v/Fixture03X), and 0x0 tells a client nothing about the file it is about to
    # fetch. yt-dlp copies the SELECTED format's dimensions to the top level; a Facebook progressive
    # 'sd'/'hd' format carries no height at all, so fall back to a format that does.
    #
    # THE FALLBACK MIRRORS _mux_page's OWN SELECTOR, and that is the point of the `capped or sized`
    # line rather than a bare max(): the selector's general arms ask for `height<=?720`, so picking the
    # TALLEST format here with no ceiling could assert 1080x1920 on a card whose /_media/ url then
    # serves 405x720. Prefer the tallest format at or under 720, and fall back to the tallest overall
    # only when none qualifies — which is exactly what the selector's final `/b[ext=mp4]/…/b` arm does.
    #
    # ON YOUTUBE THE MUX NOW TAKES 360p, not "the tallest under 720", because the first arm is the
    # 134+140 itag pair. This fallback is therefore a LOOSER bound than the truth on that platform —
    # it can only over-state, never under-state. Not a live bug: normalizeYouTube hardcodes w:0/h:0 for
    # yt and this branch only runs when the top-level width/height are missing, so no YouTube card
    # reads these numbers. Written down because the next person to widen the fallback needs to know
    # the mirror is no longer exact.
    #
    # WHAT THESE NUMBERS DESCRIBE, stated exactly: the format we EXPECT the mux to select. It is not a
    # probe of the produced file. The residual gap is the `?` in `height<=?720`, which is non-strict —
    # a format carrying NO height qualifies regardless of its real size — and that is not hypothetical:
    # on /share/v/Fixture03X the top level says 576x1024 (height > 720) and ffprobe of the mp4
    # _mux_page actually produced also says 576x1024, because the Facebook progressive format it chose
    # declares no height. So the two agree there, and the ceiling below only ever removes a claim we
    # could not have kept.
    w, h = d.get("width"), d.get("height")
    if not (isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0):
        sized = [f for f in (d.get("formats") or [])
                 if isinstance(f.get("width"), int) and isinstance(f.get("height"), int)
                 and f["width"] > 0 and f["height"] > 0]
        capped = [f for f in sized if f["height"] <= 720]
        best = max(capped or sized, key=lambda f: f["height"], default=None)
        w, h = (best["width"], best["height"]) if best else (None, None)
    # A DUMB PASSTHROUGH — every field below is already in the JSON we parse, no second yt-dlp call.
    # All judgement (which uploader strings are real names, how a packed title is unpacked) lives in
    # src/platforms/facebook/normalize.ts, because that half is pure and unit-testable with no network.
    # uploader/description/uploader_id: Facebook packs "<counts> | <caption> | <creator>" into its
    # og:title, which is what `title` falls back to — the STRUCTURED fields are the only clean creator
    # and caption available (measured 2026-07-25: uploader 'PhillyBanana ', description 'Are you
    # "Disturbed"', against a title of '3.9K reactions · 292 shares | Are you "Disturbed" | PhillyBanana').
    # CHANGING THIS DICT REQUIRES BUMPING BOTH GENERATIONS in src/worker.ts. RESOLVER_GENERATION,
    # because a pooled instance keeps running the image it booted with until it sleeps or is replaced, so otherwise
    # the new fields just stay undefined. And META_GENERATION, because records already persisted in the
    # OLD shape are read back for up to 30 days. They were one string until 2026-08-29 and the reason
    # given here only ever covered the first of the two.
    # _type DISTINGUISHES A VIDEO FROM A PLAYLIST, and without it the Worker cannot. Its content
    # assertion is "title is a non-empty string", which an Imgur ALBUM passes — measured 2026-07-26:
    # imgur.com/a/iX265HX yields _type='playlist' with a title and NOTHING else (no thumbnail, no
    # dimensions, no duration, no timestamp), so the card would ship as a bare headline with no
    # picture and a video url that resolves to nothing. It also keeps a playlist away from _mux_page,
    # which is untested on one and probably wrong (`-o out` + --force-overwrites means several entries
    # write over one path, and --no-playlist does not help — these are PURE playlists, not video+list).
    mux_video, mux_audio = _mux_sources(d)
    return {
        "_type": d.get("_type"),
        # THE TWO FIELDS THAT LET THE WORKER SKIP AN EXTRACTION. Absent/null means "no shortcut, mux
        # from the page" — every caller must treat them as optional, because they are null for a
        # livestream, an unknown duration, an age-gated source with no formats, and any older pooled
        # instance still running a pre-g12 image.
        "mux_video": mux_video, "mux_audio": mux_audio,
        "title": d.get("title"), "thumbnail": d.get("thumbnail"),
        "uploader": d.get("uploader"), "uploader_id": d.get("uploader_id"),
        "uploader_url": d.get("uploader_url"), "description": d.get("description"),
        "width": w, "height": h, "duration": d.get("duration"), "timestamp": d.get("timestamp"),
        # upload_date IS THE DATE THAT SURVIVES WHEN timestamp DOES NOT, and forwarding only the
        # latter was a live defect rather than an omission. yt-dlp builds `timestamp` solely from a
        # timezone-bearing microformat, and several of its YouTube player clients do not carry one --
        # so the dict comes back complete (title, description, counts, duration, age_limit) with
        # `timestamp: None` and `upload_date: '20091025'` sitting right beside it. The Worker requires
        # a numeric timestamp to accept a record at all, so it threw the WHOLE dict away, cached
        # nothing, and then read its own rejection as evidence the video was gone. Which client
        # answers varies per request, which is why the symptom was intermittent.
        #
        # YYYYMMDD, a plain string, no timezone. The Worker normalises it to UTC midnight and prefers
        # `timestamp` whenever it has one -- see uploadDateFrom.
        "upload_date": d.get("upload_date"),
        # age_limit LETS THE CARD SAY WHY IT CANNOT PLAY. yt-dlp reports 18 for an age-restricted
        # video even when it can fetch no formats for it, so this is the one signal that separates
        # "gated" from "extraction broke" -- which look identical to the Worker otherwise.
        "age_limit": d.get("age_limit"),
        # AND WHETHER THIS EXTRACT COULD PLAY IT ANYWAY, which age_limit cannot say (see
        # _format_selected). The Worker lets a YouTube age wall stand only when the extract that
        # measured it, logged in, selected no format.
        #
        # ALWAYS PRESENT, false included, unlike the passthroughs around it. The Worker reads an ABSENT
        # key as "this answer came from an image older than the field" and asks again, so an omitted
        # false would make every walled video re-extract on every view instead of being believed.
        "format_selected": _format_selected(d),
        # THE COUNTS, added 2026-08-01 because a YouTube card had none and there was nowhere to get
        # them: oEmbed carries no counts and this dict did not either, so `counts: {}` was not a
        # normalizer oversight, it was the whole supply.
        #
        # ALREADY IN THE JSON WE PARSE -- no second yt-dlp call, same dumb passthrough as everything
        # above. NULL IS NORMAL AND MUST STAY NULL: a channel can hide its like count, and comments
        # can be disabled entirely, in which case yt-dlp reports None rather than 0. The Worker's
        # renderer already drops a count that is not a positive finite number, so passing the None
        # through says "unknown" while coercing it to 0 would render a confident lie.
        "view_count": d.get("view_count"),
        "like_count": d.get("like_count"),
        "comment_count": d.get("comment_count"),
    }


# ===================================================================================================
# THE CLIENT PROBE — the instrument this project has never had.
# ===================================================================================================
#
# WHY IT EXISTS. Every question about WHICH YouTube player client works has been argued from a laptop,
# and a laptop is a residential IP. Measured 2026-08-28, our configured list answers 5 of 6 test videos
# residentially — and tells us nothing, because the failures that actually reach users are
# Cloudflare-egress-only: ~40-50% of Worker-egress YouTube requests are refused while every one of them
# succeeds residentially in the same minute. Three separate "fixes" have shipped on residential
# evidence and done nothing in production. This runs the same comparison INSIDE the container, ON that
# egress, and reports which clients answered.
#
# IT TAKES NO INPUT, and that is a property of the design rather than a promise — the same rule
# `/_smoke` keeps. The video id is a constant below and the client list is a constant below; there is
# no parameter a caller can point at anything. A version of this accepting `?url=` would be an open
# yt-dlp relay wearing a diagnostic badge.
#
# IT ASSERTS ON BYTES, NOT ON A FORMAT LIST. A client that lists twenty formats and then gets 403 from
# googlevideo is a BROKEN client that looks healthy — that is exactly the shape of the outage this
# project spent weeks on. So each client is asked to extract AND then the chosen format URL is
# range-fetched. `gvs` is the answer that matters; `formats` is context.
PROBE_VIDEO = "jNQXAC9IVRw"      # "Me at the zoo" — the same id src/smoke.ts pins, for the same reason
PROBE_RANGE = 65535              # bytes to pull; enough to prove GVS served us, cheap enough to spam
PROBE_TIMEOUT = int(os.environ.get("PROBE_TIMEOUT", "45"))   # per client, wall clock

# The clients worth asking about, and why each is here rather than a table copied from yt-dlp:
#   default        - what yt-dlp picks unaided. On 2026.7.4 this 403'd, which is the whole reason
#                    YT_PLAYER_CLIENTS exists; on 2026.8.19 it downloads. Worth watching from here.
#   web_embedded   - ours, first. No PO token needed, but EMBEDDABLE videos only.
#   tv_simply/mweb - ours, the fallbacks. yt-dlp's table says both need a GVS PO token we cannot mint.
#   web_safari     - not ours. Its HLS formats are documented as needing no GVS token; measured
#                    residentially it served a 720p muxed stream for one video out of six.
#   android_vr     - not ours. yt-dlp's table currently says "no token required", which CONTRADICTS
#                    this repo's own Dockerfile comment. Only production can settle that.
PROBE_CLIENTS = ("default", "web_embedded", "tv_simply", "mweb", "web_safari", "android_vr")


def _probe_one(client):
    """Ask ONE client for the probe video, then try to actually fetch bytes. Never raises."""
    row = {"client": client, "extracted": False, "formats": 0, "gvs": "not-reached", "bytes": 0,
           "error": "", "ms": 0}
    started = time.monotonic()
    try:
        cmd = ["yt-dlp", "--skip-download", "-J", "--no-warnings"]
        # `default` means "pass no override at all" — NOT the literal string "default", which yt-dlp
        # would treat as a client name and which this repo has already been bitten by: mixing
        # `default` into an explicit list re-poisons format selection (see YT_PLAYER_CLIENTS).
        if client != "default":
            cmd += ["--extractor-args", f"youtube:player_client={client}"]
        cmd += ["-f", YT_FORMAT_SELECTOR, "--", f"https://www.youtube.com/watch?v={PROBE_VIDEO}"]
        out = subprocess.run(cmd, capture_output=True, timeout=PROBE_TIMEOUT, stdin=subprocess.DEVNULL)
        if out.returncode != 0:
            row["error"] = _probe_error(out.stderr)
            return row
        info = json.loads(out.stdout or b"{}")
        row["extracted"] = True
        row["formats"] = len(info.get("formats") or [])
        url = info.get("url") or ((info.get("requested_formats") or [{}])[0].get("url"))
        if not isinstance(url, str) or not url:
            row["gvs"] = "no-url"
            return row
        # THE PART THAT COUNTS. Everything above is yt-dlp talking to itself; this is googlevideo
        # deciding whether THIS egress may have the bytes.
        # THROUGH THE SAME GATE AS EVERYTHING ELSE. This url is googlevideo's, derived from a
        # hardcoded video id, so it is not attacker-controlled — but that is a property of today's
        # code rather than of this function, and _safe_url costs one call. It also refuses a
        # `-`-prefixed string, which matters because this value reaches a network call.
        req = urllib.request.Request(_safe_url(url), headers={"range": f"bytes=0-{PROBE_RANGE}",
                                                              "user-agent": _PROBE_UA})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                body = r.read(PROBE_RANGE + 1)
            row["bytes"] = len(body)
            row["gvs"] = "ok" if body else "empty"
        except urllib.error.HTTPError as e:
            row["gvs"] = f"http-{e.code}"
        except Exception as e:
            row["gvs"] = "fetch-failed"
            row["error"] = type(e).__name__
    except subprocess.TimeoutExpired:
        row["error"] = "timeout"
    except Exception as e:
        row["error"] = type(e).__name__
    finally:
        row["ms"] = int((time.monotonic() - started) * 1000)
    return row


_PROBE_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
             "Chrome/131.0.0.0 Safari/537.36")


def _probe_error(stderr):
    """One short line from yt-dlp's stderr — never the whole thing, which can carry urls."""
    text = (stderr or b"").decode("utf-8", "replace")
    for line in text.splitlines():
        if "ERROR" in line:
            # Truncated deliberately: a yt-dlp error can echo a signed googlevideo url, and this
            # string ends up in an HTTP response.
            return line.strip()[:160]
    return text.strip().splitlines()[-1][:160] if text.strip() else "failed"


PROBE_TIKTOK = "https://www.tiktok.com/@.g.r.b/video/7246058829106973978"


def _probe_tiktok():
    """CAN THIS CONTAINER SERVE A TIKTOK VIDEO? The one question the Worker half cannot answer.

    WHY IT EXISTS, 2026-08-30. Every TikTok on the site hands Discord a TWO-HOP redirect, because
    src/platforms/tiktok/fetch.ts's resolveAwemeUrl returns null for all of them: it fetches
    `www.tiktok.com/aweme/v1/play/` expecting a 302 and gets a 404 HTML page instead. That is not our
    bug — the SAME failure was reproduced against fxTikTok's own Cloudflare Worker
    (fxtiktok-rewrite-dev.dargy.workers.dev, their `OFF_LOAD` staging target), which answered with
    `location: https://www.tiktok.com/404?fromUrl=/aweme/v1/play/...` for the same video. Cloudflare
    WORKER egress cannot resolve that endpoint, for them or for us.

    fxTikTok's production works because it does not try to: `wrangler.toml` sets
    `OFF_LOAD = "https://offload.tnktok.com"`, and `src/offload.ts` is a plain Bun server behind a
    Dockerfile, i.e. their own box behind Cloudflare's proxy. This container is the equivalent box we
    already own, so the whole question is whether ITS egress reaches TikTok where the Worker's does
    not. Nothing short of running here can answer that, which is why this is a probe and not a guess.

    WHAT IT REPORTS AND WHY IT IS TWO STEPS. `extracted` says yt-dlp got the metadata; `bytes` says a
    format url actually served. Both matter and they fail independently — yt-dlp returns
    `*-webapp-prime.us.tiktok.com` urls that tiktok/normalize.ts records as 403 WITHOUT A COOKIE, so
    an extract that yields urls nobody can fetch is a false positive. `host` is published because
    which CDN family answers is the thing a future reader needs; the url itself never is (it is
    signed, and this string goes into an HTTP response).

    Never raises: a diagnostic that 500s tells an operator less than one that says it could not run.
    """
    row = {"page": PROBE_TIKTOK, "extracted": False, "formats": 0, "host": "",
           "fetch": "not-reached", "bytes": 0, "error": "", "ms": 0}
    started = time.monotonic()
    try:
        cmd = ["yt-dlp", "--skip-download", "-J", "--no-warnings", "--", PROBE_TIKTOK]
        out = subprocess.run(cmd, capture_output=True, timeout=PROBE_TIMEOUT, stdin=subprocess.DEVNULL)
        if out.returncode != 0:
            row["error"] = _probe_error(out.stderr)
            return row
        info = json.loads(out.stdout or b"{}")
        row["extracted"] = True
        row["formats"] = len(info.get("formats") or [])
        # THE FORMAT, NOT JUST ITS URL, because the headers below live on the format object.
        fmt = info if info.get("url") else ((info.get("requested_formats") or [{}])[0])
        url = fmt.get("url")
        if not isinstance(url, str) or not url:
            row["fetch"] = "no-url"
            return row
        try:
            row["host"] = urlsplit(url).hostname or ""
        except Exception:
            row["host"] = ""
        # SEND YT-DLP'S OWN HEADERS, and this correction is the entire point of the second version
        # of this probe. The first one fetched with a bare UA and a Range and reported
        # `fetch: http-403` from production on 2026-08-30 -- which reads exactly like the
        # `*-webapp-prime` cookie gate tiktok/normalize.ts documents, and is NOT that. yt-dlp hands
        # back a `http_headers` dict per format (Referer, and whatever else the extractor negotiated)
        # and the real mux path uses them because yt-dlp does the downloading. A probe that omits
        # them measures a request nothing in this system ever makes, and answers 403 to a question
        # nobody asked. Control, same yt-dlp, same post, run locally: the download completes at
        # 2,321,023 bytes of valid ISO Media.
        #
        # `range` and the UA are set FIRST so a format that carries its own user-agent wins, and a
        # format that does not still gets the one the rest of this file uses.
        hdrs = {"range": f"bytes=0-{PROBE_RANGE}", "user-agent": _PROBE_UA}
        for k, val in (fmt.get("http_headers") or {}).items():
            # Never let an upstream header dictate the byte range we asked for.
            if isinstance(k, str) and isinstance(val, str) and k.lower() != "range":
                hdrs[k] = val
        row["hdrs"] = sorted(h.lower() for h in hdrs)
        req = urllib.request.Request(_safe_url(url), headers=hdrs)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                body = r.read(PROBE_RANGE + 1)
            row["bytes"] = len(body)
            row["fetch"] = "ok" if body else "empty"
        except urllib.error.HTTPError as e:
            # 403 here is the EXPECTED shape if the webapp-prime cookie gate applies to this egress
            # too — see tiktok/normalize.ts. It is a real answer, not an error.
            row["fetch"] = f"http-{e.code}"
        except Exception as e:
            row["fetch"] = "fetch-failed"
            row["error"] = type(e).__name__
    except subprocess.TimeoutExpired:
        row["error"] = "timeout"
    except Exception as e:
        row["error"] = type(e).__name__
    finally:
        row["ms"] = int((time.monotonic() - started) * 1000)
    return row


# A VIDEO WHOSE ONLY DOWNLOADABLE FORMATS, FOR OUR CLIENTS, ARE HLS. Measured 2026-11-24 from a
# residential connection with yt-dlp 2026.11.23 and Deno: under YT_PLAYER_CLIENTS every https format of
# this video was skipped (web_embedded and mweb "missing a URL", the SABR-only experiment; tv_simply
# "require a GVS PO Token"), and the exact _mux_page argv selected `95-21`, both m3u8. It downloaded
# there, 4,403,386 bytes, and production answered `mux failed` (502) on every attempt for 25 minutes.
# PROBE_VIDEO cannot see this path: "Me at the zoo" still has https formats, so the rows above pass
# while this video cannot mux. If this one is ever taken down, `extracted: false` says so; pick another
# whose https formats are all skipped under YT_PLAYER_CLIENTS.
PROBE_HLS_VIDEO = "zp8_bKhhnlw"


def _probe_hls():
    """CAN THIS EGRESS FETCH YOUTUBE HLS? The path the mux takes when YouTube offers us nothing else.

    THREE STEPS, because each fails for a different reason and only the last is the download:
      1. extract with YT_PLAYER_CLIENTS and YT_FORMAT_SELECTOR, the mux's own arguments, and report what
         was picked (`picked`, `protocols`): if no m3u8 is picked, this video is not on the HLS path here;
      2. fetch the picked format's playlist (`playlist`: `ok` means HTTP 200 and an #EXTM3U body);
      3. fetch the first PROBE_RANGE bytes of its first segment (`segment`, `bytes`).
    Every fetch carries yt-dlp's own per-format headers, the lesson of _probe_tiktok's second version.
    No url is published: they are signed, and this goes into an HTTP response. Only `host` is.

    Never raises, and takes no input, for the same reasons as the rows above.
    """
    row = {"video": PROBE_HLS_VIDEO, "extracted": False, "formats": 0, "picked": "", "protocols": [],
           "host": "", "playlist": "not-reached", "segment": "not-reached", "bytes": 0, "error": "",
           "ms": 0}
    started = time.monotonic()
    try:
        cmd = ["yt-dlp", "--skip-download", "-J", "--no-warnings",
               "--extractor-args", f"youtube:player_client={YT_PLAYER_CLIENTS}",
               "-f", YT_FORMAT_SELECTOR, "--", f"https://www.youtube.com/watch?v={PROBE_HLS_VIDEO}"]
        out = subprocess.run(cmd, capture_output=True, timeout=PROBE_TIMEOUT, stdin=subprocess.DEVNULL)
        if out.returncode != 0:
            row["error"] = _probe_error(out.stderr)
            return row
        info = json.loads(out.stdout or b"{}")
        row["extracted"] = True
        row["formats"] = len(info.get("formats") or [])
        picked = info.get("requested_formats") or [info]
        row["picked"] = str(info.get("format_id") or "")
        row["protocols"] = [str(f.get("protocol") or "") for f in picked]
        fmt = next((f for f in picked if "m3u8" in str(f.get("protocol") or "")), None)
        if fmt is None:
            row["playlist"] = "not-hls"
            return row
        url = fmt.get("url")
        if not isinstance(url, str) or not url:
            row["playlist"] = "no-url"
            return row
        try:
            row["host"] = urlsplit(url).hostname or ""
        except Exception:
            row["host"] = ""
        hdrs = {"user-agent": _PROBE_UA}
        for k, val in (fmt.get("http_headers") or {}).items():
            if isinstance(k, str) and isinstance(val, str) and k.lower() != "range":
                hdrs[k] = val
        try:
            req = urllib.request.Request(_safe_url(url), headers=hdrs)
            with urllib.request.urlopen(req, timeout=20) as r:
                text = r.read(1 << 20).decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            row["playlist"] = f"http-{e.code}"
            return row
        if not text.lstrip().startswith("#EXTM3U"):
            # A 200 that is not a playlist is a decoy (CLAUDE.md: assert on content, never on status).
            row["playlist"] = "not-a-playlist"
            return row
        row["playlist"] = "ok"
        first = next((ln.strip() for ln in text.splitlines() if ln.strip() and not ln.startswith("#")), "")
        if not first:
            row["segment"] = "none-listed"
            return row
        seg_hdrs = dict(hdrs, range=f"bytes=0-{PROBE_RANGE}")
        try:
            req = urllib.request.Request(_safe_url(urljoin(url, first)), headers=seg_hdrs)
            with urllib.request.urlopen(req, timeout=20) as r:
                body = r.read(PROBE_RANGE + 1)
            row["bytes"] = len(body)
            row["segment"] = "ok" if body else "empty"
        except urllib.error.HTTPError as e:
            row["segment"] = f"http-{e.code}"
    except subprocess.TimeoutExpired:
        row["error"] = "timeout"
    except Exception as e:
        row["error"] = type(e).__name__
    finally:
        row["ms"] = int((time.monotonic() - started) * 1000)
    return row


def _probe_clients():
    """Every client in PROBE_CLIENTS, serially. Serial ON PURPOSE: the instance this runs on has a
    QUARTER of a vCPU (measured 2026-08-28: extraction alone costs 14-17s there against 5.7s at 1
    vCPU), so parallel yt-dlp processes would contend for the one thing that is scarce and make the
    numbers meaningless as well as slower."""
    started = time.monotonic()
    rows = [_probe_one(c) for c in PROBE_CLIENTS]
    # SERIAL WITH THE REST, same one-vCPU reason as above. Last, so a TikTok change can never delay
    # or fail the YouTube rows this endpoint already existed to report.
    tiktok = _probe_tiktok()
    # LAST AGAIN, after TikTok, for the same reason: a new row must never delay or fail the old ones.
    hls = _probe_hls()
    return {
        "video": PROBE_VIDEO,
        "ytdlp": _ytdlp_version(),
        # THE SHAPE MARKER for the Reddit HLS fix (REDDIT_HLS_HOST): the key's presence says the running
        # instance has the code, and `hlsExtensionPicky: true` says its ffmpeg has the check, so Reddit
        # playlists are opened with it off. `false` is an ffmpeg that answered without it; `null` is a
        # probe that could not run, reported as unknown rather than as a "no" it never heard. A pooled
        # instance can keep an old image after a deploy reports done (see worker.ts
        # RESOLVER_GENERATION), and without a marker that looks exactly like the fix not working.
        "ffmpeg": _ffmpeg_version(),
        "hlsExtensionPicky": _hls_picky_answer(),
        # THE SHAPE MARKER for the completeness walk (_mux_result_verdict), for the same reason as the
        # two above: its presence says this instance refuses a truncated mux with "incomplete result"
        # instead of answering 200 for the Worker to store. The value names the check, so a later,
        # stricter one can say so without a new key.
        "muxCheck": "boxes",
        # THE SHAPE MARKER for `format_selected` on the meta dict. Without it, an instance still on the
        # old image looks from outside exactly like a jar that cannot play: both leave the age note on
        # the card. The value names the field, so a later check can say so without a new key.
        "metaGate": "format_selected",
        # THE SHAPE MARKER for the phase clock (_MuxReport). Its presence says a YouTube mux on this instance answers
        # with the header it names, which is what the Worker's `phase_times` rows are made of.
        "muxPhases": "x-mux-phases",
        "ms": int((time.monotonic() - started) * 1000),
        "serving": [r["client"] for r in rows if r["gvs"] == "ok"],
        "clients": rows,
        "tiktok": tiktok,
        "hls": hls,
        "deno": _deno_version(),
    }


def _deno_version() -> str:
    """The version of the Deno that yt-dlp runs, or "none".

    WITHOUT ONE every YouTube mux fails with "Requested format is not available", which looks like YouTube's doing. yt-dlp
    only warns, and it runs with --no-warnings here. `serving` doesn't show it either: `default` still serves.
    """
    try:
        out = subprocess.run(["deno", "--version"], capture_output=True, timeout=10, stdin=subprocess.DEVNULL)
        said = re.match(rb"deno (\d[\w.+-]*)", out.stdout or b"")
        return said[1].decode()[:32] if said else "none"
    except Exception:
        return "none"


def _ytdlp_version():
    try:
        out = subprocess.run(["yt-dlp", "--version"], capture_output=True, timeout=10)
        return (out.stdout or b"").decode().strip()[:32]
    except Exception:
        return "unknown"


def _ffmpeg_version():
    """The third word of `ffmpeg -version`'s first line (`6.1.1-3ubuntu5` on the dev sandbox)."""
    try:
        out = subprocess.run(["ffmpeg", "-version"], capture_output=True, timeout=10, stdin=subprocess.DEVNULL)
        words = (out.stdout or b"").decode("utf-8", "replace").split(None, 3)
        return words[2][:48] if len(words) > 2 and words[:2] == ["ffmpeg", "version"] else "unknown"
    except Exception:
        return "unknown"


# LEAVING: WHEN IDLE, AND WHEN ASKED (2026-12-26). Until that day no container ever slept, whatever `sleepAfter` in
# src/container.ts said. One ran from 12-17 to 12-23 through hours with nothing to do. There were two reasons:
#
#   - `sleepAfter` only sends SIGTERM (@cloudflare/containers 0.3.7, Container.stop), and this process is process 1 of
#     its container. The kernel gives process 1 no signal it has no handler for, and Python installs none for SIGTERM.
#   - the library sends it only when it counts no request as running, and a request that is cut stays counted: the code
#     that would count it out is cut with it. Seen in a Preview with the first reason fixed: three of the four objects
#     slept, and the one that had had a request cancelled stayed up. A mux still running 30 s after its card is cut.
#
# SO THIS PROCESS KEEPS THE TIME ITSELF. It is the one place that knows whether anything is running. IDLE_EXIT_S after
# the last work ended it leaves, and SIGTERM, which is also how a rollout begins, only shortens that to DRAIN_QUIET_S.
#
# NEVER WITH WORK RUNNING, a six-minute mux included, and NOTHING IS REFUSED ON THE WAY OUT. A Durable Object has one
# container, so work turned away here would have nowhere else to go until this process is gone. A rollout allows 15
# minutes (developers.cloudflare.com/containers/configuration/rollouts) and a page mux takes MUX_PAGE_TIMEOUT at most.
#
# NOT THE MOMENT THE LAST WORK ENDS, because write() returns when the kernel has the bytes, and the machine they are in
# goes with this process.
IDLE_EXIT_S = float(os.environ.get("IDLE_EXIT_S", "0"))   # 0: never, for whoever runs this beside something else
DRAIN_QUIET_S = 2.0


class _Work:
    """How many requests are being answered, and a way to wait for none."""

    def __init__(self):
        self._changed = threading.Condition()
        self._running = self._ended = 0

    def __enter__(self):
        with self._changed:
            self._running += 1

    def __exit__(self, *exc):
        with self._changed:
            self._running -= 1
            self._ended += 1
            self._changed.notify_all()

    def wait_quiet(self, seconds: float) -> None:
        """Returns once nothing has run, and nothing has ended, for `seconds`."""
        with self._changed:
            while True:
                ended = self._ended
                self._changed.wait(seconds)
                # Not by what wait() returns: that is a timeout too when a request ends in the moment it runs out.
                if not self._running and self._ended == ended:
                    return


_work = _Work()


def _leave_after(seconds: float) -> None:
    """Ends the process once nothing has run for `seconds`. In a thread: this one accepts requests, and runs handlers."""
    def leave():
        _work.wait_quiet(seconds)
        os._exit(0)
    threading.Thread(target=leave, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # For one read or write on the socket, not for a request: a reader that stops reading without hanging up would
    # otherwise hold its thread, and this process, for ever.
    timeout = 120
    _begun = False   # whether this request's answer has begun

    def parse_request(self):
        ok = super().parse_request()
        self._begun = False   # one connection carries several, and a "100 Continue" is no answer
        return ok

    def end_headers(self):
        self._begun = True
        super().end_headers()

    def log_message(self, format, *args):  # no request logging (privacy: no urls in logs)
        pass

    def _json_error(self, code: int, msg: str, detail: str = "", stage: dict | None = None,
                    phases: str | None = None) -> None:
        # `error` stays FIRST and unchanged: the Worker classifies on it (muxOutcomeOf). `detail` is
        # only ever _error_detail's url-free line, and is left out when there is none. `stage` is the
        # mux path's timing (run_ms, uptime_s, variant): numbers and a fixed word, never a url.
        if self._begun:
            # The reader stopped reading, or hung up, in the middle of the video. An error sent now would block for
            # another `timeout`, and a reader that goes on would take it for the rest of the bytes.
            self.close_connection = True
            return
        body = json.dumps({"error": msg, **({"detail": detail} if detail else {}), **(stage or {})}).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        if phases:
            # IN A HEADER, NEVER IN THIS BODY: the Worker reads 512 characters of it, and a longer one no longer
            # parses, which loses the reason a mux failed and with it the second try after a bot check.
            self.send_header("x-mux-phases", phases)
        self.end_headers()
        self.wfile.write(body)


    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("content-length", "2")
            self.end_headers()
            self.wfile.write(b"ok")
        else:
            self._json_error(404, "not found")

    def do_POST(self):
        with _work:
            self._answer()

    def _answer(self):
        if self.path != "/resolve":
            return self._json_error(404, "not found")
        if RESOLVER_SECRET and self.headers.get("x-resolver-secret") != RESOLVER_SECRET:
            return self._json_error(401, "unauthorized")
        try:
            length = int(self.headers.get("content-length", "0"))
            req = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return self._json_error(400, "bad json")

        # THE PROBE rides the EXISTING authenticated endpoint rather than opening a new one: it is a
        # diagnostic, it is expensive, and RESOLVER_SECRET already guards this path. It reads NOTHING
        # from `req` beyond this flag — see _probe_clients for why it takes no input at all.
        # FOLLOW ONE REDIRECT AND REPORT WHERE IT POINTS. `{redirect: <url>}` -> `{location}`.
        #
        # WHY THIS ENDPOINT EXISTS AT ALL, since the Worker can obviously issue a fetch itself: it
        # cannot issue THIS one. TikTok's cookie-free `/aweme/v1/play/` url is a 302 to the CDN, and
        # collapsing it is what keeps Discord to ONE hop (worker.ts's tt arm, measured 2026-07-19 —
        # two hops and Discord draws the OpenGraph card instead of the Mastodon activity card). From
        # Cloudflare WORKER egress that endpoint answers a 404 HTML page instead of a 302, so
        # resolveAwemeUrl has been degrading to two hops for every TikTok since ~2026-08-08.
        #
        # THAT IS NOT A BUG WE CAN FIX IN THE WORKER, and the proof is external: the identical failure
        # reproduces against fxTikTok's OWN Cloudflare Worker (fxtiktok-rewrite-dev.dargy.workers.dev,
        # their staging `OFF_LOAD`), which answers `location: https://www.tiktok.com/404?fromUrl=…`.
        # Their production works only because `OFF_LOAD` points at a Bun box they run themselves.
        # This container is the box we already own, and its egress DOES reach TikTok — measured on
        # production 2026-08-30, `/_clients` TikTok arm: extracted true, 10 formats, 2704ms.
        #
        # IT FOLLOWS EXACTLY ONE HOP AND NEVER FETCHES A BYTE. `redirect: manual` plus a HEAD-shaped
        # GET; the body is discarded unread. A second hop would be a different url with a different
        # trust story, and chasing redirects server-side is how an SSRF gate gets walked around one
        # Location header at a time — so the caller gets the one Location and decides.
        #
        # BOTH ENDS GO THROUGH _safe_url: the input because it arrives over the wire, and the OUTPUT
        # because a Location header is attacker-influenced in exactly the way the input is. Returning
        # an unvalidated Location would turn this into the open redirector the input gate exists to
        # prevent.
        redirect_url = req.get("redirect")
        if isinstance(redirect_url, str) and redirect_url:
            out = {"location": None, "status": 0}
            try:
                target = _safe_url(redirect_url)
                r = urllib.request.Request(target, method="GET", headers={
                    "user-agent": req.get("ua") if isinstance(req.get("ua"), str) else _PROBE_UA,
                    "accept": "video/mp4,*/*",
                })
                opener = urllib.request.build_opener(_NoRedirect)
                try:
                    with opener.open(r, timeout=20) as resp:
                        out["status"] = resp.status
                        resp.read(0)
                except urllib.error.HTTPError as e:
                    out["status"] = e.code
                    loc = e.headers.get("location")
                    if loc:
                        try:
                            out["location"] = _safe_url(urljoin(target, loc))
                        except ValueError:
                            out["location"] = None
                    e.close()
            except ValueError:
                return self._json_error(400, "invalid source")
            except Exception as e:
                out["error"] = type(e).__name__
            body = json.dumps(out).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if req.get("probe") is True:
            with _as_peer():
                body = json.dumps(_probe_clients()).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        page, video = req.get("page"), req.get("video")
        # THE ONE FIELD THAT IS NEVER ECHOED. It is pulled out here and handed straight to _CookieJar;
        # it is not logged, not put in an error body, and not written anywhere but the 0600 jar the
        # context manager deletes. An absent or non-string value means "no jar", which is the
        # behaviour every call had before this existed.
        cookies = req.get("cookies")

        # Metadata-only mode: {page, meta: true} -> yt-dlp -J, return {title, thumbnail} JSON. No temp file.
        if isinstance(page, str) and page and req.get("meta") is True:
            try:
                with _as_peer(), _CookieJar(cookies) as jar:
                    body = json.dumps(_meta_page(page, jar)).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except ValueError:
                self._json_error(400, "invalid source")
            except subprocess.TimeoutExpired:
                self._json_error(504, "meta timed out")
            except (subprocess.CalledProcessError, json.JSONDecodeError):
                self._json_error(502, "meta failed")
            except Exception:
                self._json_error(500, "internal error")
            return

        fd, out = tempfile.mkstemp(suffix=".mp4")
        os.close(fd)
        # THE MUX'S OWN CLOCK. The Worker times the whole fetch; the gap between that and run_ms is
        # boot, queueing and transfer, which is the split the 8-15 s cold muxes of 2026-11-24 needed.
        info = {"variant": "page"}
        me = _enter_peer()
        report = _report_for(page, me)
        run_started = time.monotonic()
        def stage() -> dict:
            return {"run_ms": int((time.monotonic() - run_started) * 1000), "uptime_s": _uptime_s(),
                    "variant": info.get("variant", "page")}
        try:
            if isinstance(page, str) and page:
                with _CookieJar(cookies) as jar:
                    _mux_page(page, out, jar, report.clock if report else None)
            elif isinstance(video, str) and video:
                _mux_tracks(video, req.get("audio") if isinstance(req.get("audio"), str) else None, out, info)
            else:
                return self._json_error(400, "need 'page' or 'video'")

            size = os.path.getsize(out)
            if size == 0 or size > MAX_BYTES:
                return self._json_error(502, "empty or oversized result")
            # A NON-EMPTY FILE IS NOT A WHOLE ONE. Without this, a verbatim download that stopped short and
            # still exited 0 answered 200 and the Worker stored it at `mux/{refKey}/{index}` for good:
            # measured 2026-10-05 from the dev sandbox, production's yt:txqiwrbYGrs/0 is 59,576 bytes
            # ending in an mdat header that declares 4,398,607. The walk refuses a file cut off inside a
            # box, one with no moov, one whose mdats hold no data, and one past the box cap. It does not
            # refuse a short input that ffmpeg rewrote into whole boxes (see _mux_result_verdict).
            # Its OWN 502 string, not the one above, so the Worker counts `mux_incomplete` rather than
            # `mux_empty`: `mux_empty` has meant "nothing usable, or too much" since 2026-08-23, and a
            # non-empty file the walk refuses is a different finding about a different failure.
            # IT DOES NOT REPAIR AN OBJECT ALREADY IN R2: the Worker serves a stored mux without asking
            # here again. mux/yt:txqiwrbYGrs/0 stays broken until the owner deletes it from the
            # mbedfx-media bucket, or the bucket's `expire-60d` lifecycle rule (recorded in
            # wrangler.production.jsonc as re-added 2026-07-30; it lives on the bucket, not in this repo) removes
            # it 60 days after it was written, a date nobody has measured.
            if _mux_result_verdict(out) == MP4_INCOMPLETE:
                return self._json_error(502, "incomplete result")

            st = stage()
            self.send_response(200)
            self.send_header("content-type", "video/mp4")
            self.send_header("content-length", str(size))
            self.send_header("x-mux-run-ms", str(st["run_ms"]))
            self.send_header("x-mux-uptime-s", str(st["uptime_s"]))
            self.send_header("x-mux-variant", st["variant"])
            phases = report.header(st, size) if report else None
            if phases:
                self.send_header("x-mux-phases", phases)
            self.end_headers()
            with open(out, "rb") as f:
                while True:
                    chunk = f.read(CHUNK)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except ValueError:
            # _safe_url rejected the source (bad scheme / blocked host / dashy url).
            self._json_error(400, "invalid source")
        except subprocess.TimeoutExpired:
            self._json_error(504, "mux timed out")
        except subprocess.CalledProcessError as e:
            # stderr USED TO BE suppressed outright, because it can carry the source url; it is now
            # captured and reduced to _error_detail's url-free line. When this is the Worker's
            # last attempt it counts as `mux_gate` and /_media/ answers a no-store 503 (serveMuxed's
            # notReady); a failed `{video}` shortcut that has a `{page}` fallback is neither counted
            # nor served. Either way it means "ffmpeg or yt-dlp exited non-zero", which includes OUR
            # ffmpeg refusing an input: every 2024-05..2025-11 Reddit video with audio landed here
            # until REDDIT_HLS_HOST above.
            st = stage()
            self._json_error(502, "mux failed", _error_detail(e.stderr), st, report.header(st) if report else None)
        except Exception:
            self._json_error(500, "internal error")
        finally:
            _leave_peer(me)
            try:
                os.remove(out)
            except OSError:
                pass


def _make_deno() -> None:
    """Has deno.sh put Deno together. The first YouTube video in a container waited about 0.5 s for that (Preview, 2026-12-26).

    A video that comes while this runs waits for it, in deno.sh. NO TIME LIMIT: a killed one leaves the next to start over.
    What it says when it can't goes to the container's log.
    """
    try:
        subprocess.run(["deno", "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    except OSError:
        pass   # no Deno here at all, which /_clients says too


def _serve() -> None:
    signal.signal(signal.SIGTERM, lambda *_: _leave_after(DRAIN_QUIET_S))
    threading.Thread(target=_make_deno, daemon=True).start()
    if IDLE_EXIT_S > 0:
        _leave_after(IDLE_EXIT_S)
    port = int(os.environ.get("PORT", "8080"))
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    _serve()
