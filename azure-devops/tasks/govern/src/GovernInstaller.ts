import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Checksums } from "./Checksums";
import { GovernRelease, Target } from "./GovernRelease";

/** Fetch as the global one is; a test passes its own. */
export type Fetcher = (url: string) => Promise<Response>;

/** Unpacks an archive into a directory; a test passes its own. */
export type Extractor = (archive: string, into: string, target: Target) => void;

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;

export interface InstallOptions {
  release: GovernRelease;
  target: Target;
  /** A fresh directory for the download, e.g. under Agent.TempDirectory. */
  workDir: string;
  mirror?: string;
  fetcher?: Fetcher;
  extractor?: Extractor;
  log?: (line: string) => void;
}

export interface Installed {
  executable: string;
  version: string;
  sha256: string;
}

/**
 * Downloads the pinned Govern archive for this agent and refuses to hand back
 * an executable unless the archive is the one this task pins and the release
 * lists. Nothing is built, guessed or cached across jobs.
 */
export class GovernInstaller {
  static async install(options: InstallOptions): Promise<Installed> {
    const { release, target } = options;
    const fetcher = options.fetcher ?? ((url: string) => fetch(url, { redirect: "follow" }));
    const extractor = options.extractor ?? GovernInstaller.extract;
    const log = options.log ?? (() => undefined);
    const pinned = release.pinnedSha256(target);
    const name = release.archiveName(target);
    const urls = release.urls(target, options.mirror);

    mkdirSync(options.workDir, { recursive: true });
    const dir = mkdtempSync(join(options.workDir, "govern-"));
    const archive = join(dir, name);

    log(`Downloading ${name} from release ${release.tag}`);
    writeFileSync(archive, await GovernInstaller.download(fetcher, urls.archive));
    const sums = Checksums.parse((await GovernInstaller.download(fetcher, urls.sums)).toString("utf8"));
    const actual = await Checksums.sha256File(archive);
    Checksums.verify(name, actual, pinned, sums);
    log(`Verified SHA-256 ${actual} against the pinned sum and the release's SHA256SUMS`);

    extractor(archive, dir, target);
    const executable = join(dir, release.directoryName(target), release.executableName(target));
    if (!existsSync(executable)) throw new Error(`the archive did not contain ${release.executableName(target)}`);
    if (!target.startsWith("windows-")) chmodSync(executable, 0o755);
    return { executable, version: release.version, sha256: actual };
  }

  static async download(fetcher: Fetcher, url: string): Promise<Buffer> {
    if (!url.startsWith("https://")) throw new Error(`refusing to download over anything but https: ${url}`);
    const response = await fetcher(url);
    if (response.url && !response.url.startsWith("https://")) {
      throw new Error(`the download of ${url} was redirected off https`);
    }
    if (!response.ok) throw new Error(`download of ${url} failed: HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > MAX_DOWNLOAD_BYTES) throw new Error(`download of ${url} is larger than expected`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_DOWNLOAD_BYTES) throw new Error(`download of ${url} is larger than expected`);
    return body;
  }

  /**
   * tar on macOS and Linux; on Windows, the system's own tar.exe, which reads a
   * zip (a Git Bash tar on the path does not).
   */
  static extract(archive: string, into: string, target: Target): void {
    const windows = target.startsWith("windows-");
    const tar = windows ? join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const args = windows ? ["-xf", archive, "-C", into] : ["-xzf", archive, "-C", into];
    const result = spawnSync(tar, args, { stdio: "inherit" });
    if (result.error) throw new Error(`could not run ${tar}: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`${tar} could not unpack ${archive} (exit ${result.status})`);
  }
}
