#!/bin/sh
# Build the single-binary release tarballs (local equivalent of CI release).
# Usage: sh scripts/package.sh [version-suffix]   (e.g. sh scripts/package.sh v0.1.0)
set -eu
cd "$(dirname "$0")/.."

need() { command -v "$1" >/dev/null 2>&1 || { echo "package: missing $1" >&2; exit 1; }; }
need bun
need tar

rm -rf dist pkg-out
mkdir -p dist pkg-out

for spec in "bun-linux-x64:arness-linux-x64" "bun-linux-arm64:arness-linux-arm64"; do
  target="${spec%%:*}"
  asset="${spec##*:}"
  echo "package: $target..."
  bun build --compile --target="$target" ./src/main.ts --outfile "dist/$asset"
  mkdir -p "pkg-out/$asset"
  cp "dist/$asset" "pkg-out/$asset/arness"
  cp -r assets "pkg-out/$asset/assets"
  tar -czf "pkg-out/$asset.tar.gz" -C "pkg-out/$asset" arness assets
done

echo "package: done:"
ls -la pkg-out/
