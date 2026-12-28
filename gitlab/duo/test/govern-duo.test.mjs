// Tests for the Duo flow's client. Run from the repository root: node --test gitlab/duo/test/
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  GovernDuoClient,
  GovernDuoError,
  REVIEW_FILE,
  apiOrigin,
  main,
  mergeRequestFromGoal,
  readReview,
} from "../govern-duo.mjs";

const HEAD = "a".repeat(40);
const TOKEN = "header.payload.signature";

function merge(state, extra = {}) {
  return {
    schema_version: "govern.gitlab-merge/1",
    merge_id: "6f1c2a4e-0d1b-4f7e-9a51-3c2d1e0f9a8b",
    merge_request_iid: 7,
    head_sha: HEAD,
    mode: "enforce",
    state,
    authorizes_execution: false,
    ...extra,
  };
}

/** A fetch that answers from a list, in order, and records what it was asked. */
function fakeFetch(answers) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    if (next instanceof Error) throw next;
    return {
      status: next.status,
      json: async () => {
        if (next.body === undefined) throw new SyntaxError("no body");
        return next.body;
      },
    };
  };
  return { fetcher, calls };
}

function client(answers, clock = { t: 0 }) {
  const fake = fakeFetch(answers);
  return {
    ...fake,
    client: new GovernDuoClient({
      api: "https://api.decionis.com",
      token: TOKEN,
      fetcher: fake.fetcher,
      sleep: async (ms) => {
        clock.t += ms;
      },
      now: () => clock.t,
    }),
  };
}

test("the goal must be a merge request IID", () => {
  assert.equal(mergeRequestFromGoal(" 42\n"), 42);
  for (const goal of ["", "0", "-1", "4.2", "42; rm -rf /", "Please merge !42", "1".repeat(17), undefined]) {
    assert.throws(() => mergeRequestFromGoal(goal), { code: "GOAL_NOT_A_MERGE_REQUEST" });
  }
});

test("the API must be a bare https origin", () => {
  assert.equal(apiOrigin(undefined), "https://api.decionis.com");
  assert.equal(apiOrigin("https://api.decionis.com/"), "https://api.decionis.com");
  for (const bad of ["http://api.decionis.com", "https://u:p@api.decionis.com", "https://api.decionis.com/v1", "https://x.test/?a=1", "nope"]) {
    assert.throws(() => apiOrigin(bad), { code: "API_URL_INVALID" });
  }
});

test("there is no client without the ID token", () => {
  assert.throws(() => new GovernDuoClient({ token: "" }), { code: "ID_TOKEN_NOT_PROVIDED" });
});

test("prepare reads the change with the ID token and nothing else", async () => {
  const change = { schema_version: "govern.gitlab-change/1", head_sha: HEAD, authorizes_execution: false };
  const { client: c, calls } = client([{ status: 200, body: change }]);
  const result = await c.prepare(7);
  assert.deepEqual(result, { merge_request_iid: 7, change, authorizes_execution: false });
  assert.equal(calls[0].url, "https://api.decionis.com/v1/govern/gitlab/changes");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(calls[0].body, { merge_request_iid: 7 });
});

test("a refused read carries Decionis's code", async () => {
  const { client: c } = client([{ status: 403, body: { error: "GITLAB_REVIEWER_NOT_ASSIGNED" } }]);
  await assert.rejects(c.prepare(7), { code: "GITLAB_REVIEWER_NOT_ASSIGNED", status: 403 });
  const { client: d } = client([{ status: 502 }]);
  await assert.rejects(d.prepare(7), { code: "DECIONIS_ANSWER_INVALID", status: 502 });
  const { client: e } = client([new TypeError("fetch failed")]);
  await assert.rejects(e.prepare(7), { code: "DECIONIS_UNREACHABLE" });
});

test("merge sends the review and waits while Decionis decides", async () => {
  const review = { schema_version: "gitgovern.ai-risk-review/1", head_sha: HEAD, flags: [] };
  const { client: c, calls } = client([
    { status: 202, body: { merge: merge("deciding") } },
    { status: 200, body: { merge: merge("merging", { verdict: "ALLOW" }) } },
    { status: 200, body: { merge: merge("merged", { verdict: "ALLOW", merge_commit_sha: "d".repeat(40) }) } },
  ]);
  const result = await c.merge(7, review);
  assert.equal(result.merge.state, "merged");
  assert.equal(result.authorizes_execution, false);
  assert.equal(result.automatic_retry, false);
  assert.deepEqual(calls[0].body, { merge_request_iid: 7, ai_review: review });
  assert.equal(calls[1].init.method, "GET");
  assert.equal(calls[1].url, `https://api.decionis.com/v1/govern/gitlab/merges/${merge("x").merge_id}`);
  assert.equal(calls.length, 3);
});

test("merge doesn't wait on a pipeline or a person", async () => {
  for (const state of ["awaiting_pipeline", "awaiting_approval", "recorded", "blocked"]) {
    const { client: c, calls } = client([{ status: 202, body: { merge: merge(state) } }]);
    const result = await c.merge(7, undefined);
    assert.equal(result.merge.state, state);
    assert.deepEqual(calls[0].body, { merge_request_iid: 7 });
    assert.equal(calls.length, 1);
  }
});

test("merge stops waiting at its limit", async () => {
  const answers = [{ status: 202, body: { merge: merge("deciding") } }];
  for (let i = 0; i < 100; i += 1) answers.push({ status: 200, body: { merge: merge("deciding") } });
  const { client: c, calls } = client(answers);
  const result = await c.merge(7, undefined, 20_000);
  assert.equal(result.merge.state, "deciding");
  assert.equal(calls.length, 5);
});

test("an open merge for the request is returned, not refused", async () => {
  const { client: c } = client([
    { status: 409, body: { error: "GOVERN_MERGE_ALREADY_OPEN", merge: merge("awaiting_approval") } },
  ]);
  const result = await c.merge(7, undefined);
  assert.equal(result.already_open, true);
  assert.equal(result.merge.state, "awaiting_approval");
});

test("a refused merge carries Decionis's code and is never retried", async () => {
  const { client: c, calls } = client([{ status: 409, body: { error: "GOVERN_REVIEW_STALE" } }]);
  await assert.rejects(c.merge(7, undefined), { code: "GOVERN_REVIEW_STALE", status: 409 });
  assert.equal(calls.length, 1);
});

test("the review file: absent, JSON, text and oversized", async () => {
  const dir = await mkdtemp(join(tmpdir(), "govern-duo-"));
  assert.equal(await readReview(dir), undefined);
  await writeFile(join(dir, REVIEW_FILE), JSON.stringify({ flags: [] }));
  assert.deepEqual(await readReview(dir), { flags: [] });
  await writeFile(join(dir, REVIEW_FILE), "```json\nnot json");
  assert.equal(await readReview(dir), "```json\nnot json");
  await writeFile(join(dir, REVIEW_FILE), JSON.stringify({ evidence: "x".repeat(40_000) }));
  assert.equal((await readReview(dir)).length, 2000);
});

test("main refuses unknown operations and arguments before any call", async () => {
  const env = { DUO_WORKFLOW_GOAL: "7", GOVERN_GITLAB_ID_TOKEN: TOKEN };
  await assert.rejects(main(["approve"], env), { code: "OPERATION_INVALID" });
  await assert.rejects(main(["prepare", "--token", "x"], env), { code: "ARGUMENT_INVALID" });
  await assert.rejects(main(["prepare", "--api", "http://evil.test"], env), { code: "API_URL_INVALID" });
  await assert.rejects(main(["prepare"], { ...env, DUO_WORKFLOW_GOAL: "fix it" }), { code: "GOAL_NOT_A_MERGE_REQUEST" });
  await assert.rejects(main(["prepare"], { DUO_WORKFLOW_GOAL: "7" }), { code: "ID_TOKEN_NOT_PROVIDED" });
  assert.ok(new GovernDuoError("X") instanceof Error);
});

test("the flow's fixed commands match the image and the client", () => {
  const flow = readFileSync(new URL("../flows/governed-merge.yml", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  const config = readFileSync(new URL("../agent-config.yml", import.meta.url), "utf8");
  for (const op of ["prepare", "merge"]) {
    assert.match(flow, new RegExp(`/opt/govern/bin/node --use-env-proxy /opt/govern/govern-duo\\.mjs ${op} --api https://api\\.decionis\\.com\\n`));
  }
  assert.match(dockerfile, /COPY --from=node \/usr\/local\/bin\/node \/opt\/govern\/bin\/node/);
  assert.match(dockerfile, /COPY gitlab\/duo\/govern-duo\.mjs \/opt\/govern\/govern-duo\.mjs/);
  assert.match(flow, /- from: \.govern-risk-review\.json\n/);
  assert.equal(REVIEW_FILE, ".govern-risk-review.json");
  assert.match(config, /GOVERN_GITLAB_ID_TOKEN:\n\s+aud: https:\/\/api\.decionis\.com\/v1\/govern\/gitlab\n/);
  // The review contract keeps its schema id and asks for a cited line on every flag.
  assert.match(flow, /"schema_version":"gitgovern\.ai-risk-review\/1"/);
  assert.match(flow, /"line":12/);
  // Every FROM is pinned by digest.
  for (const from of dockerfile.match(/^FROM .+$/gm)) assert.match(from, /@sha256:[a-f0-9]{64}/);
});
