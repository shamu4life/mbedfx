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

    def test_the_dockerfile_copies_every_folder_it_asks_for(self):
        """One COPY line short, and a twelfth of ffmpeg, Deno and yt-dlp is missing from an image that builds and starts."""
        with open(os.path.join(HERE, "Dockerfile")) as f:
            text = f.read()
        count = re.search(r"^RUN python -B /split_layers.py after \S+ /layers (\d+)$", text, re.M)
        copied = re.findall(r"^COPY --from=build /layers/(\d+)/ /$", text, re.M)
        self.assertEqual(copied, [str(i) for i in range(1, int(count.group(1)) + 1)])


@unittest.skipUnless(shutil.which("flock"), "the image has flock")
class DenoInParts(unittest.TestCase):
    def test_first_calls_at_the_same_time_all_run_the_whole_program(self):
        with tempfile.TemporaryDirectory() as folder:
            program = b"#!/bin/sh\ncat\necho \"$@\"\n" + b"#" * 3_000_000 + b"\nexit 7\n"
            for i, name in enumerate(("part.aa", "part.ab", "part.ac")):
                with open(os.path.join(folder, name), "wb") as f:
                    f.write(program[i * 1_100_000:(i + 1) * 1_100_000])
            with open(os.path.join(HERE, "deno.sh")) as f:
                script = f.read().replace("/opt/deno", folder)
            calls = [subprocess.Popen(["sh", "-c", script, "deno", "run", "a b"], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(16)]
            got = [(c.communicate(b"in\n", 20), c.returncode) for c in calls]
            self.assertEqual(got, [((b"in\nrun a b\n", b""), 7)] * 16)
            with open(os.path.join(folder, "deno"), "rb") as f:
                self.assertEqual(f.read(), program)


if __name__ == "__main__":
    unittest.main()
