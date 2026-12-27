import { readFileSync } from "node:fs";

/** The platforms a Govern release ships an archive for. */
export type Target = "darwin-arm64" | "darwin-x64" | "linux-arm64" | "linux-x64" | "windows-x64";

const TARGETS: readonly Target[] = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"];
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const TAG = /^v[0-9][0-9A-Za-z.\-]*$/;

/**
 * The Govern release this task runs: the same manifest AgentSafe keeps beside
 * the gate (govern/release.json), copied into this repository as
 * govern.release.json. It names the version, the release tag whose assets
 * carry the archives, and each archive's SHA-256. Moving to a newer Govern is
 * replacing that one file.
 */
export class GovernRelease {
  private constructor(
    readonly version: string,
    readonly tag: string,
    readonly base: string,
    private readonly sha256: Readonly<Record<string, string>>,
  ) {}

  static fromFile(path: string): GovernRelease {
    return GovernRelease.parse(readFileSync(path, "utf8"));
  }

  static parse(text: string): GovernRelease {
    const raw = JSON.parse(text) as { version?: unknown; tag?: unknown; base?: unknown; sha256?: unknown };
    const version = String(raw.version ?? "");
    const tag = String(raw.tag ?? "");
    const base = String(raw.base ?? "").replace(/\/+$/, "");
    if (!VERSION.test(version)) throw new Error(`govern release: not a version: ${JSON.stringify(raw.version)}`);
    if (!TAG.test(tag)) throw new Error(`govern release: not a release tag: ${JSON.stringify(raw.tag)}`);
    if (!base.startsWith("https://")) throw new Error("govern release: the download base must be https");
    const sums: Record<string, string> = {};
    const given = (raw.sha256 ?? {}) as Record<string, unknown>;
    for (const target of TARGETS) {
      const sum = given[target];
      if (typeof sum === "string" && SHA256.test(sum)) sums[target] = sum;
    }
    return new GovernRelease(version, tag, base, sums);
  }

  /** The archive target for a Node platform and architecture. */
  static targetFor(platform: NodeJS.Platform | string, arch: string): Target {
    const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : "";
    const cpu = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : "";
    const target = `${os}-${cpu}` as Target;
    if (!os || !cpu || !TARGETS.includes(target)) {
      throw new Error(`Govern has no release archive for ${platform}/${arch}`);
    }
    return target;
  }

  /** The SHA-256 this repository pins for the target's archive. */
  pinnedSha256(target: Target): string {
    const sum = this.sha256[target];
    if (!sum) throw new Error(`govern ${this.version} pins no archive for ${target}; refusing to run an unpinned binary`);
    return sum;
  }

  archiveName(target: Target): string {
    return `govern-${this.version}-${target}${target.startsWith("windows-") ? ".zip" : ".tar.gz"}`;
  }

  /** The directory the archive unpacks into. */
  directoryName(target: Target): string {
    return `govern-${this.version}-${target}`;
  }

  executableName(target: Target): string {
    return target.startsWith("windows-") ? "govern.exe" : "govern";
  }

  /** Where the archive and the release's SHA256SUMS are downloaded from. */
  urls(target: Target, mirror?: string): { archive: string; sums: string } {
    const base = (mirror && mirror.trim() ? mirror.trim() : this.base).replace(/\/+$/, "");
    if (!base.startsWith("https://")) throw new Error("the release mirror must be an https URL");
    const root = `${base}/${encodeURIComponent(this.tag)}`;
    return { archive: `${root}/${this.archiveName(target)}`, sums: `${root}/SHA256SUMS` };
  }
}
