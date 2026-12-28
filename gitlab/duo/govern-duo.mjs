#!/usr/bin/env node
// Govern for GitLab, the Duo flow's client. Run by the flow's fixed steps, never by the agent:
//
//   govern-duo.mjs prepare   read the merge request: head, facts and a capped diff excerpt
//   govern-duo.mjs merge     ask Decionis to govern the merge, with the agent's risk review
//
// It holds one credential, the job's GitLab ID token (GOVERN_GITLAB_ID_TOKEN), whose audience is
// Decionis's Govern for GitLab endpoint. Decionis reads every fact from GitLab with the project's
// own connection, decides, and merges the exact decided head only on an enforced ALLOW. Nothing
// this script prints authorizes anything.
//
// Node 22 or later, no dependencies.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_API = "https://api.decionis.com";
/** The file the flow's fixed file tool writes the agent's review to, in the job's workspace. */
export const REVIEW_FILE = ".govern-risk-review.json";
const REVIEW_BYTES = 32 * 1024;
const REQUEST_MS = 30_000;
/** States a merge leaves by itself within seconds; the client waits through them, briefly. */
const PASSING = new Set(["deciding", "merging"]);

export class GovernDuoError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** A reviewer-assignment flow's goal is the merge request IID; any other text is refused. */
export function mergeRequestFromGoal(goal) {
  const iid = String(goal ?? "").trim();
  if (!/^[1-9][0-9]{0,15}$/.test(iid) || !Number.isSafeInteger(Number(iid))) {
    throw new GovernDuoError("GOAL_NOT_A_MERGE_REQUEST");
  }
  return Number(iid);
}

export function apiOrigin(value) {
  let url;
  try {
    url = new URL(value || DEFAULT_API);
  } catch {
    throw new GovernDuoError("API_URL_INVALID");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new GovernDuoError("API_URL_INVALID");
  }
  if (url.pathname !== "/" && url.pathname !== "") throw new GovernDuoError("API_URL_INVALID");
  return url.origin;
}

/**
 * The agent's review as written by the file tool. Absent stays absent. Text that isn't JSON is
 * sent as-is (capped), and Decionis counts it as unavailable: it adds no risk and removes none.
 */
export async function readReview(workspace, read = readFile) {
  let text;
  try {
    text = await read(join(workspace, REVIEW_FILE), "utf8");
  } catch {
    return undefined;
  }
  if (text.length > REVIEW_BYTES) return text.slice(0, 2000);
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 2000);
  }
}

export class GovernDuoClient {
  constructor({ api, token, fetcher = globalThis.fetch, sleep, now = Date.now }) {
    if (!token) throw new GovernDuoError("ID_TOKEN_NOT_PROVIDED");
    this.api = apiOrigin(api);
    this.token = token;
    this.fetcher = fetcher;
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = now;
  }

  async call(method, path, body) {
    let response;
    try {
      response = await this.fetcher(`${this.api}/v1/govern/gitlab${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          "user-agent": "decionis-govern-duo/1",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch {
      throw new GovernDuoError("DECIONIS_UNREACHABLE");
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    return { status: response.status, body: payload };
  }

  static refuse(answer) {
    const code = typeof answer.body?.error === "string" ? answer.body.error : "DECIONIS_ANSWER_INVALID";
    return new GovernDuoError(code, answer.status);
  }

  /** The head, facts and diff excerpt the flow's agent reviews. Reading grants nothing. */
  async prepare(iid) {
    const answer = await this.call("POST", "/changes", { merge_request_iid: iid });
    if (answer.status !== 200 || !answer.body || typeof answer.body !== "object") {
      throw GovernDuoClient.refuse(answer);
    }
    return { merge_request_iid: iid, change: answer.body, authorizes_execution: false };
  }

  /**
   * Asks Decionis to govern the merge, then waits briefly while it decides or merges. A merge
   * that waits for a pipeline or a person goes on without this job: Decionis carries it on and
   * edits its note on the merge request.
   */
  async merge(iid, review, waitMs = 120_000) {
    const answer = await this.call("POST", "/merges", {
      merge_request_iid: iid,
      ...(review === undefined ? {} : { ai_review: review }),
    });
    const opened = answer.body?.merge;
    const known = [200, 202].includes(answer.status) || (answer.status === 409 && opened);
    if (!known || !opened || typeof opened.merge_id !== "string") throw GovernDuoClient.refuse(answer);
    let merge = opened;
    const until = this.now() + waitMs;
    while (PASSING.has(merge.state) && this.now() < until) {
      await this.sleep(5_000);
      const read = await this.call("GET", `/merges/${encodeURIComponent(merge.merge_id)}`);
      if (read.status !== 200 || !read.body?.merge) break;
      merge = read.body.merge;
    }
    return {
      merge_request_iid: iid,
      already_open: answer.status === 409,
      merge,
      automatic_retry: false,
      authorizes_execution: false,
    };
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, out = console) {
  const [operation, ...rest] = argv;
  let api;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--api" && i + 1 < rest.length) api = rest[++i];
    else throw new GovernDuoError("ARGUMENT_INVALID");
  }
  if (operation !== "prepare" && operation !== "merge") throw new GovernDuoError("OPERATION_INVALID");
  const iid = mergeRequestFromGoal(env.DUO_WORKFLOW_GOAL);
  const client = new GovernDuoClient({ api, token: env.GOVERN_GITLAB_ID_TOKEN });
  const result =
    operation === "prepare"
      ? await client.prepare(iid)
      : await client.merge(iid, await readReview(process.cwd()));
  out.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const code = error instanceof GovernDuoError ? error.code : "CLIENT_FAILED";
    console.error(
      JSON.stringify({
        code,
        ...(error?.status ? { status: error.status } : {}),
        automatic_retry: false,
        authorizes_execution: false,
        limitation:
          "Read the merge request and its Decionis Govern note before doing anything else; a failed request may still have reached Decionis.",
      }),
    );
    process.exitCode = 1;
  });
}
