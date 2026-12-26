#!/bin/sh
# Deno, which the image holds in parts, because in one piece it is a layer too large to push (split_layers.py). The first
# call puts it together, under a lock, since YouTube can have several yt-dlp at once. Not done at the container's start:
# it reads about 100 MB, and only YouTube needs Deno.
[ -x /opt/deno/deno ] || flock /opt/deno sh -c '
  [ -x /opt/deno/deno ] || { cat /opt/deno/part.* > /opt/deno/new && chmod +x /opt/deno/new && mv /opt/deno/new /opt/deno/deno; }'
exec /opt/deno/deno "$@"
