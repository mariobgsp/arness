#!/bin/sh
# Build the single-binary release archives (local equivalent of CI release).
# Usage: sh scripts/package.sh [version]  (default stamps 0.0.0-dev)
set -eu
cd "$(dirname "$0")/.."

STAMP="${1:-0.0.0-dev}"

need() { command -v "$1" >/dev/null 2>&1 || {
  echo "package: missing $1" >&2
  exit 1
}; }
need bun
need tar
command -v zip >/dev/null 2>&1 || {
  echo "package: missing zip (needed for the windows archives)" >&2
  exit 1
}

rm -rf dist pkg-out
mkdir -p dist pkg-out

# spec: bun-target:asset-name:archive-format
for spec in \
  "bun-linux-x64:arness-linux-x64:tar.gz" \
  "bun-linux-arm64:arness-linux-arm64:tar.gz" \
  "bun-darwin-x64:arness-darwin-x64:tar.gz" \
  "bun-darwin-arm64:arness-darwin-arm64:tar.gz" \
  "bun-windows-x64:arness-windows-x64:zip" \
  "bun-windows-arm64:arness-windows-arm64:zip"; do
  target="${spec%%:*}"
  rest="${spec#*:}"
  asset="${rest%%:*}"
  fmt="${rest##*:}"
  echo "package: $target..."
  if [ "$fmt" = "zip" ]; then
    out="dist/$asset.exe"
  else
    out="dist/$asset"
  fi
  bun build --compile --define "arnessVersion:'$STAMP'" --target="$target" ./src/main.ts --outfile "$out"
  mkdir -p "pkg-out/$asset"
  if [ "$fmt" = "zip" ]; then
    cp "$out" "pkg-out/$asset/arness.exe"
  else
    cp "$out" "pkg-out/$asset/arness"
  fi
  cp -r assets "pkg-out/$asset/assets"
  cp -r extensions "pkg-out/$asset/extensions"
  if [ "$fmt" = "zip" ]; then
    (cd "pkg-out/$asset" && zip -qr "../$asset.zip" arness.exe assets extensions)
  else
    tar -czf "pkg-out/$asset.tar.gz" -C "pkg-out/$asset" arness assets extensions
  fi
done

echo "package: done:"
ls -la pkg-out/
