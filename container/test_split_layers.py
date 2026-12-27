"""What the image's layers are made of: container/split_layers.py, and deno.sh. Offline, on a folder of its own.

    python3 -m unittest discover -s container -p 'test_*.py'
"""
import importlib.util
import os
import random
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("split_layers", os.path.join(HERE, "split_layers.py"))
sl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sl)


class Split(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = os.path.join(folder.name, "root")
        self.out = os.path.join(self.root, "layers")
        os.mkdir(self.root)

    def _write(self, name, body=b"x", mode=0o644):
        path = os.path.join(self.root, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(body)
        os.chmod(path, mode)
        os.utime(path, ns=(1_600_000_000_123_456_789, 1_600_000_000_123_456_789))
        return path

    def _got(self):
        """{path: (layer, stat)} of every file and link that was placed."""
        got = {}
        for layer in os.listdir(self.out):
            top = os.path.join(self.out, layer)
            for folder, folders, files in os.walk(top):
                for name in files + [d for d in folders if os.path.islink(os.path.join(folder, d))]:
                    path = os.path.join(folder, name)
                    self.assertNotIn(os.path.relpath(path, top), got, "in two layers")
                    got[os.path.relpath(path, top)] = (layer, os.lstat(path))
        return got

    def test_what_is_new_or_changed_is_there_once_and_the_rest_is_not(self):
        for name in ("lib/old.so", "etc/changed", "etc/chmodded"):
            self._write(name)
        before = sl.look(self.root)
        self._write("etc/changed", b"longer")
        os.chmod(os.path.join(self.root, "etc/chmodded"), 0o600)
        self._write("lib/new.so", b"n" * 1000)
        sl.split(self.root, before, self.out, 3)
        self.assertEqual(set(self._got()), {"etc/changed", "etc/chmodded", "lib/new.so"})

    def test_a_file_keeps_its_mode_its_time_and_its_links_target(self):
        """The time matters: Python compiles a module again when its .pyc names another one."""
        before = sl.look(self.root)
        self._write("bin/tool", b"t", 0o4755)
        os.symlink("tool", os.path.join(self.root, "bin/alias"))
        os.symlink("bin", os.path.join(self.root, "sbin"))
        os.symlink("nowhere", os.path.join(self.root, "bin/dangling"))
        sl.split(self.root, before, self.out, 2)
        got = self._got()
        self.assertEqual(set(got), {"bin/tool", "bin/alias", "bin/dangling", "sbin"})
        tool = got["bin/tool"][1]
        self.assertEqual((stat.S_IMODE(tool.st_mode), tool.st_mtime_ns), (0o4755, 1_600_000_000_123_456_789))
        self.assertEqual(os.readlink(os.path.join(self.out, got["sbin"][0], "sbin")), "bin")

    def test_an_empty_folder_and_a_folders_mode_come_along(self):
        before = sl.look(self.root)
        os.makedirs(os.path.join(self.root, "var/empty"))
        os.chmod(os.path.join(self.root, "var/empty"), 0o700)
        os.mkdir(os.path.join(self.root, "shared"))
        self._write("shared/file")
        os.chmod(os.path.join(self.root, "shared"), 0o2775)
        sl.split(self.root, before, self.out, 2)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.out, "1/var/empty")).st_mode), 0o700)
        layer = self._got()["shared/file"][0]
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.out, layer, "shared")).st_mode), 0o2775)

    def test_the_layers_come_out_even_by_what_they_are_compressed(self):
        rnd = random.Random(1)
        before = sl.look(self.root)
        self._write("zeros", bytes(9_000_000))   # the largest file, and next to nothing in a layer
        for i in range(60):
            self._write(f"lib/{i}", rnd.randbytes(rnd.randrange(1000, 200_000)))
        sizes = sl.split(self.root, before, self.out, 4)
        self.assertLess(max(sizes) - min(sizes), 0.1 * max(sizes))
        self.assertLess(sum(sizes), 9_000_000)

    def test_a_layer_over_the_limit_stops_the_build_and_names_the_file(self):
        before = sl.look(self.root)
        self._write("lib/small", random.Random(1).randbytes(50_000))
        self._write("lib/libBig.so", random.Random(2).randbytes(200_000))
        limit, sl.LIMIT = sl.LIMIT, 150_000
        self.addCleanup(setattr, sl, "LIMIT", limit)
        with self.assertRaises(SystemExit) as stopped:
            sl.split(self.root, before, self.out, 2)
        self.assertIn(os.path.join(self.root, "lib/libBig.so") + ", 0.2 MB", str(stopped.exception))
        self.assertLess(limit * 0.65e-6, 20, "seconds of the 30 that Docker waits")
        sl.LIMIT = 250_000
        sl.split(self.root, before, self.out, 2)
        self.assertEqual(set(self._got()), {"lib/small", "lib/libBig.so"})

    def test_the_dockerfile_copies_every_folder_it_asks_for(self):
        """One COPY line short, and a twelfth of ffmpeg, Deno and yt-dlp is missing from an image that builds and starts."""
        with open(os.path.join(HERE, "Dockerfile")) as f:
            text = f.read()
        count = re.search(r"^RUN python -B /split_layers.py after \S+ /layers (\d+)$", text, re.M)
        copied = re.findall(r"^COPY --from=build /layers/(\d+)/ /$", text, re.M)
        self.assertEqual(copied, [str(i) for i in range(1, int(count.group(1)) + 1)])


@unittest.skipUnless(shutil.which("flock"), "the image has flock")
class DenoInParts(unittest.TestCase):
    """deno.sh, on a stand-in for Deno: what it says is its own input and arguments, and it ends with 7."""
    PROGRAM = b"#!/bin/sh\ncat\necho \"$@\"\n" + b"#" * 3_000_000 + b"\nexit 7\n"

    def setUp(self):
        top = tempfile.TemporaryDirectory()
        self.addCleanup(top.cleanup)
        self.parts, self.temp, self.bin = (os.path.join(top.name, d) for d in ("parts", "temp", "bin"))
        for folder in (self.parts, self.temp, self.bin):
            os.mkdir(folder)
        for i, name in enumerate(("part.aa", "part.ab", "part.ac")):
            with open(os.path.join(self.parts, name), "wb") as f:
                f.write(self.PROGRAM[i * 1_100_000:(i + 1) * 1_100_000])
        with open(os.path.join(HERE, "deno.sh")) as f:
            self.script = f.read().replace("/usr/local/lib/deno", self.parts)
        self.own = os.path.join(self.temp, f"deno-{os.getuid()}")

    def _instead(self, name, body):
        path = os.path.join(self.bin, name)
        with open(path, "w") as f:
            f.write("#!/bin/sh\n" + body)
        os.chmod(path, 0o755)

    def _calls(self, count=1, scripts=None):
        env = {**os.environ, "TMPDIR": self.temp, "PATH": self.bin + ":" + os.environ["PATH"]}
        calls = [subprocess.Popen(["sh", "-c", script, "deno", "run", "a b"], env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE) for script in scripts or [self.script] * count]
        return [(*c.communicate(b"in\n", 20), c.returncode) for c in calls]

    RAN = (b"in\nrun a b\n", b"", 7)

    def _whole(self, path):
        with open(path, "rb") as f:
            self.assertEqual(f.read(), self.PROGRAM)

    def test_first_calls_at_the_same_time_all_run_the_whole_program_and_one_of_them_makes_it(self):
        with open(os.path.join(self.parts, "new"), "wb") as f:
            f.write(b"what a killed one left")
        self._instead("chmod", f'echo made >> "{self.temp}/log"\nsleep 0.5\nexec {shutil.which("chmod")} "$@"\n')
        self.assertEqual(self._calls(16), [self.RAN] * 16)
        self._whole(os.path.join(self.parts, "deno"))
        with open(os.path.join(self.temp, "log")) as f:
            self.assertEqual(f.read(), "made\n")

    def test_where_the_image_cannot_be_written_to_it_goes_in_the_temp_folder(self):
        os.mkdir(os.path.join(self.parts, "new"))   # in the way of the file, also for root, whom no mode bit stops
        self.assertEqual(self._calls(8), [self.RAN] * 8)
        self._whole(os.path.join(self.own, "deno"))
        self.assertEqual((os.listdir(self.own), os.stat(self.own).st_mode & 0o777), (["deno"], 0o700))

    def test_a_temp_folder_that_outlives_the_image_does_not_keep_an_old_deno(self):
        """A volume on /tmp does. The next image can have the older file times: a rollback, or a build from the cache."""
        os.mkdir(os.path.join(self.parts, "new"))
        self.assertEqual(self._calls(), [self.RAN])
        for name in ("part.aa", "part.ab", "part.ac"):
            path = os.path.join(self.parts, name)
            with open(path, "wb") as f:
                f.write(b"#!/bin/sh\necho the other image\n" if name == "part.aa" else b"")
            os.utime(path, (1_700_000_000, 1_700_000_000))
        self.assertEqual(self._calls(8), [(b"the other image\n", b"", 0)] * 8)
        self.assertEqual(os.listdir(self.own), ["deno"])

    def test_two_containers_with_one_temp_folder_do_not_write_at_the_same_time(self):
        os.mkdir(os.path.join(self.parts, "new"))
        other = self.parts + "-of-another"
        shutil.copytree(self.parts, other)   # with its times
        self._instead("chmod", f'echo made >> "{self.temp}/log"\nsleep 0.5\nexec {shutil.which("chmod")} "$@"\n')
        self.assertEqual(self._calls(scripts=[self.script, self.script.replace(self.parts, other)] * 4), [self.RAN] * 8)
        with open(os.path.join(self.temp, "log")) as f:
            self.assertEqual(f.read(), "made\n")

    def _planted(self, path, says="not ours"):
        """A program that deno.sh would take for its own, by its bit and its time."""
        with open(path, "w") as f:
            f.write(f"#!/bin/sh\necho {says}\n")
        os.chmod(path, 0o755)
        os.utime(path, ns=(0, os.stat(os.path.join(self.parts, "part.aa")).st_mtime_ns))

    def test_a_link_someone_put_in_the_temp_folder_is_neither_run_nor_written_through(self):
        os.mkdir(os.path.join(self.parts, "new"))
        theirs = os.path.join(self.temp, "theirs")
        os.mkdir(theirs)
        self._planted(os.path.join(theirs, "deno"))
        os.symlink(theirs, self.own)
        [(out, err, code)] = self._calls()
        self.assertEqual((out, code, os.listdir(theirs)), (b"", 127, ["deno"]))
        self.assertIn(b"this user's own", err)
        os.unlink(self.own)
        os.mkdir(self.own, 0o700)
        os.symlink(os.path.join(theirs, "deno"), os.path.join(self.own, "deno"))
        self.assertEqual(self._calls(), [self.RAN])
        self._whole(os.path.join(self.own, "deno"))
        with open(os.path.join(theirs, "deno")) as f:
            self.assertIn("not ours", f.read())

    @unittest.skipUnless(os.getuid() == 0, "only root can give a file away, as in the image")
    def test_what_belongs_to_another_user_in_the_temp_folder_is_not_run(self):
        os.mkdir(os.path.join(self.parts, "new"))
        os.mkdir(self.own, 0o700)
        self._planted(os.path.join(self.own, "deno"))
        self.assertEqual(self._calls(), [(b"not ours\n", b"", 0)], "it is only the owner that tells them apart")
        os.chown(os.path.join(self.own, "deno"), 1000, 1000)
        self.assertEqual(self._calls(), [self.RAN])
        os.chown(self.own, 1000, 1000)
        self.assertEqual([c[2] for c in self._calls()], [127])

    def test_with_nowhere_to_run_it_from_it_says_so_and_leaves_nothing_behind(self):
        """A noexec mount: the file is there, and its executable bit doesn't count."""
        self._instead("chmod", "exit 0\n")
        [(out, err, code)] = self._calls()
        self.assertEqual((out, code), (b"", 127))
        self.assertIn(b"--tmpfs /tmp:exec", err)
        self.assertEqual(sorted(os.listdir(self.parts)), ["part.aa", "part.ab", "part.ac"])
        self.assertEqual(os.listdir(self.own), [])

    def test_the_build_mends_a_checkout_from_windows(self):
        with open(os.path.join(HERE, "Dockerfile")) as f:
            mend = re.search(r"^RUN (sed .*/usr/local/bin/deno)$", f.read(), re.M).group(1)
        path = os.path.join(self.bin, "deno")
        with open(path, "w", newline="") as f:
            f.write(self.script.replace("\n", "\r\n"))
        os.chmod(path, 0o644)
        subprocess.run(["sh", "-c", mend.replace("/usr/local/bin/deno", path)], check=True)
        got = subprocess.run([path, "run", "a b"], input=b"in\n", capture_output=True, timeout=20)
        self.assertEqual((got.stdout, got.stderr, got.returncode), self.RAN)

    @unittest.skipUnless(shutil.which("git") and os.path.exists(os.path.join(HERE, "../.git")), "not a checkout")
    def test_git_gives_a_shell_script_the_line_ends_linux_wants(self):
        said = subprocess.run(["git", "-C", HERE, "check-attr", "text", "eol", "--", "deno.sh"], capture_output=True)
        self.assertEqual(said.stdout, b"deno.sh: text: set\ndeno.sh: eol: lf\n")


if __name__ == "__main__":
    unittest.main()
