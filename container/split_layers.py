#!/usr/bin/env python3
"""Sorts what the Dockerfile's build stage installed into folders of about equal size. Each becomes one image layer.

WHY (2026-12-26). Cloudflare's registry takes a layer's bytes at once and answers later, and on a slow day the wait grows
with the layer: about 0.65 s per compressed MB. Docker gives up after 30 s. With one RUN per tool the layers were 172 MB
(ffmpeg), 44 MB (Deno) and 32 MB (yt-dlp), and 12 of 14 pushes failed with `net/http: timeout awaiting response headers`.
Only the largest layer counts, not the sum. The base image brings one of 29.9 MB, which the registry has had each time.

    split_layers.py before LIST           write down every file there is
    split_layers.py after LIST OUT COUNT  put each new or changed one into OUT/1 .. OUT/COUNT

A file the build stage deleted from the base image is still in the image: a layer can't say that through a COPY.
"""
import json
import os
import shutil
import stat
import sys
import zlib

LIMIT = 28_000_000   # compressed: about 18 s of the 30


def look(root: str, skip: tuple = ()) -> dict:
    """Every path on root's own filesystem, with what tells a changed one from the one before."""
    seen, device = {}, os.lstat(root).st_dev
    for folder, folders, files in os.walk(root):
        for name in folders + files:
            path = os.path.join(folder, name)
            st = os.lstat(path)
            if st.st_dev != device or path in skip:   # /proc, and the hosts file that Docker puts over the image's
                if name in folders:
                    folders.remove(name)
                continue
            if stat.S_ISDIR(st.st_mode):
                seen[path] = [st.st_mode, st.st_uid, st.st_gid]
            else:
                seen[path] = [st.st_mode, st.st_uid, st.st_gid, st.st_size, st.st_mtime_ns]
    return seen


def packed_size(path: str) -> int:
    """How large a file is in a layer, which is gzip."""
    if os.path.islink(path):
        return 0
    size, gz = 0, zlib.compressobj(1)
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            size += len(gz.compress(chunk))
    return size + len(gz.flush())


def share_out(sizes: dict, count: int) -> list:
    """The largest file first, each to the folder that has least so far."""
    folders = [[0, []] for _ in range(count)]
    for path in sorted(sizes, key=lambda p: (-sizes[p], p)):
        least = min(folders, key=lambda f: f[0])
        least[0] += sizes[path]
        least[1].append(path)
    return folders


def place(path: str, root: str, out: str) -> None:
    """Copy one path to the same place under out, with every folder above it as it is under root."""
    parent = os.path.dirname(path)
    if parent != root and not os.path.isdir(os.path.join(out, os.path.relpath(parent, root))):
        place(parent, root, out)
    to = os.path.join(out, os.path.relpath(path, root))
    if os.path.isdir(path) and not os.path.islink(path):
        os.makedirs(to, exist_ok=True)
        shutil.copystat(path, to)
    else:
        shutil.copy2(path, to, follow_symlinks=False)
    st = os.lstat(path)
    os.chown(to, st.st_uid, st.st_gid, follow_symlinks=False)
    if not os.path.islink(path):
        os.chmod(to, stat.S_IMODE(st.st_mode))   # chown takes setuid away


def split(root: str, before: dict, out: str, count: int, skip: tuple = ()) -> list:
    new = [p for p, what in look(root, (*skip, out)).items() if before.get(p) != what]
    sizes = {p: packed_size(p) for p in new if os.path.islink(p) or not os.path.isdir(p)}
    folders = share_out(sizes, count)
    fullest, paths = max(folders)
    if fullest > LIMIT:
        raise SystemExit(f"A layer of {fullest / 1e6:.1f} MB compressed is over the limit of {LIMIT / 1e6:.0f}, and the push may "
                         f"fail. Its largest file is {paths[0]}, {sizes[paths[0]] / 1e6:.1f} MB. If that is nearly all of it, "
                         "leave the file out or cut it up, as the Dockerfile does with Deno. If not, use more layers.")
    folders[0][1][:0] = [p for p in new if os.path.isdir(p) and not os.path.islink(p)]   # an empty folder counts too
    for i, (_, paths) in enumerate(folders, 1):
        os.makedirs(os.path.join(out, str(i)))
        for path in paths:
            place(path, root, os.path.join(out, str(i)))
    return [size for size, _ in folders]


if __name__ == "__main__":
    if sys.argv[1] == "before":
        found = look("/")
        with open(sys.argv[2], "w") as f:
            json.dump(found, f)
    else:
        with open(sys.argv[2]) as f:
            found = json.load(f)
        for i, size in enumerate(split("/", found, sys.argv[3], int(sys.argv[4]), (sys.argv[2],)), 1):
            print(f"layer {i}: about {size / 1e6:.1f} MB compressed")
