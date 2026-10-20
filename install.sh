#!/bin/sh
# arness installer: fetches the latest single-binary release and installs it.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/mariobgsp/arness/master/install.sh | sh
# macOS and Linux only. Windows: irm .../install.ps1 | iex
set -eu

REPO="mariobgsp/arness"
BIN_DIR="${ARNESS_BIN_DIR:-$HOME/.local/bin}"
INSTALL_DIR="${ARNESS_INSTALL_DIR:-$HOME/.local/share/arness}"

os() {
  case "$(uname -s)" in
  Linux) echo "linux" ;;
  Darwin) echo "darwin" ;;
  MINGW* | MSYS* | CYGWIN*) echo "windows" ;;
  *)
    echo "unsupported OS: $(uname -s)" >&2
    exit 1
    ;;
  esac
}

arch() {
  case "$(uname -m)" in
  x86_64 | amd64) echo "x64" ;;
  aarch64 | arm64) echo "arm64" ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
  esac
}

need() { command -v "$1" >/dev/null 2>&1 || {
  echo "arness: missing required tool: $1" >&2
  exit 1
}; }

OS="$(os)"
TRIPLE="$OS-$(arch)"
echo "arness: installing for $TRIPLE..."

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

if [ -n "${ARNESS_VERSION:-}" ]; then
  URL="https://github.com/$REPO/releases/download/$ARNESS_VERSION/arness-$TRIPLE"
else
  URL="https://github.com/$REPO/releases/latest/download/arness-$TRIPLE"
fi

if [ "$OS" = "windows" ]; then
  need curl
  need unzip
  URL="$URL.zip"
  curl -fsSL "$URL" -o "$TMP/arness.zip"
  mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  unzip -q -o "$TMP/arness.zip" -d "$TMP"
  cp "$TMP/arness.exe" "$INSTALL_DIR/arness.exe"
  cp -r "$TMP/assets" "$INSTALL_DIR/assets"
  cp -r "$TMP/extensions" "$INSTALL_DIR/extensions"
  printf '@echo off\r\n"%%~dp0..\\share\\arness\\arness.exe" %%*\r\n' >"$BIN_DIR/arness.cmd"
  echo "arness: installed to $INSTALL_DIR/arness.exe (shim at $BIN_DIR/arness.cmd)"
  "$INSTALL_DIR/arness.exe" --version
else
  need curl
  need tar
  URL="$URL.tar.gz"
  curl -fsSL "$URL" -o "$TMP/arness.tar.gz"
  mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  tar -xzf "$TMP/arness.tar.gz" -C "$TMP"
  # tarball layout: arness (binary) + assets/ + extensions/
  cp "$TMP/arness" "$INSTALL_DIR/arness"
  cp -r "$TMP/assets" "$INSTALL_DIR/assets"
  cp -r "$TMP/extensions" "$INSTALL_DIR/extensions"
  chmod +x "$INSTALL_DIR/arness"
  ln -sf "$INSTALL_DIR/arness" "$BIN_DIR/arness"
  echo "arness: installed to $INSTALL_DIR/arness (linked from $BIN_DIR/arness)"
  "$BIN_DIR/arness" --version
fi
case ":$PATH:" in
*":$BIN_DIR:"*) ;;
*) echo "arness: note: $BIN_DIR is not on PATH — add it to run 'arness' from anywhere" ;;
esac
