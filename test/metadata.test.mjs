import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const metadata = readFileSync(new URL("../action.yml", import.meta.url), "utf8");

describe("action.yml", () => {
  // GitHub evaluates `${{ }}` anywhere in an action's metadata, descriptions
  // included, when it loads the action. Most contexts (secrets among them)
  // do not exist there, so one example in a description stops every workflow
  // that uses the action from starting: v1.10.0 shipped
  // `${{ secrets.DECIONIS_API_KEY }}` in the api-key description and failed
  // to load. A JavaScript action's metadata needs no expression at all.
  it("holds no expression GitHub would evaluate when it loads the action", () => {
    const lines = metadata
      .split("\n")
      .map((text, index) => ({ line: index + 1, text }))
      .filter(({ text }) => text.includes("${{"));
    assert.deepEqual(lines, []);
  });

  it("runs as a JavaScript action", () => {
    assert.match(metadata, /^runs:\n {2}using: "?node\d+"?\n/m);
  });
});
