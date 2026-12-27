import assert from "node:assert/strict";
import { test } from "node:test";
import { ReportOutputs } from "../src/ReportOutputs";

test("the record maps onto the step's output variables", () => {
  const report = {
    version: "agent-safe.govern-report/1",
    mode: "ENFORCEMENT",
    intent: { id: "int_1", hash: "h".repeat(64) },
    decision: { verdict: "ALLOW", decision_id: "dec_1", dossier_id: "dos_1", reason_codes: ["R1", "R2"], policy_version: "7", fail_closed: false, verification_url: "https://v.example/1", asked: true },
    policy: { path: "DECIONIS_POLICY.md", sha256: "p".repeat(64) },
    command: { line: "./deploy.sh", executed: true, exit_code: 0, outcome: "COMMITTED", finalization: "RECORDED", claimed: true },
    exit: 0,
  };
  const outputs = new Map(ReportOutputs.fromJson(JSON.stringify(report, null, 2) + "\n"));
  assert.equal(outputs.get("decision"), "ALLOW");
  assert.equal(outputs.get("decision_id"), "dec_1");
  assert.equal(outputs.get("dossier_id"), "dos_1");
  assert.equal(outputs.get("verify_url"), "https://v.example/1");
  assert.equal(outputs.get("reason_codes"), "R1,R2");
  assert.equal(outputs.get("mode"), "ENFORCEMENT");
  assert.equal(outputs.get("fail_closed"), "false");
  assert.equal(outputs.get("executed"), "true");
  assert.equal(outputs.get("claimed"), "true");
  assert.equal(outputs.get("exit_code"), "0");
  assert.equal(outputs.get("outcome"), "COMMITTED");
  assert.equal(outputs.get("policy_sha256"), "p".repeat(64));
});

test("a run that never asked Decionis has an empty decision", () => {
  const outputs = new Map(ReportOutputs.fromJson(JSON.stringify({ mode: "SHADOW", decision: { verdict: "ALLOW", asked: false, fail_closed: false } })));
  assert.equal(outputs.get("decision"), "");
  assert.equal(outputs.get("executed"), "");
});
