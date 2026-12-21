#!/bin/sh
# Apply the pinned Python service to an unpacked runtime at image build time.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/server.lock"
dest=${1:?runtime directory}/server
stage=$(mktemp -d "$dest/.server.XXXXXX")
trap 'rm -rf "$stage"' EXIT
for file in documents.py managed.py telemetry.py lua_runner.py drawing.lua; do
    curl -fsSL --retry 3 --max-time 30 "https://raw.githubusercontent.com/hiddenswitch/forks-besprited/$SERVER_REVISION/server/$file" -o "$stage/$file"
done
(cd "$stage" && sha256sum -c "$here/server.sha256")
mv "$stage"/*.py "$stage"/drawing.lua "$dest/"
