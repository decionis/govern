import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Fetcher, GovernInstaller } from "../src/GovernInstaller";
import { GovernRelease } from "../src/GovernRelease";

const BASE = "https://releases.example/download";

/** A real tar.gz laid out like a Govern release archive, and its sum. */
function fakeArchive(version: string): { bytes: Buffer; sum: string } {
  const root = mkdtempSync(join(tmpdir(), "govern-archive-"));
  const dir = join(root, `govern-${version}-linux-x64`);
  mkdirSync(dir);
  writeFileSync(join(dir, "govern"), "#!/bin/sh\necho govern\n", { mode: 0o755 });
  const archive = join(root, "a.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", root, `govern-${version}-linux-x64`]);
  const bytes = readFileSync(archive);
  return { bytes, sum: createHash("sha256").update(bytes).digest("hex") };
}

function releaseFor(sum: string): GovernRelease {
  return GovernRelease.parse(JSON.stringify({ version: "9.9.9", tag: "v9.0.0", base: BASE, sha256: { "linux-x64": sum } }));
}

function serve(files: Record<string, Buffer | string>, seen: string[] = []): Fetcher {
  return async (url: string) => {
    seen.push(url);
    const body = files[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
  };
}

const archiveUrl = `${BASE}/v9.0.0/govern-9.9.9-linux-x64.tar.gz`;
const sumsUrl = `${BASE}/v9.0.0/SHA256SUMS`;

test("the pinned archive is downloaded, verified three ways and unpacked", async () => {
  const { bytes, sum } = fakeArchive("9.9.9");
  const seen: string[] = [];
  const installed = await GovernInstaller.install({
    release: releaseFor(sum),
    target: "linux-x64",
    workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
    fetcher: serve({ [archiveUrl]: bytes, [sumsUrl]: `${sum}  govern-9.9.9-linux-x64.tar.gz\n` }, seen),
  });
  assert.deepEqual(seen, [archiveUrl, sumsUrl]);
  assert.equal(installed.version, "9.9.9");
  assert.equal(installed.sha256, sum);
  assert.match(installed.executable, /govern-9\.9\.9-linux-x64[\\/]govern$/);
  assert.equal(readFileSync(installed.executable, "utf8"), "#!/bin/sh\necho govern\n");
});

test("an archive whose bytes differ from the pin is never unpacked", async () => {
  const { bytes, sum } = fakeArchive("9.9.9");
  const tampered = Buffer.concat([bytes, Buffer.from("x")]);
  let extracted = false;
  await assert.rejects(
    GovernInstaller.install({
      release: releaseFor(sum),
      target: "linux-x64",
      workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
      fetcher: serve({ [archiveUrl]: tampered, [sumsUrl]: `${sum}  govern-9.9.9-linux-x64.tar.gz\n` }),
      extractor: () => {
        extracted = true;
      },
    }),
    /checksum mismatch/,
  );
  assert.equal(extracted, false);
});

test("a release whose SHA256SUMS disagrees with the pin is refused", async () => {
  const { bytes, sum } = fakeArchive("9.9.9");
  const other = createHash("sha256").update("other").digest("hex");
  await assert.rejects(
    GovernInstaller.install({
      release: releaseFor(sum),
      target: "linux-x64",
      workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
      fetcher: serve({ [archiveUrl]: bytes, [sumsUrl]: `${other}  govern-9.9.9-linux-x64.tar.gz\n` }),
    }),
    /but this task pins/,
  );
});

test("a release that does not list the archive, or a missing download, is refused", async () => {
  const { bytes, sum } = fakeArchive("9.9.9");
  await assert.rejects(
    GovernInstaller.install({
      release: releaseFor(sum),
      target: "linux-x64",
      workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
      fetcher: serve({ [archiveUrl]: bytes, [sumsUrl]: `${sum}  something-else.tar.gz\n` }),
    }),
    /does not list/,
  );
  await assert.rejects(
    GovernInstaller.install({
      release: releaseFor(sum),
      target: "linux-x64",
      workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
      fetcher: serve({ [sumsUrl]: `${sum}  govern-9.9.9-linux-x64.tar.gz\n` }),
    }),
    /HTTP 404/,
  );
});

test("a target the pin does not name is refused before any download", async () => {
  const seen: string[] = [];
  await assert.rejects(
    GovernInstaller.install({
      release: releaseFor("a".repeat(64)),
      target: "windows-x64",
      workDir: mkdtempSync(join(tmpdir(), "govern-work-")),
      fetcher: serve({}, seen),
    }),
    /pins no archive for windows-x64/,
  );
  assert.deepEqual(seen, []);
});

test("a download redirected off https is refused", async () => {
  const fetcher: Fetcher = async () => {
    const response = new Response("x", { status: 200 });
    Object.defineProperty(response, "url", { value: "http://evil.example/x" });
    return response;
  };
  await assert.rejects(GovernInstaller.download(fetcher, archiveUrl), /redirected off https/);
  await assert.rejects(GovernInstaller.download(fetcher, "http://releases.example/x"), /only https|anything but https/);
});
