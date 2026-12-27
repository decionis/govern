import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** A release's SHA256SUMS: `<sha256>  <file>` per line, as sha256sum writes it. */
export class Checksums {
  private constructor(private readonly sums: ReadonlyMap<string, string>) {}

  static parse(text: string): Checksums {
    const sums = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
      const match = /^([0-9a-fA-F]{64}) [ *]?(\S.*)$/.exec(line.trim());
      if (!match) continue;
      const name = match[2].trim();
      // Two different sums for one file is a list nobody should trust.
      const sum = match[1].toLowerCase();
      const earlier = sums.get(name);
      if (earlier && earlier !== sum) throw new Error(`SHA256SUMS lists ${name} twice with different sums`);
      sums.set(name, sum);
    }
    return new Checksums(sums);
  }

  sumOf(name: string): string | undefined {
    return this.sums.get(name);
  }

  static async sha256File(path: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }

  /**
   * The archive runs only when three sums agree: the one this repository
   * pins, the one the release's SHA256SUMS lists, and the downloaded bytes'.
   */
  static verify(name: string, actual: string, pinned: string, listed: Checksums): void {
    const fromList = listed.sumOf(name);
    if (!fromList) throw new Error(`the release's SHA256SUMS does not list ${name}; refusing to run it`);
    if (fromList !== pinned) {
      throw new Error(`the release's SHA256SUMS lists ${fromList} for ${name}, but this task pins ${pinned}; refusing to run it`);
    }
    if (actual !== pinned) {
      throw new Error(`checksum mismatch for ${name} (expected ${pinned}, got ${actual}); refusing to run it`);
    }
  }
}
