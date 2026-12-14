// @ts-check
// Decionis GitHub Action — Node 20 entrypoint.
// Zero deps: uses built-in fetch + node:fs.
// Resolves a Decionis Decision Dossier for the current workflow step and
// fails the step on a `block` (or `escalate`, configurable) verdict.

import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";

/** Max policy-file bytes carried inline with a decision (content over this is
 *  referenced by hash only, never silently dropped). */
const POLICY_FILE_INLINE_LIMIT = 131072; // 128 KiB

const FAIL_MODES = new Set(["block", "escalate", "block_or_escalate", "never"]);
const RUN_MODES = new Set(["enforce", "shadow"]);

/** Read an Action input (GitHub maps inputs to env vars). */
function getInput(name, { required = false } = {}) {
  const envKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
  const value = process.env[envKey];
  if (value === undefined || value === "") {
    if (required) throw new Error(`Decionis: missing required input '${name}'`);
    return "";
  }
  return value;
}

function getBooleanInput(name, fallback = false) {
  const raw = getInput(name).trim().toLowerCase();
  if (raw === "") return fallback;
  return raw === "true" || raw === "1" || raw === "yes";
}

/** GitHub log commands — these render nicely in the Action log. */
function logGroup(title, body) {
  console.log(`::group::${title}`);
  console.log(body);
  console.log("::endgroup::");
}
function logError(message) {
  console.log(`::error::${message}`);
}
function logNotice(message) {
  console.log(`::notice::${message}`);
}

/** Set a GitHub Action output (file-based, the v2 mechanism). */
async function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return; // running locally, just no-op
  const safe = value === null || value === undefined ? "" : String(value);
  // Use heredoc syntax so multiline values are safe.
  const delim = `__DECIONIS_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await appendFile(outputFile, `${name}<<${delim}\n${safe}\n${delim}\n`);
}

/** Write to the run summary (markdown rendered on the run page). */
async function writeSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  await appendFile(summaryFile, markdown + "\n");
}

/**
 * Build a minimal payload from the GitHub workflow context when the consumer
 * didn't pass one. Honest — only includes fields actually present on the run.
 */
function buildPayloadFromContext() {
  const env = process.env;
  return {
    source: "github_actions",
    github: {
      repository: env.GITHUB_REPOSITORY ?? null,
      ref: env.GITHUB_REF ?? null,
      sha: env.GITHUB_SHA ?? null,
      event_name: env.GITHUB_EVENT_NAME ?? null,
      actor: env.GITHUB_ACTOR ?? null,
      run_id: env.GITHUB_RUN_ID ?? null,
      run_attempt: env.GITHUB_RUN_ATTEMPT ?? null,
      workflow: env.GITHUB_WORKFLOW ?? null,
      job: env.GITHUB_JOB ?? null,
      server_url: env.GITHUB_SERVER_URL ?? "https://github.com",
    },
  };
}

/**
 * Parse the consumer-provided payload string. Accepts JSON object or JSON
 * object inside a heredoc-style string. Falls back to context-derived payload
 * if the input is blank.
 */
export function resolvePayload(rawInput, contextBuilder = buildPayloadFromContext) {
  const trimmed = (rawInput ?? "").trim();
  if (trimmed === "") return contextBuilder();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    throw new Error("payload JSON must be an object");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Decionis: input 'payload' is not valid JSON object: ${reason}`);
  }
}

const CHANGE_SUBJECT_SCHEMA = "decionis.change_subject/1";
const CHANGE_RISKS = new Set(["low", "medium", "high", "critical"]);

/**
 * A value the change subject may carry: printable, no control characters, no surrounding space,
 * at most `max` characters. The dossier signs the subject, so Decionis refuses anything else.
 */
function subjectText(value, max) {
  if (typeof value !== "string") return null;
  const cleaned = Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code > 0x1f && (code < 0x7f || code > 0x9f);
    })
    .join("")
    .trim()
    .slice(0, max)
    .trim();
  return cleaned === "" ? null : cleaned;
}

/**
 * The change this step makes, as `decionis.change_subject/1` (sent as `context.change`). Every
 * decision of one job attempt names the same `change_key`, so Decionis groups them into one change
 * record. Null when the run does not say which repository and run it is.
 */
export function buildChangeSubject(env = process.env, { environment, service, risk } = {}) {
  const repository = subjectText(env.GITHUB_REPOSITORY, 200);
  const runId = subjectText(env.GITHUB_RUN_ID, 64);
  if (!repository || !runId) return null;
  const attempt = subjectText(env.GITHUB_RUN_ATTEMPT, 16) ?? "1";
  const job = subjectText(env.GITHUB_JOB, 100) ?? "job";
  const actor = subjectText(env.GITHUB_ACTOR, 200);
  const workflow = subjectText(env.GITHUB_WORKFLOW, 128);
  const serverUrl = (subjectText(env.GITHUB_SERVER_URL, 200) ?? "https://github.com").replace(
    /\/+$/,
    "",
  );
  const targetEnvironment = subjectText(environment, 64);
  const targetService = subjectText(service, 128);
  const stated = subjectText(risk, 16)?.toLowerCase();
  const subject = {
    schema: CHANGE_SUBJECT_SCHEMA,
    surface: "github_actions",
    change_key: `github:${repository}:${runId}:${attempt}:${job}`.slice(0, 512),
    target: {
      system: "github",
      scope: repository,
      ...(targetEnvironment ? { environment: targetEnvironment } : {}),
      ...(targetService ? { service: targetService } : {}),
    },
    ...(actor
      ? {
          requester: {
            kind: "workflow",
            id: `github:${actor}`.slice(0, 256),
            namespace: "github",
            workflow: { name: workflow ?? job, run_id: runId },
          },
        }
      : {}),
    ...(stated && CHANGE_RISKS.has(stated) ? { risk: stated } : {}),
    ...(serverUrl.startsWith("https://")
      ? { links: { run_url: `${serverUrl}/${repository}/actions/runs/${runId}` } }
      : {}),
  };
  return subject;
}

/**
 * The evaluate-decision body. The change subject rides in `context.change` unless the caller's
 * payload already names a `change` of its own, which is then left as the caller sent it.
 */
export function buildEvaluateRequest({ orgId, workflowKey, payload, runMode, changeSubject }) {
  const sendSubject = Boolean(changeSubject) && !Object.hasOwn(payload, "change");
  return {
    org_id: orgId,
    workflow_key: workflowKey,
    payload,
    ...(sendSubject ? { context: { change: changeSubject } } : {}),
    mode: runMode === "shadow" ? "SHADOW" : "ENFORCE",
    source: "github_actions",
  };
}

/** A 400 that names `context.change`: the server does not accept this subject. */
export function isChangeSubjectRefusal(status, bodyText) {
  return status === 400 && typeof bodyText === "string" && bodyText.includes("context.change");
}

/**
 * Build the DECIONIS_POLICY.md descriptor that rides along with a decision.
 * Pure + testable: the content hash is the version handle — a changed file
 * yields a new sha256, so each policy revision is distinct and recorded.
 * Content over POLICY_FILE_INLINE_LIMIT is referenced by hash only (with
 * `truncated: true`) — never silently dropped.
 */
export function buildPolicySource(content, { path, ref = null } = {}) {
  const text = typeof content === "string" ? content : "";
  const bytes = Buffer.byteLength(text, "utf8");
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const inline = bytes <= POLICY_FILE_INLINE_LIMIT;
  return {
    type: "decionis_policy_md",
    path: path ?? null,
    ref: ref ?? null,
    sha256,
    bytes,
    truncated: !inline,
    ...(inline ? { content: text } : {}),
  };
}

/**
 * Read the repo-local policy file (default DECIONIS_POLICY.md at the workspace
 * root) and return its descriptor, or null if absent/unreadable. Never throws:
 * a missing or broken policy file must not fail the gate.
 */
export async function loadPolicyFile(relPath, { workspace, ref } = {}) {
  const rel = (relPath ?? "").trim();
  if (!rel) return null;
  const root = workspace ?? process.env.GITHUB_WORKSPACE ?? process.cwd();
  const full = isAbsolute(rel) ? rel : join(root, rel);
  try {
    const content = await readFile(full, "utf8");
    return buildPolicySource(content, { path: rel, ref: ref ?? null });
  } catch {
    return null;
  }
}

/**
 * Fold the friendly `action` label into the payload without clobbering an
 * explicit `action` field the caller already set. Returns a new object.
 */
export function applyActionLabel(payload, action) {
  const label = (action ?? "").trim();
  if (!label) return payload;
  if (payload && typeof payload === "object" && "action" in payload) return payload;
  return { ...payload, action: label };
}

/**
 * Decide whether the wrapped `run` command may execute.
 *
 * A verdict is not an execution grant. The caller must also supply the result
 * of a successful canonical pre-commit claim. Shadow is observational and can
 * never satisfy that requirement.
 */
export function shouldExecute(decision, runMode, claimEligible = false) {
  return (
    runMode === "enforce" && (decision ?? "").toLowerCase() === "allow" && claimEligible === true
  );
}

/** Normalize API protocol outcomes into the Action's stable public verdicts. */
export function normalizeDecision(value) {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (normalized === "APPROVE" || normalized === "ALLOW") return "allow";
  if (normalized === "REJECT" || normalized === "BLOCK" || normalized === "DENY") return "block";
  if (normalized === "REVIEW" || normalized === "REQUIRE_REVIEW") return "review";
  if (normalized === "ESCALATE") return "escalate";
  return normalized.toLowerCase();
}

/**
 * Classify an arbitrary command after dispatch. A nonzero exit cannot prove
 * that the command made no side effect, so it must not release replay scope as
 * FAILED. Only a clean exit is positive COMMITTED evidence.
 */
export function classifyCommandOutcome(exitCode) {
  return exitCode === 0 ? "COMMITTED" : "INDETERMINATE";
}

/** Run the gated command through the chosen shell, streaming its output. */
function executeCommand(command, shell, extraEnv = {}) {
  const sh = (shell || "bash").trim() === "sh" ? "sh" : "bash";
  const args = ["-e", "-c", command];
  return new Promise((resolve) => {
    const child = spawn(sh, args, { stdio: "inherit", env: { ...process.env, ...extraEnv } });
    child.on("close", (code, signal) =>
      resolve({
        exitCode: typeof code === "number" ? code : 1,
        outcome: typeof code !== "number" ? "INDETERMINATE" : classifyCommandOutcome(code),
        signal: signal ?? null,
      }),
    );
    child.on("error", (err) => {
      logError(`Decionis could not run the gated command: ${err.message}`);
      resolve({ exitCode: 1, outcome: "INDETERMINATE", signal: null });
    });
  });
}

function stableJsonStringify(value) {
  const canonicalize = (current) => {
    if (Array.isArray(current)) return current.map(canonicalize);
    if (!current || typeof current !== "object") return current;
    const normalized = {};
    for (const key of Object.keys(current).sort()) {
      if (current[key] !== undefined) normalized[key] = canonicalize(current[key]);
    }
    return normalized;
  };
  return JSON.stringify(canonicalize(value));
}

function executionIntentBinding(intent) {
  const { intent_hash: _hash, mode: _mode, evidence: _evidence, ...binding } = intent;
  void _hash;
  void _mode;
  void _evidence;
  return binding;
}

/** Build the exact command-bound request accepted by the canonical authority interface. */
export function buildCanonicalAuthorityRequest(
  { orgId, workflowKey, actionLabel, payload, runCommand, shell, grantAudience, changeSubject },
  { now = new Date(), intentId = randomUUID() } = {},
) {
  const repository = process.env.GITHUB_REPOSITORY ?? "unknown-repository";
  const sha = process.env.GITHUB_SHA ?? "unknown-ref";
  const endpoint = `${repository}@${sha}`;
  const binding = {
    protocol_version: "agent-safe.intent/1",
    tenant_id: orgId,
    intent_id: intentId,
    captured_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    actor: {
      id: (process.env.GITHUB_ACTOR || "github-actions").slice(0, 200),
      type: "CI_WORKFLOW",
      runtime: "github_actions",
    },
    action: {
      type: runCommand ? "github.run_command" : "github.execution",
      resource: `github:${endpoint}`,
      parameters: {
        workflow_key: workflowKey,
        ...(actionLabel ? { action: actionLabel } : {}),
        payload,
        ...(runCommand ? { command: runCommand, shell: shell || "bash" } : {}),
      },
    },
    context: {
      ...payload,
      ...(changeSubject && !Object.hasOwn(payload, "change") ? { change: changeSubject } : {}),
      decionis_github_action: { workflow_key: workflowKey, repository, sha },
    },
    downstream_target: {
      system: "github_actions",
      environment: grantAudience || "production",
      operation: runCommand ? "run_command" : "execution",
      endpoint,
    },
    policy_projection: {
      decision_type: workflowKey,
      transaction_type: null,
      workflow_key: workflowKey,
      channel: "github_actions",
    },
  };
  return {
    ...binding,
    intent_hash: `sha256:${createHash("sha256").update(stableJsonStringify(binding)).digest("hex")}`,
    mode: "ENFORCEMENT",
  };
}

/** A canonical authority response is grant-bearing, authoritative, and live. */
export function isCanonicalAuthorityEligible(authority, intent, nowMs = Date.now()) {
  const expiresAt =
    typeof authority?.execution_token_expires_at === "string"
      ? Date.parse(authority.execution_token_expires_at)
      : Number.NaN;
  return (
    authority?.protocol_version === "1.1" &&
    authority?.status === "ALLOW" &&
    authority?.should_execute === true &&
    authority?.authority_classification === "AUTHORITATIVE" &&
    authority?.execution_eligible === true &&
    authority?.mode === "ENFORCEMENT" &&
    authority?.action_hash === intent.intent_hash &&
    typeof authority?.execution_binding_digest === "string" &&
    /^sha256:[0-9a-f]{64}$/.test(authority.execution_binding_digest) &&
    typeof authority?.execution_token === "string" &&
    authority.execution_token.trim().length > 0 &&
    Number.isFinite(expiresAt) &&
    nowMs < expiresAt
  );
}

/** Validate the one-time claim at the last boundary before command dispatch. */
export function isCanonicalClaimEligible(claim, intent, authority, nowMs = Date.now()) {
  const leaseExpiresAt =
    typeof claim?.claim_lease_expires_at === "string"
      ? Date.parse(claim.claim_lease_expires_at)
      : Number.NaN;
  const validatedAt =
    typeof claim?.claim_validated_at === "string"
      ? Date.parse(claim.claim_validated_at)
      : Number.NaN;
  const evidenceRevalidatedAt =
    typeof claim?.evidence?.revalidated_at === "string"
      ? Date.parse(claim.evidence.revalidated_at)
      : null;
  const binding =
    claim?.claims?.binding &&
    typeof claim.claims.binding === "object" &&
    !Array.isArray(claim.claims.binding)
      ? claim.claims.binding
      : null;
  return (
    claim?.valid === true &&
    claim?.should_execute === true &&
    typeof claim?.claim_token === "string" &&
    claim.claim_token.trim().length > 0 &&
    Number.isFinite(leaseExpiresAt) &&
    Number.isFinite(validatedAt) &&
    validatedAt <= nowMs &&
    validatedAt < leaseExpiresAt &&
    (evidenceRevalidatedAt === null ||
      (Number.isFinite(evidenceRevalidatedAt) && evidenceRevalidatedAt <= validatedAt)) &&
    nowMs < leaseExpiresAt &&
    binding?.authority_protocol_version === "1.1" &&
    binding?.execution_binding_digest === authority?.execution_binding_digest &&
    binding?.intent_hash === intent.intent_hash &&
    binding?.execution_correlation_id === intent.intent_id &&
    claim?.claims?.decision_id === authority?.decision_id &&
    claim?.claims?.dossier_id === authority?.dossier_id
  );
}

/** Request a signed execution grant through the canonical authority interface. */
async function fetchExecutionGrant({ apiBaseUrl, apiKey, intent, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBaseUrl}/v1/authority/enforce-and-bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
        "x-decionis-source": "github_actions",
        "idempotency-key": intent.intent_id,
      },
      body: JSON.stringify(intent),
      signal: controller.signal,
    });
    if (!res.ok) {
      logNotice(`Execution grant not issued (HTTP ${res.status}).`);
      return null;
    }
    return await res.json();
  } catch (err) {
    logNotice(`Execution grant request failed: ${err instanceof Error ? err.message : err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Atomically claim and revalidate a canonical grant immediately before execution. */
async function claimExecutionGrant({ apiBaseUrl, apiKey, intent, authority, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBaseUrl}/v1/execution/claim-token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
        "x-decionis-source": "github_actions",
      },
      body: JSON.stringify({
        execution_token: authority.execution_token,
        intent_hash: intent.intent_hash,
        intent: executionIntentBinding(intent),
        consumed_by: intent.actor.id,
        commit_correlation_id: intent.intent_id,
      }),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      logNotice(`Execution grant claim rejected (HTTP ${res.status}).`);
      return null;
    }
    return body;
  } catch (err) {
    logNotice(`Execution grant claim failed: ${err instanceof Error ? err.message : err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Record the owned command's terminal outcome against its exact live claim. */
export async function finalizeExecutionGrant({
  apiBaseUrl,
  apiKey,
  intent,
  authority,
  claim,
  outcome,
  downstreamEvidence,
  timeoutMs,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBaseUrl}/v1/execution/finalize-token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
        "x-decionis-source": "github_actions",
      },
      body: JSON.stringify({
        execution_token: authority.execution_token,
        claim_token: claim.claim_token,
        outcome,
        commit_correlation_id: intent.intent_id,
        downstream_evidence: downstreamEvidence,
      }),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    const durablyRecorded =
      body?.finalized === true ||
      (body?.outcome === "INDETERMINATE" && body?.evidence_durably_queued === true);
    return {
      durablyRecorded,
      finalized: body?.finalized === true,
      outcome: typeof body?.outcome === "string" ? body.outcome : null,
      reasonCodes: Array.isArray(body?.reason_codes) ? body.reason_codes : [],
    };
  } catch (err) {
    logNotice(`Execution finalization failed: ${err instanceof Error ? err.message : err}`);
    return {
      durablyRecorded: false,
      finalized: false,
      outcome: null,
      reasonCodes: ["EXECUTION_FINALIZATION_UNAVAILABLE"],
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Decide whether a given verdict should fail the step under the configured mode. */
export function shouldFail(decision, failOn, runMode) {
  if (runMode === "shadow") return false;
  const d = (decision ?? "").toLowerCase();
  if (failOn === "never") return false;
  if (failOn === "block") return d === "block" || d === "deny" || d === "denied";
  if (failOn === "escalate") return d === "escalate" || d === "review";
  if (failOn === "block_or_escalate") {
    return d === "block" || d === "deny" || d === "denied" || d === "escalate" || d === "review";
  }
  // Unknown fail-on values are treated as the default (block).
  return d === "block" || d === "deny" || d === "denied";
}

/** Build the canonical public verify URL (with `?sig=` for the OG card). */
export function buildVerifyUrl(siteBase, dossierId, signature) {
  const base = siteBase.replace(/\/$/, "");
  const id = encodeURIComponent(dossierId);
  if (signature) {
    const sig = encodeURIComponent(signature);
    return `${base}/verify/decision-dossiers/${id}?sig=${sig}&source=github_actions`;
  }
  return `${base}/verify/decision-dossiers/${id}?source=github_actions`;
}

// ───────────────────────── Growth / virality surface ─────────────────────────
// The PR comment, the run summary, and the embeddable badge are the surfaces
// every reviewer and downstream repo sees. They carry a signed verify link plus
// soft attribution back to the action so adoption compounds (each governed repo
// becomes a billboard). Attribution is on by default but a single input turns
// it off for teams that want a bare comment.

const ACTION_URL = "https://github.com/decionis/govern";
const BRAND_URL = "https://decionis.com";
const COMMENT_MARKER = "<!-- decionis-govern -->";

/** Map a raw verdict to display theme + shields.io color (no leading #). */
export function verdictTheme(decision) {
  const d = (decision ?? "").toLowerCase();
  if (d === "allow") return { emoji: "✅", label: "Allowed", color: "2ea043" };
  if (d === "block" || d === "deny" || d === "denied")
    return { emoji: "🛑", label: "Blocked", color: "d1242f" };
  if (d === "escalate" || d === "review")
    return { emoji: "⚠️", label: "Escalate", color: "bf8700" };
  if (d === "restrain" || d === "restrained")
    return { emoji: "✋", label: "Restrained", color: "9a6700" };
  return { emoji: "🛡️", label: decision || "Unknown", color: "6D28D9" };
}

/** Verdict shield image URL — rendered at the top of the PR comment + summary. */
export function verdictBadgeUrl(decision) {
  const t = verdictTheme(decision);
  return `https://img.shields.io/badge/Decionis-${encodeURIComponent(
    t.label,
  )}-${t.color}?style=for-the-badge&logo=shield&logoColor=white`;
}

/**
 * The embeddable "Governed by Decionis" badge — the viral artifact. Devs drop
 * it into their own README; every adopting repo links back to the action.
 * When a verify URL is available it links to the live signed proof.
 */
export function governedByBadgeMarkdown(linkUrl = ACTION_URL) {
  const img =
    "https://img.shields.io/badge/Governed%20by-Decionis-6D28D9?logo=shield&logoColor=white";
  return `[![Governed by Decionis](${img})](${linkUrl})`;
}

/**
 * Build the PR comment body. Pure + testable. Carries a hidden marker so the
 * comment is updated in place (no comment spam across pushes).
 */
export function buildPrCommentBody({
  decision,
  dossierId,
  verifyUrl,
  policyVersion,
  reasonCode,
  runMode,
  failOn,
  actionLabel = "",
  showAttribution = true,
}) {
  const t = verdictTheme(decision);
  const heading = actionLabel
    ? `### ${t.emoji} Action gate · \`${actionLabel}\` — ${t.label}`
    : `### ${t.emoji} Governed step — ${t.label}`;
  const rows = [
    `| **Verdict** | \`${decision || "unknown"}\` |`,
    policyVersion ? `| **Policy** | \`${policyVersion}\` |` : "",
    reasonCode ? `| **Reason** | \`${reasonCode}\` |` : "",
    dossierId ? `| **Dossier** | \`${dossierId}\` |` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const modeNote =
    runMode === "shadow"
      ? "> 🟣 **Shadow mode** — observational only. It cannot authorize a wrapped command."
      : `> Enforcing — this check fails the run on \`${failOn}\`.`;

  const lines = [
    COMMENT_MARKER,
    `<img alt="Decionis verdict: ${t.label}" src="${verdictBadgeUrl(decision)}" />`,
    "",
    heading,
    "",
    "| | |",
    "| --- | --- |",
    rows,
    "",
    verifyUrl
      ? `**[🔎 Verify this decision →](${verifyUrl})** — signed, tamper-evident proof.`
      : "",
    "",
    modeNote,
  ];

  if (showAttribution) {
    lines.push(
      "",
      "---",
      `<sub>🛡️ Governed by <a href="${BRAND_URL}/?source=gha_pr_comment">Decionis</a> — ` +
        `a runtime guardrail for autonomous AI agents &amp; CI/CD: gate deploys, migrations &amp; ` +
        `infra changes before they execute. ` +
        `<a href="${BRAND_URL}/quickstart?source=gha_pr_comment">Start in shadow mode in 30s →</a> ` +
        `(<a href="${ACTION_URL}"><code>decionis/govern</code></a>)</sub>`,
    );
  }

  return lines.join("\n");
}

const GH_HEADERS = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

/** Find a previously-posted Decionis comment on the PR (by hidden marker). */
async function findDecionisCommentId(repoFullName, prNumber, githubToken) {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repoFullName}/issues/${prNumber}/comments?per_page=100`,
      { headers: GH_HEADERS(githubToken) },
    );
    if (!res.ok) return null;
    const comments = await res.json();
    if (!Array.isArray(comments)) return null;
    const existing = comments.find(
      (c) => typeof c?.body === "string" && c.body.includes(COMMENT_MARKER),
    );
    return existing?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Upsert the PR comment: update our existing comment in place if present,
 * otherwise create one. Sticky-by-marker so re-runs never spam the thread —
 * a noisy bot is an uninstalled bot.
 */
async function upsertPrComment(repoFullName, prNumber, githubToken, body) {
  if (!repoFullName || !prNumber || !githubToken) return false;
  try {
    const existingId = await findDecionisCommentId(repoFullName, prNumber, githubToken);
    const url = existingId
      ? `https://api.github.com/repos/${repoFullName}/issues/comments/${existingId}`
      : `https://api.github.com/repos/${repoFullName}/issues/${prNumber}/comments`;
    const res = await fetch(url, {
      method: existingId ? "PATCH" : "POST",
      headers: GH_HEADERS(githubToken),
      body: JSON.stringify({ body }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function maybeCommentPr({
  enabled,
  decision,
  dossierId,
  verifyUrl,
  policyVersion,
  reasonCode,
  runMode,
  failOn,
  actionLabel,
  showAttribution,
}) {
  if (!enabled) return;
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return;
  const repoFullName = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const githubToken = process.env.GITHUB_TOKEN;
  if (!repoFullName || !eventPath || !githubToken) return;
  let prNumber = null;
  try {
    const event = JSON.parse(await readFile(eventPath, "utf8"));
    prNumber = event?.pull_request?.number ?? event?.number ?? null;
  } catch {
    return;
  }
  if (!prNumber) return;
  const body = buildPrCommentBody({
    decision,
    dossierId,
    verifyUrl,
    policyVersion,
    reasonCode,
    runMode,
    failOn,
    actionLabel,
    showAttribution,
  });
  await upsertPrComment(repoFullName, prNumber, githubToken, body);
}

async function main() {
  const apiKey = getInput("api-key", { required: true });
  const orgId = getInput("org-id", { required: true });
  const workflowKey = getInput("workflow-key", { required: true });
  const actionLabel = getInput("action").trim();
  const payload = applyActionLabel(resolvePayload(getInput("payload")), actionLabel);
  const failOnRaw = (getInput("fail-on") || "block").trim().toLowerCase();
  const failOn = FAIL_MODES.has(failOnRaw) ? failOnRaw : "block";
  const runModeRaw = (getInput("mode") || "enforce").trim().toLowerCase();
  const runMode = RUN_MODES.has(runModeRaw) ? runModeRaw : "enforce";
  const commentPr = getBooleanInput("comment-pr", false);
  const showAttribution = getBooleanInput("show-attribution", true);
  const runCommand = getInput("run");
  const shell = getInput("shell") || "bash";
  const requestGrant = getBooleanInput("request-grant", false);
  const grantAudience = getInput("grant-audience").trim();
  const apiBaseUrl = (getInput("api-base-url") || "https://api.decionis.com").replace(/\/$/, "");
  const siteBaseUrl = (getInput("site-base-url") || "https://decionis.com").replace(/\/$/, "");
  const timeoutMs = Number(getInput("request-timeout-ms") || "20000") || 20000;
  // The change record: every decision of this job attempt names one change.
  let changeSubject = getBooleanInput("change-record", true)
    ? buildChangeSubject(process.env, {
        environment: getInput("environment"),
        service: getInput("service"),
        risk: getInput("risk"),
      })
    : null;

  // DECIONIS_POLICY.md convention: read the repo-local policy file (default
  // `DECIONIS_POLICY.md` at the workspace root) and inject it into the decision
  // so the gate evaluates with — and the dossier records — your repo's policy.
  // A YAML file is also accepted: with the default path, `.yaml`/`.yml`
  // siblings are tried too. Set `policy-file: ""` to disable. Missing/unreadable
  // file never fails the gate.
  const policyFilePath = getInput("policy-file").trim();
  const policyEnforce = getBooleanInput("policy-enforce", false);
  const policyCandidates =
    policyFilePath === "DECIONIS_POLICY.md"
      ? ["DECIONIS_POLICY.md", "DECIONIS_POLICY.yaml", "DECIONIS_POLICY.yml"]
      : policyFilePath
        ? [policyFilePath]
        : [];
  let policySource = null;
  for (const candidate of policyCandidates) {
    policySource = await loadPolicyFile(candidate, { ref: process.env.GITHUB_SHA ?? null });
    if (policySource) break;
  }
  if (policySource) {
    // Opt-in GitOps enforcement: compiles the file's structured `decionis`
    // rules block into an ACTIVE enforced policy bundle server-side.
    if (policyEnforce) policySource.enforce = true;
    payload.decionis_policy = policySource;
    await setOutput("policy-sha256", policySource.sha256);
    await setOutput("policy-path", policySource.path ?? "");
    await setOutput("policy-enforced", policyEnforce ? "true" : "false");
    logGroup(
      "Decionis policy file",
      `path=${policySource.path} sha256=${policySource.sha256} bytes=${policySource.bytes}${policySource.truncated ? " (referenced by hash; over inline limit)" : ""}`,
    );
  }

  let requestBody = buildEvaluateRequest({ orgId, workflowKey, payload, runMode, changeSubject });

  logGroup(
    "Decionis evaluate-decision request",
    JSON.stringify(
      {
        url: `${apiBaseUrl}/v1/protocol/evaluate-decision`,
        org_id: orgId,
        workflow_key: workflowKey,
        mode: requestBody.mode,
        fail_on: failOn,
        payload_keys: Object.keys(payload),
        change_key: requestBody.context?.change?.change_key ?? null,
      },
      null,
      2,
    ),
  );

  const evaluate = async (body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${apiBaseUrl}/v1/protocol/evaluate-decision`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          "x-decionis-source": "github_actions",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };
  let response = await evaluate(requestBody);

  if (!response.ok && requestBody.context?.change) {
    const text = await response
      .clone()
      .text()
      .catch(() => "");
    // A server that does not accept this subject still decides; the gate never fails on it.
    if (isChangeSubjectRefusal(response.status, text)) {
      logNotice(
        `Decionis did not accept the change subject (${text.slice(0, 300)}); deciding without a change record.`,
      );
      changeSubject = null;
      requestBody = buildEvaluateRequest({ orgId, workflowKey, payload, runMode, changeSubject });
      response = await evaluate(requestBody);
    }
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    logError(`Decionis API returned ${response.status}: ${text.slice(0, 600)}`);
    throw new Error(`Decionis evaluate-decision failed (${response.status})`);
  }

  const data = await response.json();
  const decision = normalizeDecision(data?.decision ?? data?.outcome);
  const dossierId = String(data?.dossier_id ?? data?.dossier?.dossier_id ?? "");
  const signature = data?.verification?.signature ?? data?.signature ?? null;
  const policyVersion = data?.policy_version ?? data?.dossier?.policy_version ?? null;
  const reasonCode =
    (Array.isArray(data?.reason_codes) && data.reason_codes[0]) ?? data?.reason_code ?? null;
  const verifyUrl = dossierId ? buildVerifyUrl(siteBaseUrl, dossierId, signature) : "";
  const badgeMarkdown = governedByBadgeMarkdown(verifyUrl || ACTION_URL);

  await Promise.all([
    setOutput("decision", decision),
    setOutput("dossier-id", dossierId),
    setOutput("verify-url", verifyUrl),
    setOutput("policy-version", policyVersion ?? ""),
    setOutput("reason-code", reasonCode ?? ""),
    setOutput("badge-markdown", badgeMarkdown),
  ]);

  const theme = verdictTheme(decision);
  await writeSummary(
    [
      `## ${theme.emoji} Decionis Action Gate${actionLabel ? ` · \`${actionLabel}\`` : ""}: ${theme.label}`,
      "",
      `<img alt="Decionis verdict: ${theme.label}" src="${verdictBadgeUrl(decision)}" />`,
      "",
      "| | |",
      "| --- | --- |",
      `| **Verdict** | \`${decision || "unknown"}\` |`,
      `| **Policy** | \`${policyVersion ?? "—"}\` |`,
      reasonCode ? `| **Reason** | \`${reasonCode}\` |` : "",
      dossierId ? `| **Dossier** | \`${dossierId}\` |` : "",
      `| **Mode** | \`${runMode}\`${runMode === "shadow" ? " — observational; no wrapped execution authority" : ` · fail-on \`${failOn}\``} |`,
      "",
      verifyUrl
        ? `**[🔎 Verify this decision →](${verifyUrl})** — signed, tamper-evident proof.`
        : "",
      "",
      "<details><summary>📌 Add the “Governed by Decionis” badge to your README</summary>",
      "",
      "```markdown",
      governedByBadgeMarkdown(),
      "```",
      "",
      `Gate your own deploys, releases, and infra changes → [**decionis/govern**](${ACTION_URL})`,
      "</details>",
    ]
      .filter(Boolean)
      .join("\n"),
  );

  if (decision) logNotice(`Decionis verdict: ${decision} (dossier ${dossierId || "—"})`);

  await maybeCommentPr({
    enabled: commentPr,
    decision,
    dossierId,
    verifyUrl,
    policyVersion,
    reasonCode,
    runMode,
    failOn,
    actionLabel,
    showAttribution,
  });

  // ── Execution Authority Interface ───────────────────────────────────────
  // A verdict is evidence, not a grant. Wrapped commands always take the
  // canonical exact-action path and atomically claim immediately before the
  // shell boundary. `request-grant` retains its output-only use for workflows
  // whose downstream target performs the claim itself.
  const grantEnv = {};
  let canonicalIntent = null;
  let canonicalAuthority = null;
  let executionClaim = null;
  if ((requestGrant || Boolean(runCommand)) && decision === "allow" && runMode === "enforce") {
    canonicalIntent = buildCanonicalAuthorityRequest({
      orgId,
      workflowKey,
      actionLabel,
      payload,
      runCommand,
      shell,
      grantAudience,
      changeSubject,
    });
    canonicalAuthority = await fetchExecutionGrant({
      apiBaseUrl,
      apiKey,
      timeoutMs,
      intent: canonicalIntent,
    });
    if (isCanonicalAuthorityEligible(canonicalAuthority, canonicalIntent)) {
      await setOutput("execution-grant", canonicalAuthority.execution_token);
      await setOutput("grant-expires-at", canonicalAuthority.execution_token_expires_at);
      grantEnv.DECIONIS_EXECUTION_GRANT = canonicalAuthority.execution_token;
      grantEnv.DECIONIS_EXECUTION_CORRELATION_ID = canonicalIntent.intent_id;
      logNotice(
        `Execution grant issued (expires ${canonicalAuthority.execution_token_expires_at}).`,
      );
      if (runCommand) {
        executionClaim = await claimExecutionGrant({
          apiBaseUrl,
          apiKey,
          timeoutMs,
          intent: canonicalIntent,
          authority: canonicalAuthority,
        });
        if (isCanonicalClaimEligible(executionClaim, canonicalIntent, canonicalAuthority)) {
          grantEnv.DECIONIS_EXECUTION_CLAIM_TOKEN = executionClaim.claim_token;
          grantEnv.DECIONIS_EXECUTION_CLAIM_LEASE_EXPIRES_AT =
            executionClaim.claim_lease_expires_at;
        }
      }
    }
  }

  // ── Enforcing path ──────────────────────────────────────────────────────
  // When a `run` command is supplied, Decionis OWNS the execution: the command
  // runs through this Action, so it cannot execute without a canonical grant
  // and live pre-commit claim. Shadow is observational and therefore cannot
  // run a wrapped command; use the advisory path for shadow telemetry.
  if (runCommand) {
    const initiallyClaimEligible =
      canonicalIntent !== null &&
      canonicalAuthority !== null &&
      isCanonicalClaimEligible(executionClaim, canonicalIntent, canonicalAuthority);
    if (!shouldExecute(decision, runMode, initiallyClaimEligible)) {
      await setOutput("executed", "false");
      logError(
        `Decionis BLOCKED execution: no live canonical pre-commit claim (verdict=${decision}, mode=${runMode}). The gated command was NOT run. Dossier: ${dossierId}`,
      );
      process.exit(1);
    }
    // Output persistence is I/O and may consume a short lease. Recheck after
    // every await, immediately before the synchronous spawn boundary.
    await setOutput("executed", "true");
    const claimStillLive = isCanonicalClaimEligible(
      executionClaim,
      canonicalIntent,
      canonicalAuthority,
    );
    if (!claimStillLive) {
      await setOutput("executed", "false");
      logError("Decionis BLOCKED execution: the claim lease expired during step setup.");
      process.exit(1);
    }
    logNotice("Decionis authority claimed — running the exact bound command.");
    const execution = await executeCommand(runCommand, shell, grantEnv);
    const finalization = await finalizeExecutionGrant({
      apiBaseUrl,
      apiKey,
      intent: canonicalIntent,
      authority: canonicalAuthority,
      claim: executionClaim,
      outcome: execution.outcome,
      downstreamEvidence: {
        executor: "decionis_github_action",
        exit_code: execution.exitCode,
        signal: execution.signal,
      },
      timeoutMs,
    });
    if (!finalization.durablyRecorded || finalization.outcome !== execution.outcome) {
      logError(
        `Decionis could not close execution evidence (requested=${execution.outcome}, recorded=${finalization.outcome ?? "none"}, reasons=${finalization.reasonCodes.join(",")}).`,
      );
      process.exit(execution.exitCode === 0 ? 1 : execution.exitCode);
    }
    process.exit(execution.exitCode);
  }

  // ── Advisory path (no `run`) ────────────────────────────────────────────
  // Verdict-only: sets outputs for a downstream `if:`. Note this guard is
  // advisory and can be removed — prefer the `run` wrapper above to enforce.
  if (shouldFail(decision, failOn, runMode)) {
    logError(
      `Decionis blocked this step (verdict=${decision}, fail-on=${failOn}, mode=${runMode}). Dossier: ${dossierId}`,
    );
    process.exit(1);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === new URL(process.argv[1], "file://").href;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    logError(`Decionis Action failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
