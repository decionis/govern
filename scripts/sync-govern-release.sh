#!/bin/sh
# govern.release.json at the repository root is the one place this repository
# pins a Govern release: the Azure DevOps task copies it in at build time, and
# the Jenkins library reads a copy from its resources, since a shared library
# only sees its own directory. This script refreshes that copy; with --check it
# only says whether the copy matches, and fails when it doesn't.
#
#   scripts/sync-govern-release.sh          copy the root pin into jenkins/
#   scripts/sync-govern-release.sh --check  fail if the copy differs
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
pin="$root/govern.release.json"
copy="$root/jenkins/resources/com/decionis/govern/release.json"

if [ "${1:-}" = "--check" ]; then
  if cmp -s "$pin" "$copy"; then
    echo "jenkins/ pins the same Govern release as govern.release.json"
    exit 0
  fi
  echo "jenkins/resources/com/decionis/govern/release.json differs from govern.release.json; run scripts/sync-govern-release.sh" >&2
  exit 1
fi
cp "$pin" "$copy"
echo "Copied govern.release.json into jenkins/resources/com/decionis/govern/release.json"
