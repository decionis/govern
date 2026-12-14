import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  applyActionLabel,
  buildCanonicalAuthorityRequest,
  buildPolicySource,
  buildPrCommentBody,
  buildVerifyUrl,
  classifyCommandOutcome,
  governedByBadgeMarkdown,
  finalizeExecutionGrant,
  isCanonicalAuthorityEligible,
  isCanonicalClaimEligible,
  loadPolicyFile,
  normalizeDecision,
  resolvePayload,
  shouldExecute,
  shouldFail,
  verdictBadgeUrl,
  verdictTheme,
} from "../src/index.mjs";

describe("post-dispatch outcome classification", () => {
  it("keeps nonzero arbitrary commands indeterminate because effects may have committed", () => {
    assert.equal(classifyCommandOutcome(0), "COMMITTED");
    assert.equal(classifyCommandOutcome(1), "INDETERMINATE");
    assert.equal(classifyCommandOutcome(137), "INDETERMINATE");
  });
});

describe("owned execution finalization", () => {
  it("records the terminal command outcome against the exact claim", async () => {
    const originalFetch = globalThis.fetch;
    let requestBody = null;
    globalThis.fetch = async (_url, init) => {
      requestBody = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          finalized: true,
          outcome: "COMMITTED",
          evidence_durably_queued: true,
          reason_codes: ["COMMIT_EVIDENCE_PENDING"],
        }),
        { status: 200 },
      );
    };
    try {
      const result = await finalizeExecutionGrant({
        apiBaseUrl: "https://api.example",
        apiKey: "test-key",
        intent: { intent_id: "intent-1" },
        authority: { execution_token: "grant-1" },
        claim: { claim_token: "claim-1" },
        outcome: "COMMITTED",
        downstreamEvidence: { executor: "decionis_github_action", exit_code: 0 },
        timeoutMs: 1000,
      });
      assert.deepEqual(requestBody, {
        execution_token: "grant-1",
        claim_token: "claim-1",
        outcome: "COMMITTED",
        commit_correlation_id: "intent-1",
        downstream_evidence: { executor: "decionis_github_action", exit_code: 0 },
      });
      assert.equal(result.durablyRecorded, true);
      assert.equal(result.outcome, "COMMITTED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts lease-expiry INDETERMINATE only when evidence was durably queued", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          finalized: false,
          outcome: "INDETERMINATE",
          evidence_durably_queued: true,
          reason_codes: ["CLAIM_LEASE_EXPIRED"],
        }),
        { status: 409 },
      );
    try {
      const result = await finalizeExecutionGrant({
        apiBaseUrl: "https://api.example",
        apiKey: "test-key",
        intent: { intent_id: "intent-1" },
        authority: { execution_token: "grant-1" },
        claim: { claim_token: "claim-1" },
        outcome: "COMMITTED",
        timeoutMs: 1000,
      });
      assert.equal(result.durablyRecorded, true);
      assert.equal(result.finalized, false);
      assert.equal(result.outcome, "INDETERMINATE");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("buildPolicySource", () => {
  it("hashes content; the sha256 is the version handle", () => {
    const a = buildPolicySource("# Policy\nblock prod on fridays\n", {
      path: "DECIONIS_POLICY.md",
    });
    assert.equal(a.type, "decionis_policy_md");
    assert.equal(a.path, "DECIONIS_POLICY.md");
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.equal(a.truncated, false);
    assert.equal(a.content, "# Policy\nblock prod on fridays\n");
    const same = buildPolicySource("# Policy\nblock prod on fridays\n", {});
    const changed = buildPolicySource("# Policy\nblock prod always\n", {});
    assert.equal(a.sha256, same.sha256);
    assert.notEqual(a.sha256, changed.sha256);
  });

  it("references oversized content by hash only, never silently drops it", () => {
    const big = "x".repeat(200000);
    const s = buildPolicySource(big, { path: "DECIONIS_POLICY.md" });
    assert.equal(s.truncated, true);
    assert.equal("content" in s, false);
    assert.equal(s.bytes, 200000);
    assert.match(s.sha256, /^[0-9a-f]{64}$/);
  });

  it("carries the git ref when provided", () => {
    const s = buildPolicySource("policy", { path: "p.md", ref: "abc123" });
    assert.equal(s.ref, "abc123");
  });
});

describe("loadPolicyFile", () => {
  it("returns null when the path is empty (disabled)", async () => {
    assert.equal(await loadPolicyFile("", { workspace: "/tmp" }), null);
  });
  it("returns null (never throws) when the file is absent", async () => {
    const r = await loadPolicyFile("DECIONIS_POLICY.md", {
      workspace: "/nonexistent-decionis-workspace-xyz",
    });
    assert.equal(r, null);
  });
});

describe("shouldFail", () => {
  it("fails on block when fail-on=block (default)", () => {
    assert.equal(shouldFail("block", "block", "enforce"), true);
    assert.equal(shouldFail("deny", "block", "enforce"), true);
    assert.equal(shouldFail("denied", "block", "enforce"), true);
  });

  it("does NOT fail on escalate when fail-on=block", () => {
    assert.equal(shouldFail("escalate", "block", "enforce"), false);
    assert.equal(shouldFail("review", "block", "enforce"), false);
  });

  it("fails on escalate / review when fail-on=escalate", () => {
    assert.equal(shouldFail("escalate", "escalate", "enforce"), true);
    assert.equal(shouldFail("review", "escalate", "enforce"), true);
    assert.equal(shouldFail("block", "escalate", "enforce"), false);
  });

  it("fail-on=block_or_escalate covers both", () => {
    assert.equal(shouldFail("block", "block_or_escalate", "enforce"), true);
    assert.equal(shouldFail("escalate", "block_or_escalate", "enforce"), true);
    assert.equal(shouldFail("allow", "block_or_escalate", "enforce"), false);
  });

  it("shadow mode never fails the step regardless of verdict or fail-on", () => {
    for (const decision of ["allow", "block", "escalate", "review", "deny"]) {
      for (const failOn of ["block", "escalate", "block_or_escalate", "never"]) {
        assert.equal(shouldFail(decision, failOn, "shadow"), false, `shadow ${decision}/${failOn}`);
      }
    }
  });

  it("fail-on=never opts out of all failures", () => {
    assert.equal(shouldFail("block", "never", "enforce"), false);
    assert.equal(shouldFail("escalate", "never", "enforce"), false);
  });

  it("never fails on an allow verdict, regardless of fail-on", () => {
    for (const failOn of ["block", "escalate", "block_or_escalate", "never"]) {
      assert.equal(shouldFail("allow", failOn, "enforce"), false);
    }
  });
});

describe("shouldExecute (wrapped `run` command)", () => {
  it("enforce: an allow verdict plus a canonical claim permits execution", () => {
    assert.equal(shouldExecute("allow", "enforce", true), true);
    assert.equal(shouldExecute("allow", "enforce", false), false);
    for (const d of ["block", "deny", "escalate", "review", "restrain", ""]) {
      assert.equal(shouldExecute(d, "enforce", true), false, `enforce ${d}`);
    }
  });
  it("shadow: observational verdicts cannot execute a wrapped command", () => {
    for (const d of ["allow", "block", "escalate", "review", "deny"]) {
      assert.equal(shouldExecute(d, "shadow", true), false, `shadow ${d}`);
    }
  });
  it("is case-insensitive on the verdict", () => {
    assert.equal(shouldExecute("ALLOW", "enforce", true), true);
    assert.equal(shouldExecute("BLOCK", "enforce", true), false);
  });
});

describe("normalizeDecision", () => {
  it("maps protocol outcomes to the Action verdict vocabulary", () => {
    assert.equal(normalizeDecision("APPROVE"), "allow");
    assert.equal(normalizeDecision("REJECT"), "block");
    assert.equal(normalizeDecision("REVIEW"), "review");
    assert.equal(normalizeDecision("ESCALATE"), "escalate");
  });
});

describe("canonical execution claim", () => {
  const previousRepository = process.env.GITHUB_REPOSITORY;
  const previousSha = process.env.GITHUB_SHA;
  const previousActor = process.env.GITHUB_ACTOR;

  afterEach(() => {
    if (previousRepository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previousRepository;
    if (previousSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = previousSha;
    if (previousActor === undefined) delete process.env.GITHUB_ACTOR;
    else process.env.GITHUB_ACTOR = previousActor;
  });

  function fixture() {
    process.env.GITHUB_REPOSITORY = "decionis/example";
    process.env.GITHUB_SHA = "deadbeef";
    process.env.GITHUB_ACTOR = "release-bot";
    const intent = buildCanonicalAuthorityRequest(
      {
        orgId: "11111111-1111-4111-8111-111111111111",
        workflowKey: "production_deploy",
        actionLabel: "deploy",
        payload: { artifact: "sha256:abc" },
        runCommand: "./deploy.sh",
        shell: "bash",
        grantAudience: "prod-us-east",
      },
      {
        now: new Date("2026-09-07T12:00:00.000Z"),
        intentId: "22222222-2222-4222-8222-222222222222",
      },
    );
    const authority = {
      protocol_version: "1.1",
      status: "ALLOW",
      should_execute: true,
      authority_classification: "AUTHORITATIVE",
      execution_eligible: true,
      execution_binding_digest: `sha256:${"b".repeat(64)}`,
      mode: "ENFORCEMENT",
      action_hash: intent.intent_hash,
      execution_token: "grant",
      execution_token_expires_at: "2026-09-07T12:01:00.000Z",
      decision_id: "decision-1",
      dossier_id: "dossier-1",
    };
    const claim = {
      valid: true,
      should_execute: true,
      claim_token: "c".repeat(43),
      claim_validated_at: "2026-09-07T12:00:05.000Z",
      claim_lease_expires_at: "2026-09-07T12:00:30.000Z",
      evidence: { revalidated_at: "2026-09-07T12:00:04.000Z" },
      claims: {
        decision_id: authority.decision_id,
        dossier_id: authority.dossier_id,
        binding: {
          authority_protocol_version: "1.1",
          execution_binding_digest: authority.execution_binding_digest,
          intent_hash: intent.intent_hash,
          execution_correlation_id: intent.intent_id,
        },
      },
    };
    return { intent, authority, claim };
  }

  it("binds the exact command and uses an ENFORCEMENT-only canonical intent", () => {
    const { intent } = fixture();
    assert.equal(intent.mode, "ENFORCEMENT");
    assert.equal(intent.action.parameters.command, "./deploy.sh");
    assert.equal(intent.action.parameters.shell, "bash");
    assert.equal(intent.downstream_target.environment, "prod-us-east");
    assert.match(intent.intent_hash, /^sha256:[0-9a-f]{64}$/);
  });

  it("accepts only a live authoritative grant and matching Protocol 1.1 claim", () => {
    const { intent, authority, claim } = fixture();
    assert.equal(
      isCanonicalAuthorityEligible(authority, intent, Date.parse("2026-09-07T12:00:10Z")),
      true,
    );
    assert.equal(
      isCanonicalClaimEligible(claim, intent, authority, Date.parse("2026-09-07T12:00:10Z")),
      true,
    );
  });

  it("rejects observational, expired, unclaimed, and unknown-version authority", () => {
    const { intent, authority, claim } = fixture();
    assert.equal(
      isCanonicalAuthorityEligible(
        { ...authority, protocol_version: "1.0" },
        intent,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
    assert.equal(
      isCanonicalAuthorityEligible(
        { ...authority, authority_classification: "OBSERVATIONAL" },
        intent,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
    assert.equal(
      isCanonicalClaimEligible(
        {
          ...claim,
          claims: {
            ...claim.claims,
            binding: {
              ...claim.claims.binding,
              execution_binding_digest: `sha256:${"f".repeat(64)}`,
            },
          },
        },
        intent,
        authority,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
    assert.equal(
      isCanonicalClaimEligible(
        { ...claim, should_execute: false },
        intent,
        authority,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
    assert.equal(
      isCanonicalClaimEligible(
        { ...claim, claim_token: "" },
        intent,
        authority,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
    assert.equal(
      isCanonicalClaimEligible(claim, intent, authority, Date.parse("2026-09-07T12:00:30Z")),
      false,
    );
    assert.equal(
      isCanonicalClaimEligible(
        {
          ...claim,
          claims: {
            ...claim.claims,
            binding: { ...claim.claims.binding, authority_protocol_version: "1.2" },
          },
        },
        intent,
        authority,
        Date.parse("2026-09-07T12:00:10Z"),
      ),
      false,
    );
  });

  it("rejects a claim that expires while asynchronous step setup is in progress", () => {
    const { intent, authority, claim } = fixture();
    assert.equal(
      isCanonicalClaimEligible(claim, intent, authority, Date.parse("2026-09-07T12:00:29Z")),
      true,
    );
    assert.equal(
      isCanonicalClaimEligible(claim, intent, authority, Date.parse("2026-09-07T12:00:30Z")),
      false,
    );
  });
});

describe("buildVerifyUrl", () => {
  it("includes ?sig= and ?source=github_actions for OG-rich unfurls", () => {
    const url = buildVerifyUrl("https://decionis.com", "dsr-abc", "sha256:0123");
    assert.equal(
      url,
      "https://decionis.com/verify/decision-dossiers/dsr-abc?sig=sha256%3A0123&source=github_actions",
    );
  });

  it("omits ?sig= when no signature is available, still attributes the source", () => {
    const url = buildVerifyUrl("https://decionis.com", "dsr-abc", null);
    assert.equal(
      url,
      "https://decionis.com/verify/decision-dossiers/dsr-abc?source=github_actions",
    );
  });

  it("URL-encodes dossier ids with special chars", () => {
    const url = buildVerifyUrl("https://decionis.com", "dsr/abc#1", null);
    assert.match(url, /dsr%2Fabc%231/);
  });

  it("strips a trailing slash from the site base URL", () => {
    const url = buildVerifyUrl("https://decionis.com/", "dsr-x", null);
    assert.match(url, /^https:\/\/decionis\.com\/verify\/decision-dossiers\/dsr-x/);
  });
});

describe("verdictTheme", () => {
  it("maps verdict synonyms to a stable label + color", () => {
    assert.equal(verdictTheme("allow").label, "Allowed");
    assert.equal(verdictTheme("deny").label, "Blocked");
    assert.equal(verdictTheme("denied").label, "Blocked");
    assert.equal(verdictTheme("review").label, "Escalate");
    assert.equal(verdictTheme("restrained").label, "Restrained");
  });
  it("is case-insensitive and falls back for unknown verdicts", () => {
    assert.equal(verdictTheme("BLOCK").label, "Blocked");
    assert.equal(verdictTheme("weird").label, "weird");
    assert.equal(verdictTheme("").label, "Unknown");
  });
});

describe("verdictBadgeUrl", () => {
  it("is a shields.io URL carrying the verdict label", () => {
    assert.match(verdictBadgeUrl("block"), /^https:\/\/img\.shields\.io\/badge\/Decionis-Blocked-/);
    assert.match(verdictBadgeUrl("allow"), /Decionis-Allowed-2ea043/);
  });
});

describe("governedByBadgeMarkdown", () => {
  it("produces a clickable shields badge linking to the action by default", () => {
    const md = governedByBadgeMarkdown();
    assert.match(md, /^\[!\[Governed by Decionis\]\(https:\/\/img\.shields\.io\/badge\/Governed/);
    assert.match(md, /\(https:\/\/github\.com\/decionis\/govern\)$/);
  });
  it("links to a custom URL (e.g. the live verify URL) when given one", () => {
    assert.match(
      governedByBadgeMarkdown("https://decionis.com/verify/x"),
      /\(https:\/\/decionis\.com\/verify\/x\)$/,
    );
  });
});

describe("buildPrCommentBody", () => {
  const base = {
    decision: "block",
    dossierId: "dsr-123",
    verifyUrl: "https://decionis.com/verify/decision-dossiers/dsr-123?sig=abc",
    policyVersion: "v4.3.0",
    reasonCode: "velocity_ceiling_exceeded",
    runMode: "enforce",
    failOn: "block",
  };
  it("includes the hidden sticky marker so re-runs update in place", () => {
    assert.match(buildPrCommentBody(base), /<!-- decionis-govern -->/);
  });
  it("renders the verdict, verify link, policy, and reason", () => {
    const body = buildPrCommentBody(base);
    assert.match(body, /Governed step — Blocked/);
    assert.match(body, /Verify this decision →/);
    assert.match(body, /v4\.3\.0/);
    assert.match(body, /velocity_ceiling_exceeded/);
  });
  it("shows the observational shadow-mode boundary", () => {
    const body = buildPrCommentBody({ ...base, runMode: "shadow" });
    assert.match(body, /Shadow mode/);
    assert.match(body, /cannot authorize a wrapped command/);
  });
  it("includes attribution by default and omits it when disabled", () => {
    assert.match(buildPrCommentBody(base), /Governed by .*Decionis/);
    const bare = buildPrCommentBody({ ...base, showAttribution: false });
    assert.doesNotMatch(bare, /Governed by <a/);
  });
  it("attribution carries the AI-agent guardrail CTA + shadow-mode quickstart", () => {
    const body = buildPrCommentBody(base);
    assert.match(body, /autonomous AI agents/);
    assert.match(body, /shadow mode in 30s/);
    assert.match(body, /quickstart\?source=gha_pr_comment/);
  });
});

describe("applyActionLabel", () => {
  it("folds the action label into the payload", () => {
    assert.deepEqual(applyActionLabel({ env: "prod" }, "production-deploy"), {
      env: "prod",
      action: "production-deploy",
    });
  });
  it("does not clobber an explicit payload.action", () => {
    assert.deepEqual(applyActionLabel({ action: "explicit" }, "production-deploy"), {
      action: "explicit",
    });
  });
  it("returns the payload untouched when no label is given", () => {
    const p = { env: "prod" };
    assert.equal(applyActionLabel(p, ""), p);
    assert.equal(applyActionLabel(p, "   "), p);
  });
});

describe("buildPrCommentBody — action label", () => {
  it("surfaces the action label in the heading when provided", () => {
    const body = buildPrCommentBody({
      decision: "block",
      runMode: "enforce",
      failOn: "block",
      actionLabel: "production-deploy",
    });
    assert.match(body, /Action gate · `production-deploy` — Blocked/);
  });
});

describe("resolvePayload", () => {
  it("falls back to a GitHub-context-derived payload when input is blank", () => {
    const payload = resolvePayload("", () => ({ source: "github_actions_test", repo: "x/y" }));
    assert.equal(payload.source, "github_actions_test");
    assert.equal(payload.repo, "x/y");
  });

  it("parses a JSON object input as-is", () => {
    const payload = resolvePayload('{"environment":"production","blast_radius":"high"}');
    assert.deepEqual(payload, { environment: "production", blast_radius: "high" });
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => resolvePayload("not json"), /not valid JSON/);
  });

  it("throws if payload JSON is an array, not an object", () => {
    assert.throws(() => resolvePayload("[1,2,3]"), /must be an object/);
  });
});
