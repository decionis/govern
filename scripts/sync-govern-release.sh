#!/bin/sh
# govern.release.json at the repository root is the one place this repository
# pins a Govern release: the Azure DevOps task copies it in at build time, the
# Jenkins library reads a copy from its resources, since a shared library only
# sees its own directory, and the GitLab component carries it as the
# GOVERN_PIN_* variables of its job, since a CI/CD component is one YAML file.
# This script refreshes the copy and the component's variables; with --check it
# only says whether they match, and fails when they don't.
#
#   scripts/sync-govern-release.sh          copy the root pin into jenkins/ and gitlab/
#   scripts/sync-govern-release.sh --check  fail if either differs
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
pin="$root/govern.release.json"
copy="$root/jenkins/resources/com/decionis/govern/release.json"
component="$root/gitlab/templates/govern.yml"

# One value from the pin, which has one key per line.
value() {
  found="$(sed -n -E "s/^[[:space:]]*\"$1\": \"([^\"]*)\",?\$/\\1/p" "$pin")"
  [ -n "$found" ] || { echo "govern.release.json has no \"$1\"" >&2; exit 1; }
  printf '%s' "$found"
}

version="$(value version)"
tag="$(value tag)"
base="$(value base)"
linux_x64="$(value linux-x64)"
linux_arm64="$(value linux-arm64)"

# The component with its GOVERN_PIN_* and GOVERN_SUM_* lines set from the pin.
render() {
  sed -E \
    -e "s|^(    GOVERN_PIN_VERSION: )\"[^\"]*\"\$|\\1\"$version\"|" \
    -e "s|^(    GOVERN_PIN_TAG: )\"[^\"]*\"\$|\\1\"$tag\"|" \
    -e "s|^(    GOVERN_PIN_BASE: )\"[^\"]*\"\$|\\1\"$base\"|" \
    -e "s|^(    GOVERN_SUM_LINUX_X64: )\"[^\"]*\"\$|\\1\"$linux_x64\"|" \
    -e "s|^(    GOVERN_SUM_LINUX_ARM64: )\"[^\"]*\"\$|\\1\"$linux_arm64\"|" \
    "$component"
}

rendered="$(mktemp)"
trap 'rm -f "$rendered"' EXIT
render >"$rendered"
for line in GOVERN_PIN_VERSION GOVERN_PIN_TAG GOVERN_PIN_BASE GOVERN_SUM_LINUX_X64 GOVERN_SUM_LINUX_ARM64; do
  [ "$(grep -c "^    $line: \"" "$rendered")" = "1" ] || {
    echo "gitlab/templates/govern.yml must have exactly one $line line" >&2
    exit 1
  }
done

if [ "${1:-}" = "--check" ]; then
  status=0
  if cmp -s "$pin" "$copy"; then
    echo "jenkins/ pins the same Govern release as govern.release.json"
  else
    echo "jenkins/resources/com/decionis/govern/release.json differs from govern.release.json; run scripts/sync-govern-release.sh" >&2
    status=1
  fi
  if cmp -s "$rendered" "$component"; then
    echo "gitlab/ pins the same Govern release as govern.release.json"
  else
    echo "gitlab/templates/govern.yml pins a different Govern release than govern.release.json; run scripts/sync-govern-release.sh" >&2
    status=1
  fi
  exit "$status"
fi
cp "$pin" "$copy"
echo "Copied govern.release.json into jenkins/resources/com/decionis/govern/release.json"
cp "$rendered" "$component"
echo "Set the GitLab component's pin from govern.release.json"
