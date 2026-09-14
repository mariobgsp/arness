#!/bin/sh
# arness installer: fetches the latest single-binary release and installs it.
# Usage: curl -fsSL https://raw.githubusercontent.com/mariobgsp/arness/master/install.sh | sh
set -eu

REPO="mariobgsp/arness"
BIN_DIR="${ARNESS_BIN_DIR:-$HOME/.local/bin}"
INSTALL_DIR="${ARNESS_INSTALL_DIR:-$HOME/.local/share/arness}"

arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "linux-x64" ;;
    aarch64|arm64) echo "linux-arm64" ;;
    *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac
}

need() { command -v "$1" >/dev/null 2>&1 || { echo "arness: missing required tool: $1" >&2; exit 1; }; }
need curl
need tar

TRIPLE="$(arch)"
echo "arness: installing for $TRIPLE..."

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

if [ -n "${ARNESS_VERSION:-}" ]; then
  URL="https://github.com/$REPO/releases/download/$ARNESS_VERSION/arness-$TRIPLE.tar.gz"
else
  URL="https://github.com/$REPO/releases/latest/download/arness-$TRIPLE.tar.gz"
fi

curl -fsSL "$URL" -o "$TMP/arness.tar.gz"
mkdir -p "$INSTALL_DIR" "$BIN_DIR"
tar -xzf "$TMP/arness.tar.gz" -C "$TMP"
# tarball layout: arness (binary) + assets/
cp "$TMP/arness" "$INSTALL_DIR/arness"
cp -r "$TMP/assets" "$INSTALL_DIR/assets"
chmod +x "$INSTALL_DIR/arness"
ln -sf "$INSTALL_DIR/arness" "$BIN_DIR/arness"

echo "arness: installed to $INSTALL_DIR/arness (linked from $BIN_DIR/arness)"
"$BIN_DIR/arness" --version
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "arness: note: $BIN_DIR is not on PATH — add it to run 'arness' from anywhere" ;;
esac
