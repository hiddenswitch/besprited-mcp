#!/usr/bin/env bash
set -euo pipefail
src=$(realpath "${1:?recursive Besprited checkout}")
work=$(realpath -m "${2:?writable build dir outside checkout}")
mkdir -p "$work/build/scratch"
docker build -t besprited-native-builder -f packaging/native.Dockerfile packaging
docker run --rm -v "$src:/src:ro" -v "$work:/work" -w /work \
  -e CMAKE_BUILD_PARALLEL_LEVEL="${JOBS:-4}" besprited-native-builder sh -ec '
    cmake -S /src -B /work/native -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_CXX_FLAGS_RELEASE="-O1 -DNDEBUG" -DENABLE_TESTS=OFF -DWITH_DESKTOP_INTEGRATION=OFF
    cmake --build /work/native --target besprited-document-server'
if [[ -n "${3:-}" ]]; then
  packaging/runtime.sh "$src" "$work/native/bin" "$3" "$work/release"
  exit 0
fi
docker build -t besprited-web-builder "$src/emscripten"
if [ ! -d "$work/vcpkg" ]; then
  git clone https://github.com/microsoft/vcpkg "$work/vcpkg"
fi
git -C "$work/vcpkg" checkout 0dd40d9109fe8ba51ef830f351234549de3b6adc
docker run --rm -v "$src:/src:ro" -v "$work:/work" -e TMPDIR=/work/build/scratch \
  -e VCPKG_ROOT=/work/vcpkg -e BUILD_DIR=/work/build -e CMAKE_BUILD_PARALLEL_LEVEL="${JOBS:-4}" \
  besprited-web-builder sh -ec '/work/vcpkg/bootstrap-vcpkg.sh -disableMetrics && sh /src/emscripten/build.sh'
packaging/runtime.sh "$src" "$work/native/bin" "$work/build/web/bin" "$work/release"
