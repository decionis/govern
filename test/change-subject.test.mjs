import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import {
  buildCanonicalAuthorityRequest,
  buildChangeSubject,
  buildEvaluateRequest,
  isChangeSubjectRefusal,
} from "../src/index.mjs";

/**
 * The shared contract's synthetic GitHub Actions subject (packages/shared/test/fixtures). The
 * standalone decionis/govern copy carries no shared package, so the golden check runs only here.
 */
const GOLDEN = new URL(
  "../../../packages/shared/test/fixtures/changerecords/subject-github_actions.json",
  import.meta.url,
);
const golden = existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, "utf8")) : null;

const RUNNER = {
  GITHUB_REPOSITORY: "acme/infra",
  GITHUB_RUN_ID: "1000001",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_JOB: "deploy",
  GITHUB_WORKFLOW: "deploy",
  GITHUB_ACTOR: "synth-actor",
  GITHUB_SERVER_URL: "https://github.com",
};

describe("change subject", () => {
  it("states the run as the shared contract's GitHub Actions subject", { skip: !golden }, () => {
    assert.deepEqual(buildChangeSubject(RUNNER, { environment: "staging" }), golden);
  });

  it("names one change per job attempt", () => {
    const first = buildChangeSubject(RUNNER);
    assert.equal(first.change_key, "github:acme/infra:1000001:1:deploy");
    assert.equal(
      buildChangeSubject({ ...RUNNER, GITHUB_RUN_ATTEMPT: "2" }).change_key,
      "github:acme/infra:1000001:2:deploy",
    );
    assert.equal(
      buildChangeSubject({ ...RUNNER, GITHUB_JOB: "plan" }).change_key.endsWith(":plan"),
      true,
    );
  });

  it("carries a stated service and risk, and drops what Decionis would refuse", () => {
    const subject = buildChangeSubject(
      {
        ...RUNNER,
        GITHUB_WORKFLOW: " Deploy\u0007 prod ",
        GITHUB_SERVER_URL: "http://ghe.internal",
      },
      { environment: "  production ", service: "payments", risk: "HIGH" },
    );
    assert.deepEqual(subject.target, {
      system: "github",
      scope: "acme/infra",
      environment: "production",
      service: "payments",
    });
    assert.equal(subject.risk, "high");
    assert.equal(subject.requester.workflow.name, "Deploy prod");
    // Only https links are signed.
    assert.equal(subject.links, undefined);
    assert.equal(buildChangeSubject(RUNNER, { risk: "severe" }).risk, undefined);
  });

  it("names no requester without an actor, and no subject without a repository and run", () => {
    const anonymous = { ...RUNNER };
    delete anonymous.GITHUB_ACTOR;
    assert.equal(buildChangeSubject(anonymous).requester, undefined);
    assert.equal(buildChangeSubject({ ...RUNNER, GITHUB_RUN_ID: "" }), null);
    assert.equal(buildChangeSubject({ ...RUNNER, GITHUB_REPOSITORY: undefined }), null);
  });
});

describe("evaluate request", () => {
  const base = { orgId: "org", workflowKey: "deploy_gate", runMode: "shadow" };

  it("sends the subject as context.change beside the payload", () => {
    const subject = buildChangeSubject(RUNNER);
    const body = buildEvaluateRequest({ ...base, payload: { a: 1 }, changeSubject: subject });
    assert.deepEqual(body, {
      org_id: "org",
      workflow_key: "deploy_gate",
      payload: { a: 1 },
      context: { change: subject },
      mode: "SHADOW",
      source: "github_actions",
    });
  });

  it("leaves a caller's own change, or no subject, as it is", () => {
    const own = { change: { risk: "low" } };
    const body = buildEvaluateRequest({
      ...base,
      payload: own,
      changeSubject: buildChangeSubject(RUNNER),
    });
    assert.equal(body.context, undefined);
    assert.equal(body.payload, own);
    assert.equal(
      buildEvaluateRequest({ ...base, payload: {}, changeSubject: null }).context,
      undefined,
    );
  });

  it("recognises a refusal of the subject and nothing else", () => {
    assert.equal(
      isChangeSubjectRefusal(400, '{"message":"context.change.target.scope is invalid"}'),
      true,
    );
    assert.equal(isChangeSubjectRefusal(400, '{"message":"mode must be one of"}'), false);
    assert.equal(isChangeSubjectRefusal(500, "context.change"), false);
  });

  it("puts the same change in the grant request, so both decisions form one record", () => {
    const subject = buildChangeSubject(RUNNER);
    const previous = { ...process.env };
    Object.assign(process.env, { GITHUB_REPOSITORY: "acme/infra", GITHUB_SHA: "abc" });
    try {
      const intent = buildCanonicalAuthorityRequest(
        { orgId: "org", workflowKey: "deploy_gate", payload: { a: 1 }, changeSubject: subject },
        { now: new Date("2026-12-14T10:00:00Z"), intentId: "intent-1" },
      );
      assert.deepEqual(intent.context.change, subject);
      const own = buildCanonicalAuthorityRequest(
        {
          orgId: "org",
          workflowKey: "deploy_gate",
          payload: { change: { risk: "low" } },
          changeSubject: subject,
        },
        { now: new Date("2026-12-14T10:00:00Z"), intentId: "intent-2" },
      );
      assert.deepEqual(own.context.change, { risk: "low" });
    } finally {
      process.env = previous;
    }
  });
});
