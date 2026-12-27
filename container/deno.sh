#!/bin/sh
# Runs Deno. The image holds it in parts, because in one piece it is a layer too large to push (split_layers.py), and the
# first call puts them together: beside the parts or, where the image can't be written to (a read-only root, another
# user), in the temp folder. That first call is the server's own, as it starts (_make_deno).
parts=/usr/local/lib/deno
# The temp folder can be shared, and whoever comes first can put a program or a link at any name in it. So: a folder that
# only this user can write to, and nothing in the temp folder that is someone else's or a link.
temp=${TMPDIR:-/tmp}/deno-$(id -u)
safe() { [ "$1" = "$parts" ] || { [ -O "$1" ] && [ ! -L "$1" ]; }; }
made() {
  for at in "$parts" "$temp"; do
    # `-x` is never true on a noexec mount. The time says it is this image's: a volume on /tmp outlives the image.
    safe "$at" && { [ "$at" = "$parts" ] || safe "$at/deno"; } && [ -x "$at/deno" ] &&
      [ "$(stat -c %Y "$at/deno")" = "$(stat -c %Y "$parts/part.aa")" ] && return
  done
  return 1
}

made || for dir in "$parts" "$temp"; do
  mkdir -p -m 700 "$dir" && safe "$dir" || continue
  # One at a time, also of two containers with one /tmp, and whoever comes meanwhile waits for it.
  exec 9< "$dir" && flock 9 && made && break
  cat "$parts"/part.* > "$dir/new" && chmod +x "$dir/new" && [ -x "$dir/new" ] &&
    touch -r "$parts/part.aa" "$dir/new" &&
    mv "$dir/new" "$dir/deno" && break
  rm -f "$dir/new"
done 2> /dev/null
exec 9<&-
made && exec "$at/deno" "$@"
echo "deno: can't be put together in $parts or in $temp, which must be this user's own. Docker's tmpfs is noexec: --tmpfs /tmp:exec" >&2
exit 127
