"""Tests that EXECUTE server.py, rather than reading it as text.

WHY THIS FILE EXISTS. Until it did, 419 lines of Python — including the SSRF gate and every yt-dlp
invocation — were covered only by Node tests that read this file as a STRING and asserted on
substrings. That kind of test can confirm a line is present. It cannot tell you what the line
produces, and the difference is not academic:

  * A cookie jar was spliced at a negative index "just before the -- terminator". In _meta_page that
    was right; in _mux_page the argv ends `-o <out> -- <url>`, so the same reasoning put the flag
    BETWEEN -o and its value and built `-o --cookies <path> <out> -- <url>`. yt-dlp reads that as an
    output template named "--cookies". Every mux carrying a jar would have written to the wrong path.
    The whole suite passed, the build passed, and production was fine — because it could not fire
    until an account pool was filled. It was armed to break on the day the credentials arrived.

  * _safe_url is the container's SSRF gate, and it was verified by grep. A security control nothing
    executes is a security control nobody has checked.

RUN: `python3 -m unittest discover -s container -p 'test_*.py'`, or `npm run test:container`.

DELIBERATELY NOT PART OF `npm run build`. That script is the Cloudflare Workers Builds gate, and
python3 is not guaranteed in that image — a test that failed there would block the deploy rather than
catch a bug. GitHub Actions runs it on ubuntu-latest, where python3 always exists, so it gates the PR.

NO NETWORK. Every test either avoids _safe_url's DNS lookup or stubs the resolver, matching the Node
suite's rule. subprocess.run is stubbed everywhere so no yt-dlp or ffmpeg ever runs.
"""
import contextlib
import http.client
import importlib.util
import io
import json
import os
import shutil
import socket
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request


def _load():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("srv", os.path.join(here, "server.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


srv = _load()

PAGE = "https://www.youtube.com/watch?v=abc123"
OUT = "/tmp/out.mp4"
JAR_TEXT = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tFIXTURE\n"


class ArgvRecorder:
    """Stub for subprocess.run that records argv instead of running anything.

    THE KWARGS ARE RECORDED TOO, because `timeout=` is an argument like any other and the walls are a
    thing this file has to be able to assert on. They live in a parallel list so `calls[i]` stays the
    argv every other test in this file already reads.
    """

    def __init__(self):
        self.calls = []
        self.kwargs = []

    def __call__(self, cmd, **kwargs):
        self.calls.append(cmd)
        self.kwargs.append(kwargs)

        class Result:
            stdout = b"{}"
            returncode = 0

        return Result()


class YtDlpArgv(unittest.TestCase):
    """The argv actually handed to yt-dlp. This is the class of bug that shipped."""

    def setUp(self):
        self.rec = ArgvRecorder()
        self._real = srv.subprocess.run
        srv.subprocess.run = self.rec

    def tearDown(self):
        srv.subprocess.run = self._real

    def test_mux_output_pair_is_never_split_by_the_jar(self):
        """`-o` and its value must stay adjacent, which is exactly what the shipped bug broke.

        A flag landing between them makes yt-dlp treat the flag as the output TEMPLATE, so the mux
        writes somewhere nobody looks and the real path becomes a stray positional. Asserted on the
        built list, because reading the source is how it was written wrong in the first place.
        """
        with srv._CookieJar(JAR_TEXT) as jar:
            srv._mux_page(PAGE, OUT, jar)
        cmd = self.rec.calls[0]
        self.assertEqual(cmd[cmd.index("-o") + 1], OUT, "-o must be followed by the output path")
        self.assertEqual(cmd[-2:], ["--", PAGE], "the terminator and url stay last")

    def test_the_youtube_client_override_is_on_both_calls_and_agrees(self):
        """The player-client override, and the trap that makes a plausible version of it useless.

        WHY IT EXISTS: yt-dlp 2026.7.4's default clients (android_vr, web_safari) get HTTP 403 from
        googlevideo for anything recent, because YouTube began enforcing GVS PO tokens on android_vr
        two weeks after that release shipped. Measured 2026-08-18 with this file's own argv on a video
        uploaded eight days earlier: default -> 0 bytes and "HTTP Error 403", web_embedded -> 37.6 MB.

        THE TRAP, and the reason this asserts on the VALUE and not just the flag's presence:
        `player_client=default,web_embedded` still 403s. android_vr's format 18 and web_embedded's are
        indistinguishable by format_id, so selection can land on the poisoned one. The list has to
        REPLACE yt-dlp's default rather than extend it, and "default" appearing anywhere in it is the
        single most likely way somebody re-breaks this while believing they made it more robust.

        BOTH CALLS, deliberately: RESOLVER_GENERATION g4 exists because the dimensions the meta call
        reports must describe the format the mux selector will pick. Different clients, different
        ladder, and the card would advertise a shape nobody delivers.
        """
        srv._mux_page(PAGE, OUT, None)
        srv._meta_page(PAGE, None)
        self.assertEqual(len(self.rec.calls), 2, "one mux call and one meta call")

        for label, cmd in (("mux", self.rec.calls[0]), ("meta", self.rec.calls[1])):
            self.assertIn("--extractor-args", cmd, f"{label}: the override must be present")
            value = cmd[cmd.index("--extractor-args") + 1]
            self.assertTrue(
                value.startswith("youtube:player_client="),
                f"{label}: the arg must be scoped to the youtube extractor, got {value!r}",
            )
            clients = value.split("=", 1)[1].split(",")
            self.assertNotIn(
                "default", clients,
                f"{label}: 'default' re-admits android_vr and the 403 comes back — replace the list, never extend it",
            )
            self.assertNotIn(
                "android_vr", clients,
                f"{label}: android_vr is the client YouTube is gating; naming it defeats the override",
            )
            self.assertEqual(
                clients[0], "web_embedded",
                f"{label}: web_embedded leads because it is the only working client that keeps the full "
                f"format ladder (19-23 formats); tv_simply and mweb expose exactly one",
            )

        mux_value = self.rec.calls[0][self.rec.calls[0].index("--extractor-args") + 1]
        meta_value = self.rec.calls[1][self.rec.calls[1].index("--extractor-args") + 1]
        self.assertEqual(mux_value, meta_value, "the two calls must ask the same client, or g4's guarantee is void")

    def test_the_client_override_is_scoped_so_other_platforms_cannot_be_touched(self):
        """Dailymotion, Streamable, Imgur and Facebook go through this same binary.

        `--extractor-args` is keyed by extractor name, so a `youtube:` prefix cannot reach them. This
        asserts the prefix rather than trusting it, because an unprefixed value would silently apply
        the client list everywhere and break platforms that have no such concept.
        """
        srv._mux_page(PAGE, OUT, None)
        value = self.rec.calls[0][self.rec.calls[0].index("--extractor-args") + 1]
        self.assertRegex(value, r"^youtube:", "an unprefixed extractor-arg would apply to every extractor")
        self.assertNotIn(" ", value, "a space would split the arg and change which extractor it binds to")

    def test_the_jar_flag_carries_the_jar_path(self):
        with srv._CookieJar(JAR_TEXT) as jar:
            srv._mux_page(PAGE, OUT, jar)
            cmd = self.rec.calls[0]
            self.assertIn("--cookies", cmd)
            self.assertEqual(cmd[cmd.index("--cookies") + 1], jar.path)

    def test_no_jar_means_no_flag_and_an_otherwise_identical_call(self):
        """The uncredentialed call must be byte-for-byte what it was before cookies existed.

        Every ordinary post goes through this path, so a jar that changes the argv when absent would
        make a credential feature into a change to everything.
        """
        with srv._CookieJar(JAR_TEXT) as jar:
            srv._mux_page(PAGE, OUT, jar)
        with srv._CookieJar(None) as empty:
            srv._mux_page(PAGE, OUT, empty)
            srv._meta_page(PAGE, empty)
        with_jar, without_jar, meta = self.rec.calls
        self.assertNotIn("--cookies", without_jar)
        self.assertNotIn("--cookies", meta)
        self.assertEqual([a for a in with_jar if a != "--cookies" and not a.endswith(".txt")],
                         without_jar, "the jar adds exactly two arguments and changes nothing else")

    def test_meta_keeps_its_terminator_last(self):
        with srv._CookieJar(JAR_TEXT) as jar:
            srv._meta_page(PAGE, jar)
        cmd = self.rec.calls[0]
        self.assertEqual(cmd[-2:], ["--", PAGE])
        self.assertIn("--cookies", cmd)

    def test_the_url_is_always_last_and_always_after_the_terminator(self):
        """`--` is what stops a url that begins with a dash being read as a flag.

        Any splice that lands after it turns an option into a positional and vice versa, so this is
        pinned for every combination rather than for the one that broke.
        """
        for jar_text in (JAR_TEXT, None):
            with srv._CookieJar(jar_text) as jar:
                srv._mux_page(PAGE, OUT, jar)
                srv._meta_page(PAGE, jar)
        for cmd in self.rec.calls:
            self.assertEqual(cmd[-1], PAGE)
            self.assertEqual(cmd[-2], "--")


    def test_meta_and_mux_ask_for_exactly_the_same_format(self):
        """One rule, one expression.

        The meta call used to pass no -f at all and MIRROR the mux's `height<=?720` ceiling in Python
        to guess the dimensions the mux would produce. Two statements of one rule drift; this asserts
        they cannot. It also guards the new shortcut: the Worker muxes from the url this call
        resolved, so a meta call selecting a DIFFERENT format than the mux would is not a slow card,
        it is the wrong bytes.
        """
        srv._mux_page(PAGE, OUT, None)
        srv._meta_page(PAGE, None)
        mux, meta = self.rec.calls[0], self.rec.calls[1]
        self.assertEqual(mux[mux.index("-f") + 1], srv.YT_FORMAT_SELECTOR)
        self.assertEqual(meta[meta.index("-f") + 1], srv.YT_FORMAT_SELECTOR)


    def test_the_cheap_360p_pair_is_tried_first(self):
        """The byte lever, pinned so a tidy-up cannot silently undo it.

        Format 18 and the 134+140 pair are the SAME 640x360 picture, but 18 is avc1 Baseline and 134
        is avc1 Main — CABAC and B-frames, so a third fewer bytes for the same frames. Measured
        2026-08-23: 32,347,122 -> 20,164,682 on a 625s video. Cloudflare's egress throughput is the
        binding constraint on whether a mux finishes at all, and bytes are the only half of that we
        control, so the ORDER of these arms is a correctness property rather than a preference.

        Asserted as a prefix, not as the whole string: the fallback chain behind it is free to change.
        """
        self.assertTrue(
            srv.YT_FORMAT_SELECTOR.startswith("134+140/"),
            "the cheap pair must be the FIRST arm, or every YouTube mux silently pays 60% more bytes",
        )

    def test_the_selector_still_falls_back_to_a_general_form(self):
        """An itag literal must never be the ONLY thing offered.

        134/140 are YouTube's numbering. Nine other platforms go through this same selector, and a
        chain that ended at the itag arm would fail selection outright on every one of them.
        """
        arms = srv.YT_FORMAT_SELECTOR.split("/")
        self.assertGreater(len(arms), 1, "an itag-only selector breaks every non-YouTube platform")
        self.assertTrue(
            any("ext=mp4" in a or a in ("b", "bv*+ba") for a in arms[1:]),
            "a general fallback must survive behind the itag arm",
        )


class CookieJar(unittest.TestCase):
    """The jar is a live session on disk. Its lifetime and permissions are the security surface."""

    def test_the_file_is_private_and_removed_afterwards(self):
        with srv._CookieJar(JAR_TEXT) as jar:
            path = jar.path
            self.assertTrue(os.path.exists(path))
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600,
                             "a jar readable by anything else on the box is a leaked account")
        self.assertFalse(os.path.exists(path), "the jar must not outlive the call")

    def test_it_is_removed_even_when_the_body_raises(self):
        """The case that matters: yt-dlp times out or raises far more often than it succeeds cleanly.

        A jar leaked on the error path sits there for the life of the container, which is the one
        outcome worse than the age gate it was meant to defeat.
        """
        path = None
        try:
            with srv._CookieJar(JAR_TEXT) as jar:
                path = jar.path
                raise RuntimeError("yt-dlp blew up")
        except RuntimeError:
            pass
        self.assertIsNotNone(path)
        self.assertFalse(os.path.exists(path))

    def test_a_missing_netscape_header_is_added(self):
        """yt-dlp rejects a headerless jar outright, and the gate then stays up with no sign of why.

        Browser extensions differ on whether they emit it, so this is fixed here rather than being
        demanded of whoever exported the cookies.
        """
        with srv._CookieJar(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tFIXTURE") as jar:
            with open(jar.path) as f:
                body = f.read()
        self.assertTrue(body.startswith("# Netscape HTTP Cookie File"))
        self.assertTrue(body.endswith("\n"), "a jar without a trailing newline loses its last cookie")

    def test_an_existing_header_is_not_duplicated(self):
        with srv._CookieJar(JAR_TEXT) as jar:
            with open(jar.path) as f:
                body = f.read()
        self.assertEqual(body.count("# Netscape HTTP Cookie File"), 1)

    def test_absent_blank_and_non_string_cookies_all_mean_no_jar(self):
        """A pool that is unset, empty, or malformed must degrade to an anonymous call, never a crash.

        The Worker already omits the key entirely when there is no jar; this is the container refusing
        to be the place where a bad value becomes an exception on the request path.
        """
        for value in (None, "", "   \n  ", 42, {"a": 1}, [], True):
            with srv._CookieJar(value) as jar:
                self.assertIsNone(jar.path, f"{value!r} must not produce a jar")
                self.assertEqual(jar.args(), [])


class SafeUrl(unittest.TestCase):
    """The SSRF gate. Previously verified by grep, which is to say not verified."""

    def setUp(self):
        self._real = srv.socket.getaddrinfo

    def tearDown(self):
        srv.socket.getaddrinfo = self._real

    def _resolve_to(self, addr):
        def fake(host, port, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (addr, port))]
        srv.socket.getaddrinfo = fake

    def test_a_name_resolving_to_the_cloud_metadata_address_is_refused(self):
        """169.254.169.254 is the reason this gate exists: it hands out cloud credentials to anything
        that can make it issue a request. DNS rebinding means the HOSTNAME proves nothing, so the
        check has to be on the resolved address, which is what makes a stub the honest test here.
        """
        self._resolve_to("169.254.169.254")
        with self.assertRaises(ValueError):
            srv._safe_url("https://totally-normal.example/video.mp4")

    def test_every_non_public_range_is_refused(self):
        for addr in ("127.0.0.1", "10.0.0.5", "192.168.1.1", "172.16.0.1",
                     "169.254.1.1", "0.0.0.0", "224.0.0.1", "240.0.0.1"):
            self._resolve_to(addr)
            with self.assertRaises(ValueError, msg=f"{addr} must be refused"):
                srv._safe_url("https://example.com/x.mp4")

    def test_a_public_address_is_allowed_through_unchanged(self):
        """The gate must not be so eager it refuses the whole internet — the failure nobody notices
        until every video stops resolving.
        """
        self._resolve_to("93.184.216.34")
        url = "https://example.com/x.mp4"
        self.assertEqual(srv._safe_url(url), url)

    def test_non_http_schemes_are_refused_before_any_lookup(self):
        """file: and data: are how a crafted source reads the container's own disk. Refused on the
        scheme, so no name is ever resolved for them.
        """
        for url in ("file:///etc/passwd", "data:text/plain,hi", "ftp://example.com/x",
                    "gopher://example.com", "//example.com/x"):
            with self.assertRaises(ValueError, msg=f"{url} must be refused"):
                srv._safe_url(url)

    def test_a_url_beginning_with_a_dash_is_refused(self):
        """`--` in the argv stops a dashy url being parsed as a flag, and this refuses it a second
        time. Both matter: the terminator can be lost by an edit, and this cannot.
        """
        for url in ("-oh-no", "--config-location=/etc/x", "-"):
            with self.assertRaises(ValueError):
                srv._safe_url(url)

    def test_non_strings_and_empties_are_refused_rather_than_crashing(self):
        for value in (None, 42, b"https://example.com", "", [], {}):
            with self.assertRaises(ValueError):
                srv._safe_url(value)


class Ceilings(unittest.TestCase):
    """The two limits that must move together, asserted on the values the process actually loaded."""

    def test_the_byte_ceiling_allows_a_real_bitrate_across_the_whole_duration(self):
        """`-c copy` means output size is SOURCE BITRATE times duration. Raising the seconds ceiling
        without the byte ceiling just moves the refusal from the duration filter to the size filter,
        for exactly the videos the change was meant to admit, and the symptom is identical.
        """
        self.assertGreater(srv.MAX_BYTES / srv.MAX_SECONDS, 200_000)

    def test_the_match_filter_is_none_inclusive_on_duration(self):
        """`duration<?N` and not `duration < N`: a source declaring no duration (an Imgur gifv) fails a
        strict comparison and the video simply never exists as far as the card is concerned.
        """
        self.assertIn("duration<?", f"duration<?{srv.MAX_SECONDS} & !is_live")


class Walls(unittest.TestCase):
    """WHICH SUBPROCESS RUNS UNDER WHICH WALL, read off the kwargs the call actually receives.

    PROC_TIMEOUT was one number doing three jobs, and only one of the three downloads a whole video
    before it can write a byte. The `{page}` mux ran under PROC_TIMEOUT + 60 = 180s while MAX_SECONDS
    admits 1500s of video, so a long one was SIGKILLed with nothing in R2 — and because the container
    buffers to a fresh mkstemp, every alarm retry restarted at byte zero and died at the same wall. A
    20-minute video never played on any paste. MUX_PAGE_TIMEOUT is that wall, split out.

    THE OTHER HALF MATTERS AS MUCH, which is why this class asserts the split from both sides.
    src/muxpolicy.ts derives MUX_FIRST_ATTEMPT_TRACKS_MS (140s) from `_mux_tracks` running under
    PROC_TIMEOUT: the tracks alarm waits for that ffmpeg to be CERTAINLY dead before it wakes. Point
    the tracks path at the longer wall and the alarm lands inside a live pull, which is two concurrent
    pulls of one video on one pooled instance — the double-mux muxOnce was written to prevent. That
    regression would be invisible in the argv, so it is asserted here.
    """

    def setUp(self):
        self.rec = ArgvRecorder()
        self._run = srv.subprocess.run
        self._resolve = srv.socket.getaddrinfo
        srv.subprocess.run = self.rec
        # No DNS: _safe_url resolves every host, and these tests are about walls, not the SSRF gate.
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]

    def tearDown(self):
        srv.subprocess.run = self._run
        srv.socket.getaddrinfo = self._resolve

    def test_the_page_mux_runs_under_the_page_wall(self):
        srv._mux_page(PAGE, OUT, None)
        self.assertEqual(
            self.rec.kwargs[0].get("timeout"), srv.MUX_PAGE_TIMEOUT,
            "the {page} mux is the call that downloads the whole video, so it gets the long wall",
        )

    def test_the_tracks_mux_still_runs_under_proc_timeout(self):
        """Moving this one silently moves src/muxpolicy.ts's tracks alarm off its premise."""
        srv._mux_tracks("https://example.com/v.m4s", "https://example.com/a.m4s", OUT)
        self.assertEqual(
            self.rec.kwargs[0].get("timeout"), srv.PROC_TIMEOUT,
            "MUX_FIRST_ATTEMPT_TRACKS_MS (140s) = this number + slack; they are one number twice",
        )

    def test_the_meta_extract_still_runs_under_proc_timeout(self):
        """`-J` downloads nothing, so it has no reason to inherit a download's wall."""
        srv._meta_page(PAGE, None)
        self.assertEqual(self.rec.kwargs[0].get("timeout"), srv.PROC_TIMEOUT)

    def test_the_page_wall_outlasts_the_one_it_replaced(self):
        """The direction is the defensible part: a longer wall only spends slot-seconds on videos that
        currently fail 100% of the time. A wall at or below 180 would be this change undone.
        """
        self.assertGreater(srv.MUX_PAGE_TIMEOUT, srv.PROC_TIMEOUT + 60)

    def test_the_page_wall_is_env_overridable_like_the_ceilings_around_it(self):
        """Every other ceiling in this file can be tuned without a rebuild, and a self-hoster on a
        slower egress is exactly who needs to move this one.
        """
        os.environ["MUX_PAGE_TIMEOUT"] = "45"
        try:
            self.assertEqual(_load().MUX_PAGE_TIMEOUT, 45)
        finally:
            del os.environ["MUX_PAGE_TIMEOUT"]


class MuxSources(unittest.TestCase):
    """_mux_sources decides whether the Worker may skip a second extraction.

    Saying "no" costs one re-extraction. Saying "yes" wrongly hands ffmpeg a source that yt-dlp's
    --match-filter would have refused, and ffmpeg has no such filter — so every case here expecting
    (None, None) is guarding a ceiling, not declining an optimisation.
    """

    def test_a_progressive_selection_yields_one_url_and_no_audio(self):
        self.assertEqual(
            srv._mux_sources({"duration": 120, "url": "https://cdn.example/v.mp4"}),
            ("https://cdn.example/v.mp4", None),
        )

    def test_a_split_selection_yields_video_first_then_audio(self):
        """_mux_tracks maps 0:v:0 and 1:a:0, so the order is load-bearing, not cosmetic."""
        self.assertEqual(
            srv._mux_sources({"duration": 120, "requested_formats": [
                {"url": "https://cdn.example/v.m4s"}, {"url": "https://cdn.example/a.m4s"}]}),
            ("https://cdn.example/v.m4s", "https://cdn.example/a.m4s"),
        )

    def test_a_livestream_is_refused(self):
        """The filter this mirrors exists because a livestream downloads until PROC_TIMEOUT."""
        self.assertEqual(
            srv._mux_sources({"is_live": True, "duration": 60, "url": "https://cdn.example/v.mp4"}),
            (None, None),
        )

    def test_a_duration_over_the_ceiling_is_refused(self):
        self.assertEqual(
            srv._mux_sources({"duration": srv.MAX_SECONDS + 1, "url": "https://cdn.example/v.mp4"}),
            (None, None),
        )

    def test_an_unknown_duration_takes_the_slow_path(self):
        """DELIBERATELY STRICTER than `duration<?N`, which admits an unknown duration.

        yt-dlp still stops such a download on --max-filesize; ffmpeg reading a url has no equivalent
        stop, so the shortcut declines and the slow path applies the real filter.
        """
        self.assertEqual(srv._mux_sources({"url": "https://cdn.example/v.mp4"}), (None, None))

    def test_a_zero_or_negative_duration_is_refused(self):
        for duration in (0, -1):
            self.assertEqual(
                srv._mux_sources({"duration": duration, "url": "https://cdn.example/v.mp4"}),
                (None, None), f"duration={duration}",
            )

    def test_no_url_anywhere_is_a_declined_shortcut_rather_than_a_crash(self):
        """An age-gated source parses to formats: 0 and reaches here with nothing to offer."""
        self.assertEqual(srv._mux_sources({"duration": 10}), (None, None))
        self.assertEqual(srv._mux_sources({}), (None, None))

    def test_a_malformed_requested_formats_declines_rather_than_raising(self):
        for bad in ([], [None], [{"no_url": 1}], "not-a-list"):
            self.assertEqual(
                srv._mux_sources({"duration": 10, "requested_formats": bad}),
                (None, None), f"requested_formats={bad!r}",
            )


class MetaFormatSelected(unittest.TestCase):
    """`format_selected` on the meta dict is what the Worker's YouTube age gate is decided on.

    THE DEFECT IT ENDS, measured 2026-11-29 on production: the card for yt:G0sORVBL4kM said "Sign-in
    required, so no preview here" while /_media served a complete 176.54 s mp4 for it, muxed by the
    jarred page mux. The Worker gated on `age_limit > 0`, and yt-dlp reports 18 for that video logged in
    or not, so no jar could ever lift the gate. The Worker now lets the wall stand only when the extract
    that measured it found nothing to select.

    Driven through the real _meta_page with subprocess.run stubbed to hand back a captured-shape -J
    dict, so these assert what the Worker receives rather than what the helper returns in isolation.
    """

    def _meta(self, ytdlp_dict):
        real = srv.subprocess.run
        out = json.dumps(ytdlp_dict).encode()
        srv.subprocess.run = lambda cmd, **kw: type("R", (), {"stdout": out, "returncode": 0})()
        try:
            return srv._meta_page(PAGE, None)
        finally:
            srv.subprocess.run = real

    # The cookie-free answer for G0sORVBL4kM, recorded in _meta_page's comment (2026-07-30 and
    # 2026-08-22): title, duration 177, age_limit 18, formats 0, and no selection.
    WALLED = {"_type": "video", "title": "t", "duration": 177, "timestamp": 1605871096,
              "age_limit": 18, "formats": []}

    def test_an_extract_with_nothing_selected_says_false(self):
        self.assertIs(self._meta(self.WALLED)["format_selected"], False)

    def test_a_split_selection_says_true_and_age_limit_is_passed_through_unchanged(self):
        """The jarred shape: the same 18, with a pick. Both are forwarded; neither overrides the other."""
        got = self._meta({**self.WALLED, "formats": [{"format_id": "134"}, {"format_id": "140"}],
                          "requested_formats": [{"url": "https://rr.example/v"}, {"url": "https://rr.example/a"}]})
        self.assertIs(got["format_selected"], True)
        self.assertEqual(got["age_limit"], 18, "the Worker still needs the label for `sensitive`")

    def test_a_progressive_selection_says_true(self):
        self.assertIs(self._meta({**self.WALLED, "url": "https://rr.example/18.mp4"})["format_selected"], True)

    def test_a_storyboard_only_format_list_is_not_a_selection(self):
        """Why the field reads the SELECTION and not len(formats): a list of storyboard images is
        non-empty, and none of it is a video the mux can fetch."""
        board = [{"format_id": "sb0", "vcodec": "none", "acodec": "none", "ext": "mhtml"}]
        self.assertIs(self._meta({**self.WALLED, "formats": board})["format_selected"], False)

    def test_a_long_or_live_video_still_reports_its_selection(self):
        """Not _mux_sources: that one declines over-ceiling and live sources on purpose, and borrowing it
        would turn a 30-minute age-restricted video into a walled one for a reason unrelated to the gate."""
        long = {**self.WALLED, "duration": srv.MAX_SECONDS + 1, "url": "https://rr.example/18.mp4"}
        self.assertIs(self._meta(long)["format_selected"], True)
        self.assertIs(self._meta({**long, "is_live": True})["format_selected"], True)

    def test_the_key_is_present_on_every_answer_including_an_empty_one(self):
        """The Worker reads an ABSENT key as "an image older than the field" and asks again, so a false
        that was omitted rather than sent would re-extract every walled video on every view."""
        for d in ({}, {"title": "t"}, self.WALLED):
            self.assertIn("format_selected", self._meta(d))

    def test_junk_in_the_selection_fields_is_false_rather_than_a_crash(self):
        for bad in ({"requested_formats": [None]}, {"requested_formats": [{"url": ""}]},
                    {"requested_formats": "x"}, {"url": 7}, {"url": ""}):
            self.assertIs(srv._format_selected(bad), False, f"{bad!r}")


REDDIT_MASTER = "https://v.redd.it/muy8yipuynid1/HLSPlaylist.m3u8"

# Lines from `ffmpeg -hide_banner -h demuxer=hls`, trimmed (other options and the long default lists
# cut): the first from a 7.1.5 built from Debian's source, the second from Ubuntu's 6.1.1-3ubuntu5.
# The 6.1.1 listing is the negative control.
HLS_HELP_7_1_5 = b"""Demuxer hls [Apple HTTP Live Streaming]:
hls demuxer AVOptions:
  -allowed_extensions <string>     .D......... List of file extensions that hls is allowed to access (default "3gp,aac")
  -allowed_segment_extensions <string>     .D......... List of file extensions that hls is allowed to access (default "3gp,aac,html")
  -extension_picky   <boolean>    .D......... Be picky with all extensions matching (default true)
  -http_persistent   <boolean>    .D......... Use persistent HTTP connections (default true)
"""
HLS_HELP_6_1_1 = b"""Demuxer hls [Apple HTTP Live Streaming]:
hls demuxer AVOptions:
  -allowed_extensions <string>     .D......... List of file extensions that hls is allowed to access (default "3gp,aac")
  -http_persistent   <boolean>    .D......... Use persistent HTTP connections (default true)
"""


class RedditHls(unittest.TestCase):
    """REDDIT'S PLAYLISTS ARE OPENED WITH THE HLS EXTENSION CHECK OFF, and nothing else is.

    THE DEFECT. Reddit videos with audio uploaded between about 2024-05 and 2025-11 carry their audio
    as MPEG-TS in files named .aac. FFmpeg 7.1.1 added `extension_picky` to the hls demuxer, on by
    default, and it refuses exactly that: ffmpeg exits 183 while opening the input, the container
    answers 502, the Worker counts `mux_gate` and serves a 503, and the alarm's retries fail the same
    way. The image runs a 7.1 release no older than 7.1.1, so, by inference, none of those videos
    played. Measured in the dev sandbox on 2026-10-04 against the Raygun post; see the comment at
    server.py's REDDIT_HLS_HOST.

    THE OTHER HALF IS AS LOAD-BEARING. The option arrived with the check in 7.1.1, and an unknown
    option aborts the whole mux (6.1.1: "Unrecognized option 'extension_picky'", rc 8), the same
    shape of trap container/README.md already records for `-http_persistent`. So the flag must never reach an ffmpeg that lacks it, and it must
    stay off every input that is not Reddit HLS, where the check still does its job.
    """

    def setUp(self):
        self.rec = ArgvRecorder()
        self._run = srv.subprocess.run
        self._resolve = srv.socket.getaddrinfo
        self._probe = srv._ffmpeg_has_extension_picky
        srv.subprocess.run = self.rec
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]
        srv._hls_picky_known = None

    def tearDown(self):
        srv.subprocess.run = self._run
        srv.socket.getaddrinfo = self._resolve
        srv._ffmpeg_has_extension_picky = self._probe
        srv._hls_picky_known = None

    def _flag_spans(self, argv):
        """Each input's option span, i.e. the args between the previous `-i <url>` and this `-i`."""
        spans, start = {}, 0
        for i, a in enumerate(argv):
            if a == "-i":
                spans[argv[i + 1]] = argv[start:i]
                start = i + 2
        return spans

    def test_a_reddit_hls_master_is_opened_with_the_extension_check_off(self):
        srv._ffmpeg_has_extension_picky = lambda: True
        srv._mux_tracks(REDDIT_MASTER, None, OUT)
        span = self._flag_spans(self.rec.calls[0])[REDDIT_MASTER]
        self.assertIn("-extension_picky", span, "the flag must sit before the master's own -i")
        self.assertEqual(span[span.index("-extension_picky") + 1], "0")

    def test_the_reddit_mux_is_still_the_one_recorded_call_and_still_under_proc_timeout(self):
        """With the probe answered, the mux is the only call, and it keeps the wall src/muxpolicy.ts's
        tracks alarm is derived from (see Walls). Unpatched, the probe's own call comes first, once
        per instance."""
        srv._ffmpeg_has_extension_picky = lambda: True
        srv._mux_tracks(REDDIT_MASTER, None, OUT)
        self.assertEqual(len(self.rec.calls), 1)
        self.assertEqual(self.rec.calls[0][0], "ffmpeg")
        self.assertEqual(self.rec.kwargs[0].get("timeout"), srv.PROC_TIMEOUT)

    def test_an_input_that_is_not_reddit_hls_never_carries_the_flag(self):
        srv._ffmpeg_has_extension_picky = lambda: True
        for video, audio in (
            ("https://video.bsky.app/watch/did%3Aplc%3Ax/bafy/playlist.m3u8", None),  # Bluesky: .ts passes
            ("https://v.redd.it/muy8yipuynid1/DASH_360.mp4", None),  # Reddit, but no hls demuxer
            ("https://cdn.example/v.m4s", "https://cdn.example/a.m4s"),  # the yt-dlp tracks pair
            ("https://v.redd.it.evil.example/x/HLSPlaylist.m3u8", None),  # a lookalike host
            ("https://notv.redd.it/x/HLSPlaylist.m3u8", None),
        ):
            self.rec.calls.clear()
            srv._mux_tracks(video, audio, OUT)
            self.assertNotIn("-extension_picky", self.rec.calls[0], video)

    def test_an_ffmpeg_without_the_option_never_gets_the_flag(self):
        """6.1.1 has neither the check nor the option; passing it there would break every Reddit mux."""
        srv._ffmpeg_has_extension_picky = lambda: False
        srv._mux_tracks(REDDIT_MASTER, None, OUT)
        self.assertNotIn("-extension_picky", self.rec.calls[0])

    def test_a_refused_source_never_reaches_the_probe(self):
        asked = []
        srv._ffmpeg_has_extension_picky = lambda: asked.append(1) or True
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("127.0.0.1", port))
        ]
        with self.assertRaises(ValueError):
            srv._mux_tracks(REDDIT_MASTER, None, OUT)
        self.assertEqual(asked, [])
        self.assertEqual(self.rec.calls, [])

    def _answer(self, stdout=b"", returncode=0, raises=None):
        calls = []

        def run(cmd, **kwargs):
            calls.append(cmd)
            if raises:
                raise raises

            class Result:
                pass
            r = Result()
            r.stdout, r.returncode = stdout, returncode
            return r
        srv.subprocess.run = run
        return calls

    def test_the_probe_reads_the_option_off_a_7_1_5_listing_and_asks_once(self):
        calls = self._answer(HLS_HELP_7_1_5)
        self.assertTrue(srv._ffmpeg_has_extension_picky())
        self.assertTrue(srv._ffmpeg_has_extension_picky())
        self.assertEqual(calls, [["ffmpeg", "-hide_banner", "-h", "demuxer=hls"]])

    def test_the_probe_says_no_for_a_6_1_1_listing_that_still_says_extensions(self):
        calls = self._answer(HLS_HELP_6_1_1)
        self.assertFalse(srv._ffmpeg_has_extension_picky())
        self.assertFalse(srv._ffmpeg_has_extension_picky())
        self.assertEqual(len(calls), 1, "a real 'no' is an answer, and answers are kept")

    def test_a_probe_that_could_not_run_is_asked_again_rather_than_remembered(self):
        """Remembering a failed probe would pin every 2024-05..2025-11 Reddit video with audio to a
        503 for the instance's life."""
        for kwargs in ({"raises": OSError("no ffmpeg")},
                       {"raises": srv.subprocess.TimeoutExpired("ffmpeg", 10)},
                       {"stdout": HLS_HELP_7_1_5, "returncode": 1}):
            srv._hls_picky_known = None
            calls = self._answer(**kwargs)
            self.assertFalse(srv._ffmpeg_has_extension_picky(), kwargs)
            self.assertFalse(srv._ffmpeg_has_extension_picky(), kwargs)
            self.assertEqual(len(calls), 2, kwargs)

    def test_the_probe_has_a_short_wall_of_its_own(self):
        """It runs ahead of the tracks mux on the request path, so its wall comes out of the 20 s
        src/muxpolicy.ts keeps between PROC_TIMEOUT and MUX_FIRST_ATTEMPT_TRACKS_MS."""
        kwargs = []
        srv.subprocess.run = lambda cmd, **kw: kwargs.append(kw) or type("R", (), {
            "stdout": HLS_HELP_7_1_5, "returncode": 0})()
        srv._ffmpeg_has_extension_picky()
        self.assertEqual(kwargs[0].get("timeout"), srv.HLS_PROBE_TIMEOUT)
        self.assertLessEqual(srv.HLS_PROBE_TIMEOUT, 5)

    def test_clients_reports_the_marker_and_says_unknown_when_the_probe_could_not_run(self):
        """/_clients is how an operator tells a stale instance from a fix that failed, so the two keys
        must be there, and a probe that never answered must read as null, not as an ffmpeg without the
        check (which is what a stale image looks like)."""
        real = (srv._probe_one, srv._probe_tiktok, srv._probe_hls)
        srv._probe_one = lambda c: {"client": c, "gvs": "ok"}
        srv._probe_tiktok = lambda: {}
        srv._probe_hls = lambda: {}
        try:
            for answer, want in (({"stdout": HLS_HELP_7_1_5}, True),
                                 ({"stdout": HLS_HELP_6_1_1}, False),
                                 ({"raises": srv.subprocess.TimeoutExpired("ffmpeg", 3)}, None)):
                srv._hls_picky_known = None
                self._answer(**answer)
                out = srv._probe_clients()
                self.assertIn("ffmpeg", out)
                self.assertIs(out["hlsExtensionPicky"], want, answer)
        finally:
            srv._probe_one, srv._probe_tiktok, srv._probe_hls = real

    def test_clients_reports_the_deno_or_none_and_never_waits_or_fails_for_it(self):
        """A missing one showed nowhere: yt-dlp only warns, and it runs with --no-warnings."""
        real = (srv._probe_one, srv._probe_tiktok, srv._probe_hls)
        srv._probe_one = lambda c: {"client": c, "gvs": "ok"}
        srv._probe_tiktok = srv._probe_hls = lambda: {}
        def answer(cmd, **kw):
            if cmd != ["deno", "--version"]:
                return type("R", (), {"stdout": b"", "returncode": 0})()
            self.assertLessEqual(kw["timeout"], 10)
            if isinstance(says, Exception):
                raise says
            return type("R", (), {"stdout": says, "returncode": 0 if says else 127})()
        srv.subprocess.run = answer
        try:
            for says, want in ((b"deno 2.9.10 (stable, release, x86_64-unknown-linux-gnu)\nv8 14.6\n", "2.9.10"),
                               (b"", "none"), (FileNotFoundError("deno"), "none"),
                               (subprocess.TimeoutExpired("deno", 10), "none")):
                self.assertEqual(srv._probe_clients()["deno"], want)
        finally:
            srv._probe_one, srv._probe_tiktok, srv._probe_hls = real

    def test_the_marker_reports_the_ffmpeg_version_or_unknown(self):
        """/_clients carries this so an operator can tell a stale instance from a fix that failed."""
        self._answer(b"ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023 the FFmpeg developers\n")
        self.assertEqual(srv._ffmpeg_version(), "6.1.1-3ubuntu5")
        self._answer(b"something else entirely\n")
        self.assertEqual(srv._ffmpeg_version(), "unknown")
        self._answer(raises=OSError("no ffmpeg"))
        self.assertEqual(srv._ffmpeg_version(), "unknown")



class NoRedirectOpener(unittest.TestCase):
    """The redirect-resolve mode's one load-bearing piece, exercised rather than read.

    `{redirect: <url>}` exists because Cloudflare WORKER egress gets a 404 HTML page from TikTok's
    /aweme/v1/play/ while this container reaches TikTok fine, and collapsing that 302 is what keeps
    Discord to ONE hop. The whole mode depends on urllib REFUSING to follow the redirect so the
    Location survives to be read; if _NoRedirect silently started following again, the endpoint would
    return `location: null` for every input and the Worker would degrade to two hops forever --
    silently, which is exactly how the original defect survived three weeks.
    """

    def test_every_redirect_code_is_refused(self):
        """redirect_request returning None is urllib's documented way to REFUSE a redirect.

        Asserted directly rather than through an opener: driving it end to end needs a socket, and
        the rule in this repo is that no test touches the network. This is the whole contract --
        the default HTTPRedirectHandler returns a Request here, and returning one again is precisely
        the regression that would make the endpoint answer `location: null` for every input.
        """
        h = srv._NoRedirect()
        req = urllib.request.Request("https://example.invalid/start")
        for code in (301, 302, 303, 307, 308):
            self.assertIsNone(
                h.redirect_request(req, None, code, "Found",
                                   {"location": "https://example.invalid/final.mp4"},
                                   "https://example.invalid/final.mp4"),
                f"HTTP {code} must be refused, not followed",
            )

    def test_it_really_is_a_redirect_handler(self):
        """Subclassing HTTPRedirectHandler is what puts it in the opener's redirect slot at all.

        If it stopped being one, build_opener would add the DEFAULT handler alongside it, redirects
        would be followed again, and the refusal above would still pass while the endpoint silently
        broke.
        """
        self.assertTrue(issubclass(srv._NoRedirect, urllib.request.HTTPRedirectHandler))


def _box(kind, payload=b""):
    """One ISO-BMFF box with a 32-bit size: 4-byte size, 4-byte type, payload."""
    return struct.pack(">I4s", 8 + len(payload), kind) + payload


FTYP = _box(b"ftyp", b"mp42" + b"\0\0\0\0" + b"isommp42")   # 24 bytes, as the production file's is
MOOV = _box(b"moov", b"\0" * 64)
MDAT = _box(b"mdat", b"\x11" * 256)
WHOLE = FTYP + MOOV + _box(b"free") + MDAT                  # the faststart shape ffmpeg writes


def _production_short_file():
    """The exact shape production served for yt:txqiwrbYGrs/0 on 2026-10-05 (dev sandbox, read as
    Discordbot): ftyp(24) + moov(59,536) + free(8) + an mdat header declaring 4,398,607 bytes, and
    nothing after it. The moov's contents are zeroes here; only its size matters to the walk."""
    return (FTYP + _box(b"moov", b"\0" * (59_536 - 8)) + _box(b"free")
            + struct.pack(">I4s", 4_398_607, b"mdat"))


def _ffmpeg_rewrite_of_the_short_file():
    """What ffmpeg wrote when handed a file of the production shape: measured 2026-10-05 in the dev
    sandbox with ffmpeg 6.1.1 (not production's 7.1.x), running `-c copy -movflags +faststart -f mp4`
    over a 20s faststart mp4 cut 8 bytes into its mdat. It logged "partial file", exited 0, and wrote
    262 bytes: ftyp 32, a moov of 214 with no streams, free 8, and an 8-byte mdat with nothing in it.
    Every box is whole. The ftyp is the measured one byte for byte; the moov's contents are zeroes here,
    since only its size matters to the walk."""
    return (_box(b"ftyp", b"isom" + b"\0\0\x02\0" + b"isomiso2avc1mp41") + _box(b"moov", b"\0" * 206)
            + _box(b"free") + _box(b"mdat"))


class _TempFiles(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def verdict(self, data):
        path = os.path.join(self.dir, f"f{len(os.listdir(self.dir))}.mp4")
        with open(path, "wb") as f:
            f.write(data)
        return srv._mux_result_verdict(path)


class MuxCompleteness(_TempFiles):
    """A MUX RESULT IS ONLY SERVED WHEN EVERY TOP-LEVEL BOX IS WHOLE.

    THE DEFECT. Production stored, and serves to every unfurl, a 59,576-byte YouTube mp4 whose mdat
    header declares 4,398,607 bytes with not one of them present (measured 2026-10-05 from the dev
    sandbox). yt-dlp exited 0 and the handler refused only size 0 or size > MAX_BYTES, so the Worker
    stored it under a key with no generation in it. ffprobe calls that file healthy (exit 0, duration
    118.96s), so these cases are about box sizes, the one thing the short file gets wrong.

    BOTH DIRECTIONS ARE PINNED. A walk that refused a legal size-0 box, a 64-bit largesize, a uuid box
    or a fragmented file would turn playable videos into 503s, which is the same failure from the other
    side.

    WHAT THESE DO NOT CLAIM. A short INPUT that ffmpeg rewrites comes out as whole boxes, and only the
    case where no sample survived is refused here (the 262-byte rewrite). A rewrite that kept half the
    samples is a whole, shorter file, and no case below pretends the walk can see it.
    """

    def test_a_whole_faststart_mp4_is_complete(self):
        self.assertEqual(self.verdict(WHOLE), srv.MP4_COMPLETE)

    def test_the_exact_file_production_stored_is_incomplete(self):
        data = _production_short_file()
        self.assertEqual(len(data), 59_576, "the fixture must be the measured length to the byte")
        self.assertEqual(self.verdict(data), srv.MP4_INCOMPLETE)

    def test_a_box_running_past_the_end_of_the_file_is_incomplete(self):
        overrun = struct.pack(">I4s", 8 + 500, b"moov") + b"\0" * 100
        self.assertEqual(self.verdict(FTYP + overrun), srv.MP4_INCOMPLETE)

    def test_a_last_box_of_size_zero_runs_to_the_end_and_is_complete(self):
        """Size 0 means "to the end of the file" (ISO/IEC 14496-12); it is legal on the last box."""
        to_eof = struct.pack(">I4s", 0, b"mdat") + b"\x11" * 300
        self.assertEqual(self.verdict(FTYP + MOOV + to_eof), srv.MP4_COMPLETE)

    def test_a_64_bit_largesize_box_is_read_and_complete(self):
        payload = b"\x11" * 300
        large = struct.pack(">I4sQ", 1, b"mdat", 16 + len(payload)) + payload
        self.assertEqual(self.verdict(FTYP + MOOV + large), srv.MP4_COMPLETE)

    def test_a_largesize_that_overruns_is_incomplete(self):
        large = struct.pack(">I4sQ", 1, b"mdat", 16 + 4_398_607) + b"\x11" * 300
        self.assertEqual(self.verdict(FTYP + MOOV + large), srv.MP4_INCOMPLETE)

    def test_a_fragmented_mp4_is_complete(self):
        """moof+mdat pairs after the moov are how fragmented HLS and DASH downloads arrive."""
        frag = FTYP + MOOV + b"".join(_box(b"moof", b"\0" * 40) + MDAT for _ in range(3)) + _box(b"mfra")
        self.assertEqual(self.verdict(frag), srv.MP4_COMPLETE)

    def test_a_fragmented_mp4_cut_inside_its_last_fragment_is_incomplete(self):
        frag = FTYP + MOOV + _box(b"moof", b"\0" * 40) + MDAT + _box(b"moof", b"\0" * 40) + MDAT[:100]
        self.assertEqual(self.verdict(frag), srv.MP4_INCOMPLETE)

    def test_no_moov_is_incomplete(self):
        self.assertEqual(self.verdict(FTYP + _box(b"free") + MDAT), srv.MP4_INCOMPLETE)

    def test_no_mdat_is_incomplete(self):
        self.assertEqual(self.verdict(FTYP + MOOV), srv.MP4_INCOMPLETE)

    def test_ffmpegs_whole_box_rewrite_of_the_short_file_is_incomplete_because_its_mdat_is_empty(self):
        """THE DEFECT ONE STEP REMOVED. The production file went out verbatim. Given the flags the merge
        arm, a tracks mux and the HLS fixup use, ffmpeg 6.1.1 in the dev sandbox rewrote an input of the
        same shape into this 262-byte file, every box whole, and exited 0. Without the rule that an mdat
        must carry data it walks as complete, the handler answers 200, and R2 stores a video with no
        samples for good."""
        data = _ffmpeg_rewrite_of_the_short_file()
        self.assertEqual(len(data), 262, "the fixture must be the measured length to the byte")
        self.assertEqual(self.verdict(data), srv.MP4_INCOMPLETE)

    def test_an_empty_mdat_is_refused_only_when_no_other_mdat_carries_data(self):
        """The rule is AT LEAST ONE mdat with data. Requiring every mdat to hold data would refuse a
        layout nobody measured as broken; the size-0 form, which runs to EOF, is empty when the file
        ends right after its header, and is refused like the 32-bit one."""
        self.assertEqual(self.verdict(FTYP + MOOV + _box(b"mdat") + MDAT), srv.MP4_COMPLETE)
        self.assertEqual(self.verdict(FTYP + MOOV + _box(b"mdat")), srv.MP4_INCOMPLETE)
        self.assertEqual(self.verdict(FTYP + MOOV + struct.pack(">I4s", 0, b"mdat")), srv.MP4_INCOMPLETE)
        self.assertEqual(self.verdict(FTYP + MOOV + struct.pack(">I4sQ", 1, b"mdat", 16)), srv.MP4_INCOMPLETE)

    def test_a_whole_top_level_uuid_box_is_complete(self):
        """uuid boxes occur at top level in real files (XMP metadata, PIFF), and their header is 24
        bytes: 8 plus a 16-byte extended type. A walk that refused them, or counted the header wrong,
        would turn those files into 503s, and the too-small case below would not notice. The 24-byte
        box with no payload is the boundary."""
        self.assertEqual(self.verdict(FTYP + _box(b"uuid", b"\0" * 16 + b"payload") + MOOV + MDAT),
                         srv.MP4_COMPLETE)
        self.assertEqual(self.verdict(FTYP + _box(b"uuid", b"\0" * 16) + MOOV + MDAT), srv.MP4_COMPLETE)

    def test_trailing_bytes_that_do_not_form_a_box_are_incomplete(self):
        """A few bytes after the last whole box look exactly like a download that stopped inside the
        next box's header, so they are refused. Eight zero bytes are the sneaky case: read as a box
        they are size 0, "to the end of the file", and only the type rule stops them passing."""
        self.assertEqual(self.verdict(WHOLE + b"junk"), srv.MP4_INCOMPLETE)
        self.assertEqual(self.verdict(WHOLE + b"\0" * 8), srv.MP4_INCOMPLETE)

    def test_a_box_smaller_than_its_own_header_is_incomplete(self):
        """Following a size under the header would loop on one offset or walk backwards."""
        for bad in (struct.pack(">I4s", 4, b"free"), struct.pack(">I4sQ", 1, b"free", 8),
                    _box(b"uuid", b"\0" * 8)):  # uuid's header is 24: 8 + its 16-byte extended type
            self.assertEqual(self.verdict(FTYP + bad + MOOV + MDAT), srv.MP4_INCOMPLETE, bad)

    def test_a_file_past_the_box_cap_is_refused_and_the_cap_clears_any_real_layout(self):
        real = srv.MP4_MAX_BOXES
        try:
            srv.MP4_MAX_BOXES = 5
            self.assertEqual(self.verdict(FTYP + MOOV + _box(b"free") * 10 + MDAT), srv.MP4_INCOMPLETE)
        finally:
            srv.MP4_MAX_BOXES = real
        # One moof+mdat pair per frame at 60 fps for the longest video the match filter admits.
        self.assertGreater(srv.MP4_MAX_BOXES, srv.MAX_SECONDS * 60 * 2)

    def test_webm_flv_and_mpeg_ts_are_recognised_as_foreign_rather_than_called_incomplete(self):
        """A single-format {page} download is written verbatim, and the `b[height<=?720]` and `b`
        arms admit any ext, so these can arrive under a .mp4 name. The walk cannot judge them, and
        calling them "incomplete" would refuse a file on a reading the walk never made."""
        ts_packet = b"\x47" + b"\0" * 187
        for data in (b"\x1aE\xdf\xa3" + b"\0" * 64, b"FLV\x01\x05\0\0\0\x09" + b"\0" * 64, ts_packet * 3):
            self.assertEqual(self.verdict(data), srv.MP4_FOREIGN, data[:8])
        self.assertEqual(self.verdict(ts_packet[:100]), srv.MP4_INCOMPLETE,
                         "one sync byte in a file too short to show a second is not a stream")


def _drive_post(body):
    """Run Handler.do_POST without a socket and return (status, headers, body).

    BaseHTTPRequestHandler needs only these attributes to answer, and everything it writes lands in
    `wfile`. This drives the real method, so the status and the error string are what production
    would send rather than a reading of the source.
    """
    raw = json.dumps(body).encode()
    h = srv.Handler.__new__(srv.Handler)
    h.rfile, h.wfile = io.BytesIO(raw), io.BytesIO()
    h.headers = {"content-length": str(len(raw))}
    h.path, h.command, h.request_version = "/resolve", "POST", "HTTP/1.1"
    h.requestline, h.client_address, h.close_connection = "POST /resolve HTTP/1.1", ("127.0.0.1", 0), False
    h.do_POST()
    head, _, payload = h.wfile.getvalue().partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    headers = {k.lower(): v for k, v in (line.split(": ", 1) for line in lines[1:])}
    return int(lines[0].split()[1]), headers, payload


class DoPostCompleteness(unittest.TestCase):
    """THE HANDLER REFUSES A SHORT FILE WITH ITS OWN 502, so the Worker neither stores nor miscounts it.

    THE DEFECT, from the other end: the walk is worthless unless do_POST acts on it, and the error
    string is worthless unless it differs from "empty or oversized result", because the Worker's
    muxOutcomeOf tells failures apart by that string alone. subprocess.run is stubbed to write a chosen
    file at the output path, so these drive the handler's own path with a given result. Which results a
    real yt-dlp or ffmpeg writes is measured in _mux_result_verdict's note, not asserted here. No
    process runs and no name is resolved.
    """

    def setUp(self):
        self._run, self._resolve, self._secret = srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET
        srv.RESOLVER_SECRET = None
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]

    def tearDown(self):
        srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET = self._run, self._resolve, self._secret

    def _writes(self, data):
        def run(cmd, **kwargs):
            out = cmd[cmd.index("-o") + 1] if "-o" in cmd else cmd[-1]  # yt-dlp's -o, ffmpeg's last arg
            with open(out, "wb") as f:
                f.write(data)
            return type("Result", (), {"returncode": 0, "stdout": b""})()
        srv.subprocess.run = run

    def test_a_short_page_mux_answers_502_incomplete_result(self):
        self._writes(_production_short_file())
        status, _, body = _drive_post({"page": PAGE})
        self.assertEqual((status, json.loads(body)), (502, {"error": "incomplete result"}))

    def test_a_tracks_mux_with_no_samples_answers_the_same(self):
        """REWRITTEN 2026-10-05 after review. It used to feed the `{video}` path a truncated file
        (FTYP + MOOV + MDAT[:40]), which ffmpeg was never seen to write: ffmpeg writes whole boxes
        around whatever input it read. It now feeds the 262-byte file ffmpeg was measured writing from
        an input of the production shape, so the `{video}` path is driven with a result its own ffmpeg
        can produce. It still pins what it pinned: the tracks path reaches the same check and string."""
        self._writes(_ffmpeg_rewrite_of_the_short_file())
        status, _, body = _drive_post({"video": "https://cdn.example/v.mp4"})
        self.assertEqual((status, json.loads(body)), (502, {"error": "incomplete result"}))

    def test_a_whole_file_is_still_served_byte_for_byte(self):
        """The control: without it, a handler that refused everything would pass the two above."""
        self._writes(WHOLE)
        status, headers, body = _drive_post({"page": PAGE})
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "video/mp4")
        self.assertEqual(int(headers["content-length"]), len(WHOLE))
        self.assertEqual(body, WHOLE)

    def test_an_empty_file_keeps_its_own_string(self):
        self._writes(b"")
        status, _, body = _drive_post({"page": PAGE})
        self.assertEqual((status, json.loads(body)), (502, {"error": "empty or oversized result"}))

    def test_a_foreign_container_is_passed_through_as_before(self):
        """The explicit decision in _mux_result_verdict's note: not judged, so not refused."""
        webm = b"\x1aE\xdf\xa3" + b"\0" * 64
        self._writes(webm)
        status, _, body = _drive_post({"page": PAGE})
        self.assertEqual((status, body), (200, webm))

    def test_clients_carries_the_marker_that_says_this_instance_walks_its_output(self):
        """A pooled instance can keep an old image after a deploy reports done (worker.ts
        RESOLVER_GENERATION), and an old one would store short files again. The key's presence is how
        an operator tells the two apart from outside."""
        real = (srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls)
        srv._probe_one = lambda c: {"client": c, "gvs": "ok"}
        srv._probe_tiktok = lambda: {}
        srv._probe_hls = lambda: {}
        srv._hls_picky_known = True
        srv.subprocess.run = lambda cmd, **kw: type("R", (), {"stdout": b"", "returncode": 0})()
        try:
            self.assertEqual(srv._probe_clients().get("muxCheck"), "boxes")
        finally:
            srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls = real

    def test_clients_carries_the_marker_that_says_this_instance_reports_format_selected(self):
        """An instance on the old image omits `format_selected`, and from outside that looks exactly like
        a jar that cannot play: the age note stays on the card either way. The marker separates them."""
        real = (srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls)
        srv._probe_one = lambda c: {"client": c, "gvs": "ok"}
        srv._probe_tiktok = lambda: {}
        srv._probe_hls = lambda: {}
        srv._hls_picky_known = True
        srv.subprocess.run = lambda cmd, **kw: type("R", (), {"stdout": b"", "returncode": 0})()
        try:
            self.assertEqual(srv._probe_clients().get("metaGate"), "format_selected")
        finally:
            srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls = real


class HandlerShape(unittest.TestCase):
    """THE HTTP SURFACE IS A METHOD TABLE, and nothing here was checking it was still one.

    THE OUTAGE THIS PREVENTS, shipped 2026-08-28 and caught only by hitting production. A patch that
    added the client probe anchored on `class _Handler(...)`, fell through to its fallback anchor
    because the class is called `Handler`, and spliced module-level functions INTO the class body just
    above `do_GET`. Python ends a class at the first unindented line, so `do_GET` and `do_POST` stopped
    being methods and became module-level functions. BaseHTTPRequestHandler then answered EVERY
    request with 501 "Unsupported method" — GET and POST alike, so /health and every mux on every
    platform broke together.

    Nothing caught it. This file imports and calls the pure helpers, which all still worked perfectly
    because they were never the broken part; the Worker suite stubs the container out entirely; and
    the smoke run stayed green because most of its checks never reach the container and YouTube's
    metadata now comes from Innertube rather than yt-dlp. A 501 on the one surface that matters was
    invisible to 1448 passing tests.

    These assertions are deliberately about SHAPE rather than behaviour: they would have failed on the
    exact edit that caused it, they cost nothing, and they cannot be satisfied by a helper that merely
    exists somewhere in the file.
    """

    def test_request_methods_are_methods_of_the_handler(self):
        for name in ("do_GET", "do_POST"):
            self.assertTrue(
                callable(getattr(srv.Handler, name, None)),
                f"{name} must be a METHOD of Handler; module-level makes every request a 501",
            )

    def test_probe_helpers_are_module_level_and_not_swallowed_by_the_class(self):
        # The mirror of the above, and the half that localises the failure: if these ever became
        # attributes of Handler, the class body has eaten them again.
        for name in ("_probe_one", "_probe_clients", "_probe_error", "_probe_tiktok", "_probe_hls",
                     "_ffmpeg_has_extension_picky", "_ffmpeg_version", "_input_opts",
                     "_mux_result_verdict"):
            self.assertTrue(callable(getattr(srv, name, None)), f"{name} must be module level")
            self.assertFalse(hasattr(srv.Handler, name), f"{name} must NOT be inside Handler")

    def test_the_probe_takes_no_input(self):
        """The security property, asserted rather than promised. This route reaches yt-dlp, so a video
        id read from the request would be an arbitrary-url fetcher wearing a diagnostic name."""
        self.assertIsInstance(srv.PROBE_VIDEO, str)
        self.assertTrue(srv.PROBE_VIDEO)
        self.assertIsInstance(srv.PROBE_CLIENTS, tuple)
        self.assertIn("web_embedded", srv.PROBE_CLIENTS)
        self.assertIsInstance(srv.PROBE_HLS_VIDEO, str)
        self.assertTrue(srv.PROBE_HLS_VIDEO)


class HlsProbe(unittest.TestCase):
    """/_clients' HLS row: the path the mux takes when YouTube offers our clients nothing but m3u8.
    yt-dlp and the network are stubbed; what is asserted is what the row says about each answer."""

    PLAYLIST = "https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/1/sig/SECRET/index.m3u8"
    SEGMENT = "https://rr1---sn-x.googlevideo.com/videoplayback/sq/0/sig/SECRET/seg.ts"

    def setUp(self):
        self._run = srv.subprocess.run
        self._open = srv.urllib.request.urlopen
        self._resolve = srv.socket.getaddrinfo
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("142.250.0.1", port))
        ]
        self.cmds, self.reqs = [], []

    def tearDown(self):
        srv.subprocess.run = self._run
        srv.urllib.request.urlopen = self._open
        srv.socket.getaddrinfo = self._resolve

    def _ytdlp(self, info=None, returncode=0, stderr=b""):
        def run(cmd, **kw):
            self.cmds.append(cmd)
            return type("R", (), {"stdout": json.dumps(info or {}).encode(), "stderr": stderr,
                                  "returncode": returncode})()
        srv.subprocess.run = run

    def _net(self, answers):
        """answers: one per request, in order — bytes for a 200 body, or an int for an HTTP error."""
        it = iter(answers)
        def urlopen(req, timeout=None):
            self.reqs.append(req)
            a = next(it)
            if isinstance(a, int):
                raise urllib.error.HTTPError(req.full_url, a, "x", {}, None)
            return io.BytesIO(a)
        srv.urllib.request.urlopen = urlopen

    def _hls_info(self, protocol="m3u8_native"):
        return {"format_id": "95-21", "formats": [{}] * 3, "protocol": protocol, "url": self.PLAYLIST,
                "http_headers": {"Referer": "https://www.youtube.com/", "Range": "bytes=9-9"}}

    def test_a_working_path_reports_playlist_segment_and_bytes_and_publishes_no_url(self):
        self._ytdlp(self._hls_info())
        self._net([f"#EXTM3U\n#EXTINF:5,\n{self.SEGMENT}\n".encode(), b"\x00" * 1000])
        row = srv._probe_hls()
        self.assertEqual((row["extracted"], row["picked"], row["protocols"]), (True, "95-21", ["m3u8_native"]))
        self.assertEqual((row["playlist"], row["segment"], row["bytes"]), ("ok", "ok", 1000))
        self.assertEqual(row["host"], "manifest.googlevideo.com")
        self.assertNotIn("SECRET", json.dumps(row), "signed urls never reach the HTTP response")
        cmd = self.cmds[0]
        self.assertIn(f"youtube:player_client={srv.YT_PLAYER_CLIENTS}", cmd, "the mux's own clients")
        self.assertEqual(cmd[cmd.index("-f") + 1], srv.YT_FORMAT_SELECTOR, "and the mux's own selector")
        self.assertEqual(self.reqs[0].get_header("Referer"), "https://www.youtube.com/", "yt-dlp's headers are sent")
        self.assertIsNone(self.reqs[0].get_header("Range"), "an upstream Range never dictates ours")
        self.assertEqual(self.reqs[1].get_header("Range"), f"bytes=0-{srv.PROBE_RANGE}")
        self.assertEqual(self.reqs[1].full_url, self.SEGMENT)

    def test_a_relative_segment_is_resolved_against_the_playlist(self):
        self._ytdlp(self._hls_info())
        self._net([b"#EXTM3U\n#EXTINF:5,\nseg0.ts\n", b"x"])
        srv._probe_hls()
        self.assertEqual(self.reqs[1].full_url, self.PLAYLIST.rsplit("/", 1)[0] + "/seg0.ts")

    def test_a_refused_playlist_and_a_refused_segment_are_answers_not_errors(self):
        self._ytdlp(self._hls_info())
        self._net([403])
        self.assertEqual(srv._probe_hls()["playlist"], "http-403")
        self._net([f"#EXTM3U\n{self.SEGMENT}\n".encode(), 403])
        row = srv._probe_hls()
        self.assertEqual((row["playlist"], row["segment"], row["bytes"]), ("ok", "http-403", 0))

    def test_a_200_that_is_not_a_playlist_is_a_decoy(self):
        self._ytdlp(self._hls_info())
        self._net([b"<html>sign in</html>"])
        self.assertEqual(srv._probe_hls()["playlist"], "not-a-playlist")

    def test_a_video_that_is_not_on_the_hls_path_says_so(self):
        self._ytdlp(self._hls_info(protocol="https"))
        self._net([])
        row = srv._probe_hls()
        self.assertEqual((row["playlist"], row["protocols"]), ("not-hls", ["https"]))
        self.assertEqual(self.reqs, [], "nothing is fetched")

    def test_split_tracks_find_the_m3u8_one(self):
        info = {"format_id": "136+140", "requested_formats": [
            {"protocol": "https", "url": "https://rr1.googlevideo.com/v"},
            dict(self._hls_info(), protocol="m3u8_native")]}
        self._ytdlp(info)
        self._net([b"#EXTM3U\nseg.ts\n", b"x"])
        row = srv._probe_hls()
        self.assertEqual(row["protocols"], ["https", "m3u8_native"])
        self.assertEqual(self.reqs[0].full_url, self.PLAYLIST)

    def test_an_extraction_failure_is_one_short_line_and_never_raises(self):
        self._ytdlp(returncode=1, stderr=b"WARNING: x\nERROR: [youtube] zp8_bKhhnlw: Video unavailable\n")
        row = srv._probe_hls()
        self.assertEqual(row["extracted"], False)
        self.assertTrue(row["error"].startswith("ERROR: [youtube]"))
        def boom(cmd, **kw):
            raise srv.subprocess.TimeoutExpired(cmd, 1)
        srv.subprocess.run = boom
        self.assertEqual(srv._probe_hls()["error"], "timeout")

    def test_clients_carries_the_row_last(self):
        real = (srv._probe_one, srv._probe_tiktok, srv._probe_hls)
        order = []
        srv._probe_one = lambda c: order.append(c) or {"client": c, "gvs": "ok"}
        srv._probe_tiktok = lambda: order.append("tiktok") or {}
        srv._probe_hls = lambda: order.append("hls") or {"playlist": "ok"}
        srv.subprocess.run = lambda cmd, **kw: type("R", (), {"stdout": b"", "returncode": 0})()
        try:
            out = srv._probe_clients()
        finally:
            srv._probe_one, srv._probe_tiktok, srv._probe_hls = real
        self.assertEqual(out["hls"], {"playlist": "ok"})
        self.assertEqual(order[-1], "hls", "a new row must never delay or fail the old ones")


class ErrorDetail(unittest.TestCase):
    """A FAILED MUX SAYS WHY, and never with a url in it (_error_detail, 2026-11-24)."""

    SIGNED = "https://rr3---sn-secret.googlevideo.com/videoplayback?id=LEAKED&sig=SECRET"

    def setUp(self):
        self._run, self._resolve, self._secret = srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET
        srv.RESOLVER_SECRET = None
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]
        self.kwargs = []

    def tearDown(self):
        srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET = self._run, self._resolve, self._secret

    def _fails_with(self, stderr):
        def run(cmd, **kw):
            self.kwargs.append(kw)
            raise srv.subprocess.CalledProcessError(1, cmd, stderr=stderr)
        srv.subprocess.run = run

    def test_the_last_error_line_is_kept_and_every_url_is_removed(self):
        err = (f"[download] Destination: x\nERROR: unable to download video data: HTTP Error 403: Forbidden "
               f"({self.SIGNED})\n").encode()
        d = srv._error_detail(err)
        self.assertTrue(d.startswith("ERROR: unable to download video data: HTTP Error 403"), d)
        self.assertNotIn("googlevideo", d)
        self.assertNotIn("LEAKED", d)
        self.assertNotIn("SECRET", d)
        self.assertIn("<url>", d)

    def test_a_bare_host_is_removed_too_and_the_line_is_bounded(self):
        d = srv._error_detail(b"ERROR: rr3---sn-x.googlevideo.com/videoplayback?sig=SECRET refused " + b"x" * 400)
        self.assertNotIn("SECRET", d)
        self.assertLessEqual(len(d), 160)

    def test_no_error_line_falls_back_to_the_last_line_and_nothing_is_empty(self):
        self.assertEqual(srv._error_detail(b"first\nlast words\n"), "last words")
        self.assertEqual(srv._error_detail(b""), "")
        self.assertEqual(srv._error_detail(None), "")
        self.assertEqual(srv._error_detail("ERROR: str works too"), "ERROR: str works too")
        # ffmpeg ends progress lines with \r; the reason must not be glued to them.
        self.assertEqual(srv._error_detail(b"frame=1\rframe=2\r[hls] Error opening input: 403\n"),
                         "[hls] Error opening input: 403")

    def test_a_failed_page_mux_answers_502_with_the_reason_and_classifies_the_same(self):
        self._fails_with(f"ERROR: [youtube] abc123: Sign in to confirm you're not a bot {self.SIGNED}".encode())
        status, _, body = _drive_post({"page": PAGE})
        j = json.loads(body)
        self.assertEqual(status, 502)
        self.assertEqual(j["error"], "mux failed", "the Worker classifies on this string, unchanged")
        self.assertIn("Sign in to confirm", j["detail"])
        self.assertNotIn("googlevideo", body.decode() if isinstance(body, bytes) else body)
        self.assertEqual(self.kwargs[0].get("stderr"), srv.subprocess.PIPE, "captured, never inherited")

    def test_a_failed_tracks_mux_answers_the_same_and_no_detail_means_no_key(self):
        self._fails_with(b"")
        status, _, body = _drive_post({"video": "https://cdn.example/v.mp4"})
        j = json.loads(body)
        self.assertEqual((status, j["error"]), (502, "mux failed"))
        self.assertNotIn("detail", j, "an empty reason adds no key")
        self.assertEqual(set(j) - {"error"}, {"run_ms", "uptime_s", "variant"}, "only the timing rides along")
        self.assertEqual(j["variant"], "default", "a non-Reddit host is unchanged")
        self.assertEqual(self.kwargs[0].get("stderr"), srv.subprocess.PIPE)


class RedditReuseAndStage(unittest.TestCase):
    """C and B of 2026-11-24: Reddit tracks try connection reuse first and fall back once, and every
    mux answer says how long it ran, how warm the instance was and which variant served."""

    RD = "https://v.redd.it/abc123/HLSPlaylist.m3u8"

    def setUp(self):
        self._run, self._resolve, self._secret = srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET
        self._picky = srv._ffmpeg_has_extension_picky
        srv._ffmpeg_has_extension_picky = lambda: True
        srv.RESOLVER_SECRET = None
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]
        self.cmds = []

    def tearDown(self):
        srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET = self._run, self._resolve, self._secret
        srv._ffmpeg_has_extension_picky = self._picky

    def _runs(self, *outcomes):
        """One entry per ffmpeg run: True writes a file and succeeds, False fails like a bad redirect."""
        it = iter(outcomes)
        def run(cmd, **kw):
            self.cmds.append(cmd)
            if next(it):
                with open(cmd[-1], "wb") as f:
                    f.write(b"x")
                return type("R", (), {"returncode": 0, "stdout": b""})()
            raise srv.subprocess.CalledProcessError(1, cmd, stderr=b"[hls] Error opening input\n")
        srv.subprocess.run = run

    def test_reddit_tries_reuse_first_and_only_reddit(self):
        self.assertNotIn("-http_persistent", srv._input_opts(self.RD, reuse=True))
        self.assertIn("-http_persistent", srv._input_opts(self.RD, reuse=False))
        self.assertIn("-http_persistent", srv._input_opts("https://video.bsky.app/x/playlist.m3u8", reuse=True),
                      "Bluesky's cross-host redirects are why the flag exists; reuse must never reach it")
        self.assertIn("-reconnect", srv._input_opts(self.RD, reuse=True), "the other robustness options stay")

    def test_a_reuse_success_reports_reuse(self):
        self._runs(True)
        info = {}
        srv._mux_tracks(self.RD, None, tempfile.mktemp(suffix=".mp4"), info)
        self.assertEqual(info["variant"], "reuse")
        self.assertEqual(len(self.cmds), 1)
        self.assertNotIn("-http_persistent", self.cmds[0])

    def test_a_fast_reuse_failure_falls_back_once_to_the_old_options(self):
        self._runs(False, True)
        info = {}
        srv._mux_tracks(self.RD, "https://v.redd.it/abc123/HLS_AUDIO.m3u8", tempfile.mktemp(suffix=".mp4"), info)
        self.assertEqual(info["variant"], "fallback")
        self.assertEqual(len(self.cmds), 2)
        self.assertNotIn("-http_persistent", self.cmds[0])
        self.assertEqual(self.cmds[1].count("-http_persistent"), 2, "both inputs back on the old options")

    def test_a_double_failure_raises_and_a_slow_failure_is_not_retried(self):
        self._runs(False, False)
        with self.assertRaises(srv.subprocess.CalledProcessError):
            srv._mux_tracks(self.RD, None, tempfile.mktemp(suffix=".mp4"), {})
        self.assertEqual(len(self.cmds), 2)
        self.cmds.clear()
        self._runs(False, True)
        real = srv.REUSE_FALLBACK_WITHIN_S
        srv.REUSE_FALLBACK_WITHIN_S = -1
        try:
            with self.assertRaises(srv.subprocess.CalledProcessError):
                srv._mux_tracks(self.RD, None, tempfile.mktemp(suffix=".mp4"), {})
        finally:
            srv.REUSE_FALLBACK_WITHIN_S = real
        self.assertEqual(len(self.cmds), 1, "a run that failed slowly is not run a second time")

    def test_a_non_reddit_host_runs_once_with_the_old_options(self):
        self._runs(True)
        info = {}
        srv._mux_tracks("https://video.bsky.app/x/playlist.m3u8", None, tempfile.mktemp(suffix=".mp4"), info)
        self.assertEqual((info["variant"], len(self.cmds)), ("default", 1))
        self.assertIn("-http_persistent", self.cmds[0])

    def test_a_successful_mux_carries_its_timing_headers(self):
        real_verdict = srv._mux_result_verdict
        srv._mux_result_verdict = lambda path: "complete"
        self._runs(True)
        try:
            status, headers, _ = _drive_post({"video": self.RD})
        finally:
            srv._mux_result_verdict = real_verdict
        self.assertEqual(status, 200)
        h = {k.lower(): v for k, v in headers.items()} if isinstance(headers, dict) else {k.lower(): v for k, v in headers}
        self.assertEqual(h.get("x-mux-variant"), "reuse")
        self.assertTrue(h.get("x-mux-run-ms", "").isdigit())
        self.assertTrue(h.get("x-mux-uptime-s", "").isdigit())


# Lines as yt-dlp 2026.12.12 printed them on 2026-12-26, run from a home line with this file's own argv (a merge's from
# its source). The id is made up, and so are the seconds each comes at.
YT_LINES = [
    (0.4, b"[youtube] Extracting URL: https://www.youtube.com/watch?v=SECRETIDxyz"),
    (0.4, b"[youtube] SECRETIDxyz: Downloading webpage"),
    (1.6, b"[youtube] SECRETIDxyz: Downloading web embedded player API JSON"),
    (2.6, b"[youtube] [jsc:deno] Solving JS challenges using deno"),
    (4.1, b"[youtube] SECRETIDxyz: Downloading m3u8 information"),
    (4.5, b"[info] SECRETIDxyz: Downloading 1 format(s): 134+140"),
    (4.5, b"Deleting existing file /tmp/x.mp4"),
    (4.5, b"[download] Sleeping 14.00 seconds as required by the site..."),
    (18.9, b"[download] Destination: /tmp/x.f134.mp4"),
    (20.5, b"[download] Download completed"),
    (20.6, b"[Merger] Merging formats into \"/tmp/x.mp4\""),
]


class PhaseClock(unittest.TestCase):
    """WHERE A YOUTUBE MUX'S TIME GOES (2026-12-26): sorted by what yt-dlp prints, and never at the mux's expense."""

    def setUp(self):
        self._saved = (srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET, srv.time.monotonic, srv.os.pipe,
                       srv.threading.Thread, srv._cpu_times, srv._probe_cpu_us, srv._probe_disk_us, srv._cpu_limit,
                       srv.os.environ.get("CLOUDFLARE_LOCATION"), srv._MuxReport.header, srv.os.pread)
        self.takes = 0
        srv.RESOLVER_SECRET = None
        srv.socket.getaddrinfo = lambda host, port, **kw: [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", port))
        ]

    def tearDown(self):
        (srv.subprocess.run, srv.socket.getaddrinfo, srv.RESOLVER_SECRET, srv.time.monotonic, srv.os.pipe,
         srv.threading.Thread, srv._cpu_times, srv._probe_cpu_us, srv._probe_disk_us, srv._cpu_limit,
         place, srv._MuxReport.header, srv.os.pread) = self._saved
        os.environ.pop("CLOUDFLARE_LOCATION", None)
        if place is not None:
            os.environ["CLOUDFLARE_LOCATION"] = place

    def _sort(self, lines, end):
        at = [100.0]
        srv.time.monotonic = lambda: at[0]
        clock = srv._PhaseClock()
        for t, line in lines:
            at[0] = 100.0 + t
            clock.line(line)
        at[0] = 100.0 + end
        clock.stop()
        return {k: round(v) for k, v in clock.ms.items()}

    def _writes(self, data=None, printed=b"", fail=None):
        """yt-dlp stood in for: writes `data`, prints `printed` to whatever stdout it was given, and may fail."""
        def run(cmd, **kw):
            self.cmd, self.kw = cmd, kw
            if printed and isinstance(kw.get("stdout"), int) and kw["stdout"] >= 0:
                os.write(kw["stdout"], printed)
            time.sleep(self.takes)
            if fail is not None:
                raise srv.subprocess.CalledProcessError(1, cmd, stderr=fail)
            with open(cmd[cmd.index("-o") + 1], "wb") as f:
                f.write(WHOLE if data is None else data)
            return type("R", (), {"returncode": 0, "stdout": b""})()
        srv.subprocess.run = run

    def test_every_second_lands_in_one_phase_and_the_sites_wait_in_its_own(self):
        got = self._sort(YT_LINES, 21.0)
        self.assertEqual(got, {"start": 400, "api": 2600, "js": 1500, "wait": 14000, "dl": 2100, "join": 400})
        self.assertEqual(sum(got.values()), 21000)

    def test_a_connection_that_hangs_after_the_wait_is_the_downloads_and_not_the_waits(self):
        """Nothing is printed when the sleep ends, so the length it announced is what separates the two."""
        lines = [(t if t < 18 else t + 10, line) for t, line in YT_LINES]
        self.assertEqual({k: v for k, v in self._sort(lines, 31.0).items() if k in ("wait", "dl")}, {"wait": 14000, "dl": 12100})

    def test_with_no_wait_the_connection_is_still_the_downloads(self):
        lines = [(t, line) for t, line in YT_LINES if b"Sleeping" not in line]
        got = self._sort(lines, 21.0)
        self.assertEqual((got["api"], got["wait"], got["dl"]), (2600, 0, 16100))

    def test_a_run_that_ends_inside_the_wait_is_not_given_the_rest_of_it(self):
        self.assertEqual(self._sort(YT_LINES[:8], 9.5)["wait"], 5000)

    def test_a_run_that_prints_nothing_is_all_start(self):
        self.assertEqual(self._sort([], 3.0)["start"], 3000)

    def test_only_youtube_changes_its_argv_and_only_by_the_one_word(self):
        """`--quiet` would print none of the lines. The other platforms keep the call they always had."""
        self._writes()
        srv._mux_page(PAGE, OUT, None)
        plain, kw = self.cmd, self.kw
        self.assertEqual(kw["stdout"], subprocess.DEVNULL)
        srv._mux_page(PAGE, OUT, None, srv._PhaseClock())
        self.assertEqual([a if a != "--no-progress" else "--quiet" for a in self.cmd], plain)
        self.assertIn("--no-progress", self.cmd)
        self.assertEqual({k: v for k, v in self.kw.items() if k != "stdout"}, {k: v for k, v in kw.items() if k != "stdout"})
        for page, clocked in ((PAGE, True), ("https://youtu.be/abc123", True), ("https://m.youtube.com/watch?v=a", True),
                              ("https://www.facebook.com/x", False), ("https://notyoutube.com/x", False),
                              ("https://x.example/?u=www.youtube.com", False)):
            _, headers, _ = _drive_post({"page": page})
            self.assertEqual(("--no-progress" in self.cmd, "x-mux-phases" in headers), (clocked, clocked), page)

    def test_the_header_is_numbers_and_one_location_and_nothing_yt_dlp_said(self):
        os.environ["CLOUDFLARE_LOCATION"] = "EWR14"
        self.takes = 0.2
        self._writes(printed=b"".join(line + b"\n" for _, line in YT_LINES))
        status, headers, body = _drive_post({"page": PAGE})
        self.assertEqual((status, body), (200, WHOLE))
        said = headers["x-mux-phases"]
        self.assertRegex(said, r"^loc=ewr14(;[a-z]+=-?\d+)+$")
        got = dict(p.split("=") for p in said.split(";"))
        self.assertEqual(int(got["bytes"]), len(WHOLE))
        self.assertEqual(got["peers"], "1")
        self.assertEqual((got["run"], got["up"]), (headers["x-mux-run-ms"], headers["x-mux-uptime-s"]))
        self.assertAlmostEqual(sum(int(got[k]) for k in srv._PHASES), int(got["run"]), delta=100, msg="to the end of the run")
        self.assertNotIn("SECRET", said)
        for place in ("", "New York", "ewr14;x=1", "https://x"):
            os.environ["CLOUDFLARE_LOCATION"] = place
            self.assertTrue(_drive_post({"page": PAGE})[1]["x-mux-phases"].startswith("loc=none;run="), place)

    def test_a_failure_carries_it_in_a_header_and_its_body_is_what_it_was(self):
        """The Worker cuts the body at 512 characters before it parses it, and reads the bot check out of it."""
        self._writes(fail=b"ERROR: [youtube] x: Sign in to confirm you're not a bot. " + b"y" * 400)
        status, headers, body = _drive_post({"page": PAGE})
        self.assertEqual((status, set(json.loads(body))), (502, {"error", "detail", "run_ms", "uptime_s", "variant"}))
        self.assertLess(len(body), 512)
        self.assertIn(";api=", headers["x-mux-phases"])

    def test_whatever_is_printed_the_mux_is_the_same(self):
        """Output that is not lines, not text, or more than a pipe holds, and a clock that raises at every one of them."""
        def raises(_line):
            raise RuntimeError("clock")
        code = ("import os, time\n"
                "for c in (b'\\n' * 5000, b'[download] Sleeping 99999999 seconds\\n', b'[info]\\n', b'\\xff\\xfe\\0' * 200000):\n"
                "    os.write(1, c); time.sleep(0.05)")
        for on_line in (srv._PhaseClock().line, raises):
            started = time.perf_counter()
            with srv._Screen(on_line) as out:
                done = subprocess.run([sys.executable, "-c", code], stdout=out, timeout=20)
            self.assertEqual(done.returncode, 0)
            self.assertLess(time.perf_counter() - started, 10)

    def test_every_line_is_seen_before_the_screen_closes(self):
        seen = []
        def slowly(line):
            time.sleep(0.05)
            seen.append(line)
        code = "import os, time\nos.write(1, b'one\\ntw'); time.sleep(0.2); os.write(1, b'o\\nthree\\nfour')"
        with srv._Screen(slowly) as out:
            subprocess.run([sys.executable, "-c", code], stdout=out, timeout=20)
        self.assertEqual(seen, [b"one", b"two", b"three"], "one that arrives in two pieces is one line")
        with self.assertRaises(OSError, msg="and this side's end is closed, or every mux would leave one open"):
            os.fstat(out)

    def test_a_line_that_never_ends_is_not_kept(self):
        sizes = []
        with srv._Screen(lambda line: sizes.append(len(line))) as out:
            subprocess.run([sys.executable, "-c", "import os\nos.write(1, b'x' * 3000000 + b'\\n')"], stdout=out, timeout=20)
        self.assertEqual(len(sizes), 1)
        self.assertLess(sizes[0], 100_000)

    def test_a_child_still_holding_the_pipe_does_not_hold_the_answer(self):
        """A mux killed at its wall can leave an ffmpeg or a Deno behind with the same stdout."""
        with srv._Screen(lambda line: None) as out:
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], stdout=out)
            started = time.perf_counter()
        try:
            self.assertLess(time.perf_counter() - started, 2)
        finally:
            child.kill()
            child.wait()

    def test_no_pipe_and_no_thread_mean_the_mux_runs_as_it_did(self):
        def no(*a, **kw):
            raise OSError("too many open files")
        def no_thread(*a, **kw):
            raise RuntimeError("can't start new thread")
        real_pipe, made = srv.os.pipe, []
        for name in ("pipe", "thread"):
            srv.os.pipe = no if name == "pipe" else lambda: made.append(real_pipe()) or made[-1]
            srv.threading.Thread = no_thread if name == "thread" else self._saved[5]
            self._writes()
            status, _, body = _drive_post({"page": PAGE})
            self.assertEqual((status, body, self.kw["stdout"]), (200, WHOLE, subprocess.DEVNULL), name)
        for fd in made[0]:
            with self.assertRaises(OSError):
                os.fstat(fd)

    def test_a_report_that_cannot_be_made_or_written_is_no_header_and_the_same_file(self):
        def broken(*a, **kw):
            raise ValueError("no")
        self._writes()
        srv._cpu_times = srv._probe_cpu_us = srv._probe_disk_us = srv._cpu_limit = broken
        status, headers, body = _drive_post({"page": PAGE})
        self.assertEqual((status, body), (200, WHOLE))
        got = dict(p.split("=") for p in headers["x-mux-phases"].split(";"))
        self.assertEqual(set(got), {"loc", "run", "up", *srv._PHASES, "bytes", "peers"}, "what could not be had is left out")
        srv._PhaseClock, real = broken, srv._PhaseClock
        try:
            status, headers, body = _drive_post({"page": PAGE})
        finally:
            srv._PhaseClock = real
        self.assertEqual((status, body, "x-mux-phases" in headers), (200, WHOLE, False))

    def test_the_machines_numbers_are_what_they_moved_by_during_the_run(self):
        readings = iter([{"busy": 1000, "iowait": 50, "steal": 7, "throttled": 3}, {"busy": 7900, "iowait": 170, "steal": 37, "throttled": 1203}])
        srv._cpu_times = lambda: next(readings)
        self._writes()
        got = dict(p.split("=") for p in _drive_post({"page": PAGE})[1]["x-mux-phases"].split(";"))
        self.assertEqual([got[k] for k in ("busy", "iowait", "steal", "throttled")], ["6900", "120", "30", "1200"])

    def test_the_disk_read_stops_when_the_disk_is_slow(self):
        reads, me, pread = [], threading.get_ident(), srv.os.pread
        def slow(fd, n, at):
            # THIS TEST'S READS ONLY. A test that posts a mux leaves its disk read going in a thread of its own.
            if threading.get_ident() != me:
                return pread(fd, n, at)
            reads.append(at)
            time.sleep(0.012)
            return b"x" * n
        srv.os.pread = slow
        real, srv.shutil.which = srv.shutil.which, lambda name: sys.executable
        try:
            per_mb = srv._probe_disk_us()
        finally:
            srv.shutil.which = real
        self.assertLessEqual(len(reads), 3)
        self.assertGreater(per_mb, 150_000, "and says so per MB, not for what it got through")

    def test_the_disk_read_is_of_the_images_own_file(self):
        """`deno` on the PATH is a script of a few lines, and the program it makes was written here and is still in memory."""
        with tempfile.NamedTemporaryFile() as part:
            part.write(bytes(3 << 20))
            part.flush()
            opened, real, found = [], srv.os.open, srv.glob.glob
            srv.os.open = lambda path, *a, **kw: opened.append(path) or real(path, *a, **kw)
            srv.glob.glob = lambda pattern: [part.name] if pattern == "/usr/local/lib/deno/part.*" else []
            try:
                self.assertGreater(srv._probe_disk_us(), 0)
            finally:
                srv.os.open, srv.glob.glob = real, found
        self.assertEqual(opened, [part.name])

    def test_a_disk_that_does_not_answer_holds_nobody_up(self):
        """Seen on Cloudflare: 0.6 s for one 64 KB read. The mux starts and answers without it."""
        let_go = threading.Event()
        srv._probe_disk_us = lambda: let_go.wait(20) and 1
        self._writes()
        started = time.perf_counter()
        status, headers, body = _drive_post({"page": PAGE})
        took = time.perf_counter() - started
        let_go.set()
        self.assertEqual((status, body), (200, WHOLE))
        self.assertLess(took, 5)
        self.assertNotIn("disk=", headers["x-mux-phases"])
        self.assertIn(";cpu=", headers["x-mux-phases"])

    def test_muxes_that_overlap_count_each_other_and_leave_as_themselves(self):
        a, b = srv._enter_peer(), srv._enter_peer()
        srv._leave_peer(b)
        c = srv._enter_peer()
        srv._leave_peer(a)
        d = srv._enter_peer()
        self.assertEqual([p.most for p in (a, b, c, d)], [2, 2, 2, 2])
        srv._leave_peer(c)
        srv._leave_peer(d)
        self.assertEqual(srv._peers, [])
        # A metadata call and the client probe are a yt-dlp on the same CPU, so they are seen, and are gone after.
        real, seen = (srv._meta_page, srv._probe_clients), []
        def works(*a):
            seen.append(srv._enter_peer().most)
            srv._leave_peer(srv._peers[-1])
            return {}
        def fails(*a):
            works()
            raise srv.subprocess.CalledProcessError(1, "yt-dlp")
        srv._meta_page = srv._probe_clients = works
        try:
            statuses = [_drive_post({"page": PAGE, "meta": True})[0], _drive_post({"probe": True})[0]]
            srv._meta_page = fails
            statuses.append(_drive_post({"page": PAGE, "meta": True})[0])
        finally:
            srv._meta_page, srv._probe_clients = real
        self.assertEqual((statuses, seen, srv._peers), ([200, 200, 502], [2, 2, 2], []))
        # Every way out of the handler gives its place back, another platform's included.
        for body in ({"page": PAGE}, {"video": "https://cdn.example/v.mp4"}, {"nothing": 1}):
            self._writes(fail=b"ERROR: x")
            _drive_post(body)
            self.assertEqual(srv._peers, [], body)

    def test_clients_carries_the_marker_that_says_this_instance_keeps_the_clock(self):
        real = (srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls)
        srv._probe_one = lambda c: {"client": c, "gvs": "ok"}
        srv._probe_tiktok = srv._probe_hls = lambda: {}
        srv._hls_picky_known = True
        srv.subprocess.run = lambda cmd, **kw: type("R", (), {"stdout": b"", "returncode": 0})()
        try:
            self.assertEqual(srv._probe_clients().get("muxPhases"), "x-mux-phases")
        finally:
            srv._probe_one, srv._probe_tiktok, srv._hls_picky_known, srv._probe_hls = real


# The real server in a process of its own, as in the container, with nothing real behind it: names resolve to a public
# address, and yt-dlp is a stand-in that takes `argv[2]` seconds and writes a whole file.
SERVER_CODE = r"""
import importlib.util, socket, sys, time
spec = importlib.util.spec_from_file_location("srv", sys.argv[1]); srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
srv.socket.getaddrinfo = lambda host, port, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
def run(cmd, **kw):
    if cmd[0] == "deno":
        return
    print("working", flush=True)
    time.sleep(float(sys.argv[2]))
    data = bytes.fromhex(sys.argv[3])
    open(cmd[cmd.index("-o") + 1], "wb").write(data + (8 + int(sys.argv[6])).to_bytes(4, "big") + b"free" + bytes(int(sys.argv[6])))
    return type("R", (), {"returncode": 0, "stdout": b""})()
srv.subprocess.run = run
srv.DRAIN_QUIET_S, srv.IDLE_EXIT_S = float(sys.argv[4]), float(sys.argv[5])
srv.Handler.timeout = 1
srv._serve()
"""


def _text(path):
    with contextlib.suppress(FileNotFoundError), open(path) as f:
        return f.read()


class Stopping(unittest.TestCase):
    """SIGTERM ENDS THE PROCESS ONCE NOTHING IS RUNNING (2026-12-26). It used to be ignored, so no container ever slept."""

    def setUp(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.proc = None

    def tearDown(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
        if self.proc:
            self.proc.wait()
            self.proc.stdout.close()

    def _start(self, takes=0.0, quiet=srv.DRAIN_QUIET_S, idle=0, extra=0):
        args = [str(takes), WHOLE.hex(), str(quiet), str(idle), str(extra)]
        self.proc = subprocess.Popen([sys.executable, "-c", SERVER_CODE, srv.__file__, *args],
                                     stdout=subprocess.PIPE, env={**os.environ, "PORT": str(self.port)})
        self._until_it_answers()

    def _until_it_answers(self):
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=5).read()
                return
            except OSError:
                time.sleep(0.05)
        self.fail("the server did not start")

    def _mux(self, got):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/resolve", method="POST", data=json.dumps({"page": PAGE}).encode())
        with urllib.request.urlopen(req, timeout=20) as r:
            got.append((r.status, r.read()))

    def test_it_has_deno_put_together_as_it_starts_and_answers_meanwhile(self):
        with tempfile.TemporaryDirectory() as folder:
            log, go = os.path.join(folder, "log"), os.path.join(folder, "go")
            with open(os.path.join(folder, "deno"), "w") as f:
                f.write(f'#!/bin/sh\necho "$@" >> "{log}"\nfor i in $(seq 200); do [ -e "{go}" ] || sleep 0.05; done\necho made >> "{log}"\n')
            os.chmod(f.name, 0o755)
            env = {**os.environ, "PORT": str(self.port), "PATH": folder + ":" + os.environ["PATH"]}
            self.proc = subprocess.Popen([sys.executable, srv.__file__], stdout=subprocess.PIPE, env=env)
            self._until_it_answers()
            for said in ("--version\n", "--version\nmade\n"):
                deadline = time.monotonic() + 10
                while _text(log) != said and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertEqual(_text(log), said)
                with open(go, "w"):
                    pass

    def test_an_idle_server_leaves_with_a_clean_exit(self):
        self._start()
        started = time.monotonic()
        self.proc.terminate()
        self.assertEqual(self.proc.wait(10), 0)
        self.assertGreater(time.monotonic() - started, 1.5, "and not before its last bytes could be sent")

    def test_a_mux_that_is_running_is_finished_and_so_is_one_that_comes_meanwhile(self):
        self._start(takes=1.5, quiet=0.4)   # a mux says nothing for far longer than the quiet this waits for
        got, late = [], []
        first = threading.Thread(target=self._mux, args=(got,))
        first.start()
        self.assertEqual(self.proc.stdout.readline(), b"working\n")
        self.proc.terminate()
        self.proc.terminate()   # sleepAfter sends it again every five minutes
        time.sleep(0.5)
        self.assertIsNone(self.proc.poll())
        self._mux(late)
        first.join()
        whole = WHOLE + b"\0\0\0\x08free"
        self.assertEqual((got, late), ([(200, whole)], [(200, whole)]))
        self.assertEqual(self.proc.wait(10), 0, "and then it goes")

    def test_with_nothing_to_do_it_leaves_by_itself_and_not_while_it_works(self):
        """What makes a container sleep. The library's own timer cannot be relied on for it (see LEAVING in server.py)."""
        self._start(takes=1.6, idle=1)
        got = []
        self._mux(got)
        self.assertEqual(got[0][0], 200, "longer than the idle time, and finished")
        started = time.monotonic()
        self.assertEqual(self.proc.wait(10), 0)
        self.assertGreater(time.monotonic() - started, 0.7)

    def test_it_stays_up_when_nobody_set_a_time(self):
        self.assertEqual(srv.IDLE_EXIT_S, 0.0)
        self._start()
        time.sleep(1.5)
        self.assertIsNone(self.proc.poll())

    def test_a_reader_that_stops_reading_does_not_keep_it_up(self):
        self.assertEqual(srv.Handler.timeout, 120)   # the stand-in's is 1, to be done with this sooner
        self._start(quiet=0.2, extra=30_000_000)
        with socket.create_connection(("127.0.0.1", self.port)) as s:
            body = json.dumps({"page": PAGE}).encode()
            s.sendall(b"POST /resolve HTTP/1.1\r\nhost: x\r\ncontent-length: %d\r\n\r\n" % len(body) + body)
            self.assertIn(b"200", s.recv(64))
            self.proc.terminate()
            self.assertEqual(self.proc.wait(15), 0)

    def test_a_reader_that_reads_on_too_late_gets_no_error_in_the_middle_of_the_video(self):
        self._start(extra=30_000_000)
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as s:
            body = json.dumps({"page": PAGE}).encode()
            s.sendall(b"POST /resolve HTTP/1.1\r\nhost: x\r\ncontent-length: %d\r\n\r\n" % len(body) + body)
            got = s.recv(64)
            time.sleep(1.5)   # the write gives up after 1
            while True:
                try:
                    chunk = s.recv(1 << 20)
                except ConnectionResetError:
                    break
                if not chunk:
                    break
                got += chunk
        self.assertIn(b" 200 ", got)
        self.assertLess(len(got), 30_000_000, "it was cut")
        self.assertNotIn(b'"error"', got)

    def test_a_second_request_on_the_connection_still_gets_its_error(self):
        self._start()
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(c.close)
        c.connect()
        sock = c.sock
        for path, status in (("/health", 200), ("/nope", 404)):
            c.request("GET", path)
            with c.getresponse() as answer:
                # To its end: the body can come after the headers, and a late one would be read as the next answer.
                answer.read()
            self.assertEqual(answer.status, status)
            self.assertIs(c.sock, sock, "the same connection")

    def test_quiet_is_counted_from_the_last_work_and_not_from_the_signal(self):
        work, done = srv._Work(), []
        def one(after, takes):
            time.sleep(after)
            with work:
                time.sleep(takes)
        started = time.monotonic()
        threads = [threading.Thread(target=one, args=a) for a in ((0, 0.3), (0.5, 0.2))]
        waiting = threading.Thread(target=lambda: (work.wait_quiet(0.4), done.append(time.monotonic() - started)))
        for t in (*threads, waiting):
            t.start()
        for t in (*threads, waiting):
            t.join(10)
        self.assertGreater(done[0], 1.0)
        self.assertLess(done[0], 3.0)


if __name__ == "__main__":
    unittest.main()
