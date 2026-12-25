#!/usr/bin/env bash
# Run with a clean recursive Besprited checkout and a matching native and web build.
set -euo pipefail
src=$(realpath "${1:?Besprited checkout}")
native=$(realpath "${2:?native bin directory}")
web=$(realpath "${3:?web bin directory}")
out=$(realpath -m "${4:?output directory}")
mkdir -p "$out"
rev=$(git -C "$src" rev-parse HEAD)
test -z "$(git -C "$src" status --porcelain --untracked-files=no)"
if git -C "$src" submodule status --recursive | grep -q '^[-+U]'; then
  echo "Check out the pinned submodules first" >&2
  exit 1
fi
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/runtime"/{bin,server,web}
cp "$src"/LICENSE.txt "$stage/runtime/"
cp "$src"/server/{documents.py,managed.py,recover.py,telemetry.py,lua_runner.py,drawing.lua,workshop.html,requirements.txt} "$stage/runtime/server/"
cp "$native"/besprited-document-server "$stage/runtime/bin/"
cp -R "$native/data" "$stage/runtime/bin/"
cp "$web"/besprited.{data,html,js,wasm} "$stage/runtime/web/"
echo "$rev" > "$stage/runtime/REVISION"
git -C "$src" archive --prefix=Besprited/ HEAD > "$stage/source.tar"
export stage
git -C "$src" submodule foreach --quiet --recursive '
  git archive --prefix="Besprited/$displaypath/" HEAD > "$stage/module.tar" &&
  tar --concatenate --file="$stage/source.tar" "$stage/module.tar"'
gzip -n -c "$stage/source.tar" > "$out/source.tar.gz"
case $(uname -m) in
  aarch64|arm64) arch=arm64 ;;
  x86_64) arch=amd64 ;;
  *) exit 1 ;;
esac
tar -C "$stage" -czf "$out/runtime-linux-$arch.tar.gz" runtime
(cd "$out"; sha256sum *.tar.gz > SHA256SUMS; cat SHA256SUMS)
