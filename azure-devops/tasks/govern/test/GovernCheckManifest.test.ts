import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const AZURE = resolve(__dirname, "..", "..", "..", "..");
const read = (path: string) => JSON.parse(readFileSync(resolve(AZURE, path), "utf8"));

test("the check is a server task that posts to /v1/govern/checks in callback mode", () => {
  const task = read("tasks/governcheck/task.json");
  assert.deepEqual(task.runsOn, ["Server", "ServerGate"]);
  const execute = task.execution.HttpRequest.Execute;
  assert.equal(execute.EndpointId, "$(connection)");
  assert.equal(execute.EndpointUrl, "$(endpoint.url)/v1/govern/checks");
  assert.equal(execute.Method, "POST");
  assert.equal(execute.WaitForCompletion, "true");

  // Once the agentless host fills in its macros, both templates must be JSON.
  const fill = (template: string) => template.replace("$(payload)", '{"service":"api"}').replace(/\$\([^)]*\)/g, "value");
  const headers = JSON.parse(fill(execute.Headers));
  for (const name of ["PlanUrl", "ProjectId", "HubName", "PlanId", "JobId", "TaskInstanceId", "AuthToken"]) {
    assert.ok(headers[name], `callback header ${name}`);
  }
  const body = JSON.parse(fill(execute.Body));
  assert.equal(body.schema_version, "govern.check-request/1");
  assert.deepEqual(Object.keys(body.run), ["collection_uri", "project_id", "build_id", "stage_id", "stage_attempt"]);
  assert.deepEqual(body.payload, { service: "api" });
});

test("the extension's tasks and connection fit together", () => {
  const manifest = read("vss-extension.json");
  const govern = read("tasks/govern/task.json");
  assert.equal(manifest.public, false);
  assert.deepEqual(manifest.categories, ["Azure Pipelines"]);
  const endpoint = manifest.contributions.find((c: { type: string }) => c.type === "ms.vss-endpoint.service-endpoint-type");
  assert.equal(endpoint.properties.name, "decionis");
  assert.equal(endpoint.properties.url.value, "https://api.decionis.com");
  assert.equal(endpoint.properties.inputDescriptors[0].id, "workspaceId");
  const scheme = endpoint.properties.authenticationSchemes[0];
  assert.equal(scheme.inputDescriptors[0].id, "apitoken");
  assert.equal(scheme.inputDescriptors[0].isConfidential, true);
  assert.equal(govern.inputs.find((i: { name: string }) => i.name === "connection").type, "connectedService:decionis");
  assert.equal(govern.minimumAgentVersion, "4.265.1");
  assert.deepEqual(Object.keys(govern.execution), ["Node24"]);
  const mode = govern.inputs.find((i: { name: string }) => i.name === "mode");
  assert.equal(mode.defaultValue, "enforce");
});
