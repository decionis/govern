#!/bin/sh
# Runs jenkins/test/GovernRunTest.groovy. It needs Java and a Groovy: a
# `groovy` on the path, or GROOVY_CLASSPATH naming groovy and groovy-json jars
# (for example the ones a Gradle install ships in its lib/ directory).
# GOVERN_TEST_OFFLINE=1 skips the cases that download the pinned release.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
lib="$(cd "$here/.." && pwd)"
if [ -n "${GROOVY_CLASSPATH:-}" ]; then
  exec java -cp "$GROOVY_CLASSPATH" groovy.ui.GroovyMain "$here/GovernRunTest.groovy" "$lib"
elif command -v groovy >/dev/null 2>&1; then
  exec groovy "$here/GovernRunTest.groovy" "$lib"
fi
echo "jenkins/test/run.sh: install Groovy or set GROOVY_CLASSPATH to groovy and groovy-json jars" >&2
exit 2
