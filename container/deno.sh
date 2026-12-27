#!/bin/sh
# Runs Deno. The image holds it in parts, because in one piece it is a layer too large to push (split_layers.py), and the
# first call puts them together: beside the parts or, where the image can't be written to (a read-only root, another
# user), in the temp folder. That first call is the server's own, as it starts (_make_deno).
parts=/usr/local/lib/deno
made() {
  for dir in "$parts" "${TMPDIR:-/tmp}/deno"; do
    # `-x` is never true on a noexec mount. The time says it is this image's: a volume on /tmp outlives the image.
    [ -x "$dir/deno" ] && [ "$(stat -c %Y "$dir/deno")" = "$(stat -c %Y "$parts/part.aa")" ] && return
  done
  return 1
}

made || {
  exec 9< "$parts" && flock 9   # one at a time, and whoever comes meanwhile waits for it
  made || for dir in "$parts" "${TMPDIR:-/tmp}/deno"; do
    mkdir -p "$dir" && cat "$parts"/part.* > "$dir/new" && chmod +x "$dir/new" && [ -x "$dir/new" ] &&
      touch -r "$parts/part.aa" "$dir/new" &&
      mv "$dir/new" "$dir/deno" && break
    rm -f "$dir/new"
  done 2> /dev/null
  exec 9<&-
}
made && exec "$dir/deno" "$@"
echo "deno: neither $parts nor ${TMPDIR:-/tmp} can hold a program to run. Docker's tmpfs is noexec: --tmpfs /tmp:exec" >&2
exit 127
