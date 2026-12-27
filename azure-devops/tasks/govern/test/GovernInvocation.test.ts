import assert from "node:assert/strict";
import { test } from "node:test";
import { Connection, GovernInvocation, InputReader } from "../src/GovernInvocation";

function inputs(values: Record<string, string>): InputReader {
  return {
    get: (name) => values[name],
    getBool: (name, fallback) => (values[name] === undefined || values[name] === "" ? fallback : values[name] === "true"),
  };
}

const connection: Connection = { url: "https://api.decionis.com/", apiKey: "dk_test_key", workspaceId: "00000000-0000-0000-0000-000000000001" };

function build(values: Record<string, string>, extra: Partial<Parameters<typeof GovernInvocation.build>[0]> = {}) {
  return GovernInvocation.build({ inputs: inputs(values), connection, tempDir: "/tmp/agent", defaultWorkingDirectory: "/work/s", ...extra });
}

test("the inputs and the connection become govern's variables", () => {
  const invocation = build({
    command: "run",
    mode: "enforce",
    action: "production-deploy",
    environment: "production",
    run: "./scripts/deploy.sh",
    payload: '{"service":"api"}',
    resource: "service:api",
    escalation: "managed",
    approverRole: "RELEASE_MANAGER",
    shell: "auto",
  });
  assert.equal(invocation.subcommand, "run");
  assert.deepEqual(invocation.args, []);
  assert.equal(invocation.cwd, "/work/s");
  assert.equal(invocation.env.DECIONIS_API_URL, "https://api.decionis.com");
  assert.equal(invocation.env.DECIONIS_API_KEY, "dk_test_key");
  assert.equal(invocation.env.DECIONIS_TENANT_ID, "00000000-0000-0000-0000-000000000001");
  assert.equal(invocation.env.GOVERN_MODE, "enforce");
  assert.equal(invocation.env.GOVERN_ACTION, "production-deploy");
  assert.equal(invocation.env.GOVERN_ENVIRONMENT, "production");
  assert.equal(invocation.env.GOVERN_RUN, "./scripts/deploy.sh");
  assert.equal(invocation.env.GOVERN_PAYLOAD, '{"service":"api"}');
  assert.equal(invocation.env.GOVERN_RESOURCE, "service:api");
  assert.equal(invocation.env.GOVERN_ESCALATION, "managed");
  assert.equal(invocation.env.GOVERN_APPROVER_ROLE, "RELEASE_MANAGER");
  assert.equal(invocation.env.GOVERN_SHELL, "");
  assert.equal(invocation.env.GOVERN_FAIL_ON, "block");
  assert.equal(invocation.env.GOVERN_AI, "on");
  assert.equal(invocation.env.GOVERN_COMMENT, "false");
  assert.equal(invocation.env.GOVERN_WORKSPACE, "/work/s");
  assert.match(invocation.env.GOVERN_REPORT, /^\/tmp\/agent\/govern-report-[0-9a-f]{12}\.json$/);
  assert.equal(invocation.reportPath, invocation.env.GOVERN_REPORT);
  assert.deepEqual(invocation.secrets, ["dk_test_key"]);
  assert.equal("GOVERN_HOST" in invocation.env, false, "govern detects the host itself");
});

test("the default mode is enforce, and enforce without a key or workspace refuses", () => {
  assert.equal(build({}).mode, "enforce");
  assert.throws(
    () => GovernInvocation.build({ inputs: inputs({}), connection: { ...connection, apiKey: "" }, tempDir: "/t", defaultWorkingDirectory: "/w" }),
    /enforce mode needs/,
  );
  assert.throws(
    () => GovernInvocation.build({ inputs: inputs({}), connection: { ...connection, workspaceId: " " }, tempDir: "/t", defaultWorkingDirectory: "/w" }),
    /enforce mode needs/,
  );
  const shadow = GovernInvocation.build({ inputs: inputs({ mode: "shadow" }), connection: { ...connection, apiKey: "" }, tempDir: "/t", defaultWorkingDirectory: "/w" });
  assert.equal(shadow.env.GOVERN_MODE, "shadow");
  assert.deepEqual(shadow.secrets, []);
});

test("the job token reaches govern only when the step comments", () => {
  const silent = build({}, { accessToken: "job-token" });
  assert.equal(silent.env.SYSTEM_ACCESSTOKEN, "", "cleared, so an inherited one is not passed either");
  const commenting = build({ comment: "true" }, { accessToken: "job-token" });
  assert.equal(commenting.env.GOVERN_COMMENT, "true");
  assert.equal(commenting.env.SYSTEM_ACCESSTOKEN, "job-token");
  assert.deepEqual(commenting.secrets, ["dk_test_key", "job-token"]);
});

test("terraform passes its own arguments and no run line", () => {
  const invocation = build({ command: "terraform", run: "ignored", arguments: '--plan tfplan --dir "infra/prod"', action: "terraform-apply" });
  assert.equal(invocation.subcommand, "terraform");
  assert.equal(invocation.env.GOVERN_RUN, "");
  assert.equal(invocation.argumentLine, '--plan tfplan --dir "infra/prod"');
});

test("a cleared policy file is sent as an empty flag, since an empty variable means unset", () => {
  assert.deepEqual(build({ policyFile: "" }).args, ["--policy-file="]);
  assert.deepEqual(build({ policyFile: "DECIONIS_POLICY.md" }).args, []);
  assert.equal(build({ policyFile: "DECIONIS_POLICY.md" }).env.GOVERN_POLICY_FILE, "DECIONIS_POLICY.md");
});

test("bad inputs are refused before anything is downloaded", () => {
  assert.throws(() => build({ mode: "audit" }), /mode must be/);
  assert.throws(() => build({ command: "deploy" }), /command must be/);
  assert.throws(() => build({ payload: "[1,2]" }), /JSON object/);
  assert.throws(() => build({ payload: "{not json" }), /JSON object/);
  assert.throws(() => build({ failOn: "sometimes" }), /failOn must be/);
  assert.throws(() => build({ ai: "maybe" }), /ai must be/);
  assert.throws(() => build({ shell: "zsh" }), /shell must be/);
  assert.throws(
    () => GovernInvocation.build({ inputs: inputs({}), connection: { ...connection, url: "http://api.example" }, tempDir: "/t", defaultWorkingDirectory: "/w" }),
    /must be https/,
  );
});

test("approvers are only sent with a managed escalation", () => {
  const invocation = build({ escalation: "none", approver: "someone@example.com" });
  assert.equal(invocation.env.GOVERN_APPROVER, "");
});
