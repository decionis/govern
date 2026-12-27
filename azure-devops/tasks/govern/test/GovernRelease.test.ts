import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { GovernRelease } from "../src/GovernRelease";

const PIN = resolve(__dirname, "..", "..", "..", "..", "..", "govern.release.json");

test("the repository's pin names a version, a tag and every target's archive sum", () => {
  const release = GovernRelease.fromFile(PIN);
  assert.match(release.version, /^\d+\.\d+\.\d+$/);
  assert.match(release.tag, /^v\d/);
  for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"] as const) {
    assert.match(release.pinnedSha256(target), /^[0-9a-f]{64}$/);
  }
});

test("agents map to the release's archive names", () => {
  assert.equal(GovernRelease.targetFor("linux", "x64"), "linux-x64");
  assert.equal(GovernRelease.targetFor("linux", "arm64"), "linux-arm64");
  assert.equal(GovernRelease.targetFor("darwin", "arm64"), "darwin-arm64");
  assert.equal(GovernRelease.targetFor("win32", "x64"), "windows-x64");
  assert.throws(() => GovernRelease.targetFor("win32", "arm64"), /no release archive/);
  assert.throws(() => GovernRelease.targetFor("freebsd", "x64"), /no release archive/);
  assert.throws(() => GovernRelease.targetFor("linux", "ia32"), /no release archive/);
});

test("archives, directories and URLs follow the release layout", () => {
  const release = GovernRelease.parse(
    JSON.stringify({ version: "2.3.0", tag: "v1.8.0", base: "https://github.com/decionis/agentsafe/releases/download/", sha256: { "linux-x64": "a".repeat(64) } }),
  );
  assert.equal(release.archiveName("linux-x64"), "govern-2.3.0-linux-x64.tar.gz");
  assert.equal(release.archiveName("windows-x64"), "govern-2.3.0-windows-x64.zip");
  assert.equal(release.directoryName("darwin-arm64"), "govern-2.3.0-darwin-arm64");
  assert.equal(release.executableName("windows-x64"), "govern.exe");
  assert.deepEqual(release.urls("linux-x64"), {
    archive: "https://github.com/decionis/agentsafe/releases/download/v1.8.0/govern-2.3.0-linux-x64.tar.gz",
    sums: "https://github.com/decionis/agentsafe/releases/download/v1.8.0/SHA256SUMS",
  });
  assert.equal(release.urls("linux-x64", "https://mirror.example/govern/").sums, "https://mirror.example/govern/v1.8.0/SHA256SUMS");
  assert.throws(() => release.urls("linux-x64", "http://mirror.example"), /https/);
});

test("an unpinned target or a malformed pin is refused", () => {
  const release = GovernRelease.parse(JSON.stringify({ version: "2.3.0", tag: "v1.8.0", base: "https://x.example", sha256: { "linux-x64": "not-a-sum" } }));
  assert.throws(() => release.pinnedSha256("linux-x64"), /pins no archive/);
  assert.throws(() => GovernRelease.parse(JSON.stringify({ version: "latest", tag: "v1", base: "https://x.example" })), /not a version/);
  assert.throws(() => GovernRelease.parse(JSON.stringify({ version: "2.3.0", tag: "main", base: "https://x.example" })), /not a release tag/);
  assert.throws(() => GovernRelease.parse(JSON.stringify({ version: "2.3.0", tag: "v1", base: "http://x.example" })), /https/);
});
