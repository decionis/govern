import assert from "node:assert/strict";
import { test } from "node:test";
import { Checksums } from "../src/Checksums";

const A = "a".repeat(64);
const B = "b".repeat(64);

test("SHA256SUMS lines are read as sha256sum writes them", () => {
  const sums = Checksums.parse(`${A}  govern-2.2.0-linux-x64.tar.gz\r\n${B} *govern-2.2.0-windows-x64.zip\n\njunk line\n`);
  assert.equal(sums.sumOf("govern-2.2.0-linux-x64.tar.gz"), A);
  assert.equal(sums.sumOf("govern-2.2.0-windows-x64.zip"), B);
  assert.equal(sums.sumOf("junk"), undefined);
});

test("one file listed twice with different sums is refused", () => {
  assert.throws(() => Checksums.parse(`${A}  x.tar.gz\n${B}  x.tar.gz\n`), /twice/);
});

test("the pinned, listed and downloaded sums must all agree", () => {
  const listed = Checksums.parse(`${A}  x.tar.gz\n`);
  assert.doesNotThrow(() => Checksums.verify("x.tar.gz", A, A, listed));
  assert.throws(() => Checksums.verify("x.tar.gz", B, A, listed), /checksum mismatch/);
  assert.throws(() => Checksums.verify("x.tar.gz", A, B, listed), /but this task pins/);
  assert.throws(() => Checksums.verify("y.tar.gz", A, A, listed), /does not list/);
});
