#!/bin/sh
# Installs the pinned govern for governRun on a Linux or macOS agent, and
# prints the executable's path as the last line.
#
# The archive runs only when three SHA-256 values agree: the one the library
# pins (GOVERN_SUM_<OS>_<ARCH>), the one the release's SHA256SUMS lists, and
# the downloaded bytes'. A verified archive is kept under GOVERN_HOME and
# checked against the pin again, then unpacked fresh, on every later run.
#
# Read from the environment, set by governRun:
#   GOVERN_PIN_VERSION, GOVERN_PIN_TAG, GOVERN_PIN_BASE
#   GOVERN_SUM_LINUX_X64, GOVERN_SUM_LINUX_ARM64, GOVERN_SUM_DARWIN_X64, GOVERN_SUM_DARWIN_ARM64
#   GOVERN_HOME  where archives are kept (the workspace's @tmp directory)
set -eu

die() { printf 'governRun: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "no govern archive for $(uname -s); use a Linux, macOS or Windows agent" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) die "no govern archive for $(uname -m)" ;;
esac
target="$os-$arch"
case "$target" in
  linux-x64) pinned="${GOVERN_SUM_LINUX_X64:-}" ;;
  linux-arm64) pinned="${GOVERN_SUM_LINUX_ARM64:-}" ;;
  darwin-x64) pinned="${GOVERN_SUM_DARWIN_X64:-}" ;;
  darwin-arm64) pinned="${GOVERN_SUM_DARWIN_ARM64:-}" ;;
esac
[ -n "$pinned" ] || die "govern $GOVERN_PIN_VERSION pins no archive for $target; refusing to run an unpinned binary"
case "$GOVERN_PIN_BASE" in https://*) ;; *) die "the release download base must be https" ;; esac

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    die "neither sha256sum nor shasum is available to verify the download"
  fi
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$1" "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget --https-only -q -O "$1" "$2"
  else
    die "curl or wget is needed to download govern"
  fi
}

name="govern-$GOVERN_PIN_VERSION-$target"
archive="$name.tar.gz"
store="$GOVERN_HOME/$GOVERN_PIN_VERSION/$target"
mkdir -p "$store"

if [ -f "$store/$archive" ] && [ "$(sha256 "$store/$archive")" = "$pinned" ]; then
  echo "govern $GOVERN_PIN_VERSION for $target: kept archive matches the pinned SHA-256 $pinned" >&2
else
  rm -f "$store/$archive" "$store/SHA256SUMS"
  url="$GOVERN_PIN_BASE/$GOVERN_PIN_TAG"
  echo "Downloading $archive from release $GOVERN_PIN_TAG" >&2
  fetch "$store/$archive.part" "$url/$archive"
  fetch "$store/SHA256SUMS" "$url/SHA256SUMS"
  listed="$(grep -E "^[0-9a-fA-F]{64} [ *]?$archive\$" "$store/SHA256SUMS" | awk '{ print $1 }' | tr 'A-F' 'a-f' | sort -u)"
  [ -n "$listed" ] || die "the release's SHA256SUMS does not list $archive; refusing to run it"
  [ "$(printf '%s\n' "$listed" | wc -l | tr -d ' ')" = "1" ] || die "the release's SHA256SUMS lists $archive twice with different sums"
  [ "$listed" = "$pinned" ] || die "the release's SHA256SUMS lists $listed for $archive, but governRun pins $pinned; refusing to run it"
  actual="$(sha256 "$store/$archive.part")"
  [ "$actual" = "$pinned" ] || die "checksum mismatch for $archive (expected $pinned, got $actual); refusing to run it"
  mv "$store/$archive.part" "$store/$archive"
  echo "Verified SHA-256 $actual against the pinned sum and the release's SHA256SUMS" >&2
fi

# Unpacked fresh each time from the verified archive, never reused. Earlier
# runs' copies are removed once they're an hour old.
find "$store" -maxdepth 1 -type d -name 'run.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
work="$(mktemp -d "$store/run.XXXXXX")"
tar -xzf "$store/$archive" -C "$work"
[ -x "$work/$name/govern" ] || die "the archive did not contain the binary"
printf '%s\n' "$work/$name/govern"
