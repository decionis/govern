# Govern for Azure DevOps

**Status: Planned.** The Decionis Govern extension isn't on the Visual Studio Marketplace yet. Until
it is, use [the Invoke REST API check](#without-the-extension-the-invoke-rest-api-check), which
needs no extension once Decionis serves `/v1/govern/checks`.

Decionis decides whether a pipeline step may run before it runs: **ALLOW**, **ESCALATE** or
**BLOCK**, with a signed Decision Dossier of every verdict. The extension adds three things to
Azure Pipelines:

| Piece | What it does | Binds the command? |
| --- | --- | --- |
| `Govern@2` task | Runs your command through the pinned `govern` binary. In enforce mode the command runs only on an ALLOW whose single-use grant this step claimed. With `command: terraform`, the grant is bound to the saved plan's SHA-256. | Yes |
| Govern check | A check on an environment or a service connection. Decionis decides, then passes, fails or holds the stage. ESCALATE waits for a named person's approval. | No. It approves the stage's access to the resource. |
| `Decionis` service connection | Holds the API URL, the workspace id and the API key, so pipelines never see the key. | — |

Only `govern run` and `govern terraform` bind the exact command to a grant. The check decides
whether a stage may start; what the stage then runs is up to the stage. Use both for a production
deploy: the check holds the stage for approval, and the task binds the deploy command.

## Before you start

You need a Decionis API key and the workspace id it belongs to. Create both at
[decionis.com/start](https://decionis.com/start?source=azure_devops&cta=get_keys); the workspace id
is a UUID on the same page as the key.

## Install

1. In **Organization settings › Extensions**, open **Shared with me**, select **Decionis Govern**
   and install it. While the extension is private it shows up only in organizations it's shared
   with.
2. In **Project settings › Service connections**, select **New service connection › Decionis**:
   - **API URL**: keep `https://api.decionis.com`.
   - **Workspace id**: the UUID from your workspace.
   - **API key**: the key. Azure DevOps stores it as a secret and never shows it again.
   - Name it, for example `decionis`, and grant access to the pipelines that need it.

### The service connection

The task reads the URL, the workspace id and the key from the connection and passes them to
`govern` as `DECIONIS_API_URL`, `DECIONIS_TENANT_ID` and `DECIONIS_API_KEY`. The check sends the
key as `Authorization: Bearer <key>`. Neither ever writes the key to the log.

## The Govern task

Enforce first: the deploy runs only on an ALLOW.

```yaml
# azure-pipelines.yml
trigger:
  branches:
    include: [main]

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self

  - task: Govern@2
    name: govern
    displayName: Govern the production deploy
    inputs:
      connection: decionis
      action: production-deploy
      environment: production
      payload: '{"service":"api"}'
      run: ./scripts/deploy.sh # runs only on an ALLOW whose grant this step claimed

  - script: echo "$(govern.decision) $(govern.dossier_id) $(govern.outcome)"
    condition: always()
    displayName: Show the verdict
```

Then watch a second path in shadow, where the command runs at once and the verdict is recorded
beside it. A shadow step never fails because of the verdict, so you can see what Decionis would do
before you enforce it.

```yaml
  - task: Govern@2
    displayName: What would Decionis say?
    inputs:
      connection: decionis
      mode: shadow
      action: database-migration
      environment: production
      run: ./scripts/migrate.sh
      comment: true # posts the verdict on the pull request; see the permission below
```

When you're happy with what shadow shows, set `mode: enforce` (the default).

### Terraform

```yaml
  - script: terraform plan -input=false -out=tfplan
    workingDirectory: infra

  - task: Govern@2
    inputs:
      connection: decionis
      command: terraform
      action: terraform-apply
      environment: production
      workingDirectory: infra
```

`command: terraform` needs Govern 2.3.0 or later. Pass `govern terraform`'s own flags in
`arguments`; `govern terraform --help` lists them. `govern terraform` summarizes the plan, asks Decionis, claims the grant, checks the plan's SHA-256
again and refuses to apply a plan that changed after the decision.

### Comments on pull requests

With `comment: true`, Govern writes one thread on the Azure Repos pull request and updates it in
place on every run (Govern 2.3.0 or later). The step passes the job's `System.AccessToken` to
`govern` for that, and only when `comment` is on. Give the build service permission to write it:

**Project settings › Repositories › (your repository) › Security › `<Project>` Build Service
(`<Organization>`) › Contribute to pull requests: Allow.**

### Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `connection` | (required) | The `Decionis` service connection. |
| `command` | `run` | `run` or `terraform`. |
| `mode` | `enforce` | `enforce`: run only on a claimed ALLOW. `shadow`: run now, record the verdict. |
| `action` | `workflow.step` | The action's type, for example `production-deploy`. |
| `environment` | | The deployment environment, for example `production`. |
| `run` | | The command to gate, as one shell line. Empty: ask for a verdict only (see `failOn`). |
| `arguments` | | More arguments for the govern command, for example `govern terraform`'s flags. |
| `payload` | | A JSON object of the action's parameters. Change facts never go here: Decionis reads them from the platform. |
| `resource` | the command | What the action acts on, for example `service:api`. |
| `comment` | `false` | Write the verdict on the pull request. |
| `ai` | `on` | `off` keeps the summary to the deterministic facts. The AI never lowers risk and never approves. |
| `escalation` | `none` | `managed`: hold the step on an ESCALATE while a person approves through Decionis. |
| `approver`, `approverRole` | | Who approves a managed escalation. |
| `failOn` | `block` | For a step without `run`: `block`, `escalate`, `block_or_escalate` or `never`. |
| `shell` | `auto` | `bash`, `sh`, `pwsh`, `powershell` or `cmd`. `auto` is bash, or PowerShell on Windows. |
| `workingDirectory` | `$(System.DefaultWorkingDirectory)` | Where the command runs and `DECIONIS_POLICY.md` is read. |
| `policyFile` | `DECIONIS_POLICY.md` | Clear it to send no policy file. |
| `timeout`, `intentTtl` | `20s`, `5m` | Per call, and how long the intent stays decidable (at most `5m`). |
| `report` | a temporary file | Where to keep the JSON record of the run. |
| `releaseBaseUrl` | | An https mirror of the release downloads. The archive is still checked against the pinned SHA-256. |

### Outputs

Name the step (`name: govern`) and read `$(govern.decision)`, `$(govern.decision_id)`,
`$(govern.dossier_id)`, `$(govern.dossier_url)`, `$(govern.verify_url)`, `$(govern.intent_id)`,
`$(govern.intent_hash)`, `$(govern.reason_codes)`, `$(govern.policy_version)`,
`$(govern.policy_sha256)`, `$(govern.mode)`, `$(govern.fail_closed)`, `$(govern.executed)`,
`$(govern.claimed)`, `$(govern.exit_code)`, `$(govern.outcome)`, `$(govern.finalization)` and
`$(govern.govern_version)`. They're read from govern's JSON record, so they're the same whichever
Govern version runs.

### What the task runs

The task runs one pinned Govern release, named in [`govern.release.json`](../govern.release.json)
at the root of this repository. For each agent (Linux and macOS on x64 and ARM64, Windows on x64)
it downloads `govern-<version>-<os>-<arch>.tar.gz` (or the Windows `.zip`) and the release's
`SHA256SUMS` from [decionis/agentsafe releases](https://github.com/decionis/agentsafe/releases).
It runs the binary only when three SHA-256 values agree: the one this extension pins, the one
`SHA256SUMS` lists, and the downloaded archive's. A mismatch fails the step before anything runs.
Nothing is built or fetched from a branch.

`govern` detects Azure Pipelines from `TF_BUILD` (Govern 2.3.0 or later) and reads the run's
facts from the agent's own variables. The task doesn't name the host.

On an agent behind a proxy, set `releaseBaseUrl` to an internal mirror of the release assets laid
out as `<base>/<tag>/<archive>`. The task doesn't use the agent's proxy settings for the download.

## The Govern check

Use it on an environment or a service connection that guards production.

1. Open **Pipelines › Environments › production › Approvals and checks** (or the service
   connection's **Approvals and checks**) and select **+**.
2. Select **Decionis Govern check**, pick the `Decionis` service connection, and set the action,
   the environment, the mode and the payload.
3. Under **Control options**, set **Time between evaluations** to `0` and **Timeout** to how long
   an ESCALATE may wait for a person. The check's token lasts 48 hours, so that's the longest a
   hold can last.

Decionis answers the check at once, decides, and then calls back with the result: ALLOW passes,
BLOCK fails, ESCALATE holds until a person approves or the timeout ends the stage. In shadow mode
Decionis records the verdict and always passes. Decionis reads the run itself from Azure DevOps
with the check's job token; the body only says where to look.

**Needs verification on a test organization.** Microsoft documents server tasks that run in
**Approvals and checks** (`runsOn: ServerGate`) only through its own extensions. This check
follows [the ServiceNow Change Management extension](https://github.com/microsoft/azure-pipelines-extensions/tree/master/Extensions/ServiceNow),
which ships one. Before publishing, confirm on a test organization that:

- the check appears under **Approvals and checks › +** once the extension is installed;
- `$(endpoint.workspaceId)` resolves to the connection's workspace id in the request body;
- the connection's `Authorization: Bearer` header reaches Decionis;
- `$(checks.stageId)` and `$(checks.stageAttempt)` resolve, as they do in the ServiceNow check.

The request the check sends to `POST {API URL}/v1/govern/checks`:

```jsonc
// Headers: Authorization: Bearer <key>, plus the callback headers Azure DevOps documents:
// PlanUrl, ProjectId, HubName, PlanId, JobId, TimelineId, TaskInstanceId, AuthToken.
{
  "schema_version": "govern.check-request/1",
  "source": "azure_devops_extension",
  "tenant_id": "<workspace id>",
  "mode": "enforce",
  "action": "production-deploy",
  "environment": "production",
  "payload": { "service": "api" },
  "run": { "collection_uri": "…", "project_id": "…", "build_id": "…", "stage_id": "…", "stage_attempt": "…" }
}
```

## Without the extension: the Invoke REST API check

Azure DevOps' built-in **Invoke REST API** check can ask Decionis without installing anything. This
works once Decionis serves `/v1/govern/checks`; until then it's Planned.

1. **Project settings › Service connections › New service connection › Generic**: Server URL
   `https://api.decionis.com`, no username or password. Name it `decionis-api`.
2. **Pipelines › Library**: create a variable group `decionis` with a secret variable
   `DECIONIS_API_KEY` (the key) and a variable `DECIONIS_TENANT_ID` (the workspace id).
3. On the environment, **Approvals and checks › + › Invoke REST API**:
   - **Connection type**: Generic, **Generic service connection**: `decionis-api`.
   - **Method**: `POST`, **URL suffix and parameters**: `/v1/govern/checks`.
   - **Headers**: keep the default callback headers and add the key:

     ```json
     {
       "Content-Type": "application/json",
       "Authorization": "Bearer $(DECIONIS_API_KEY)",
       "PlanUrl": "$(system.CollectionUri)",
       "ProjectId": "$(system.TeamProjectId)",
       "HubName": "$(system.HostType)",
       "PlanId": "$(system.PlanId)",
       "JobId": "$(system.JobId)",
       "TimelineId": "$(system.TimelineId)",
       "TaskInstanceId": "$(system.TaskInstanceId)",
       "AuthToken": "$(system.AccessToken)"
     }
     ```

   - **Body**:

     ```json
     {
       "schema_version": "govern.check-request/1",
       "source": "azure_devops_invoke_rest_api",
       "tenant_id": "$(DECIONIS_TENANT_ID)",
       "mode": "enforce",
       "action": "production-deploy",
       "environment": "production",
       "payload": {},
       "run": {
         "collection_uri": "$(system.CollectionUri)",
         "project_id": "$(system.TeamProjectId)",
         "build_id": "$(build.BuildId)"
       }
     }
     ```

   - **Advanced › Completion event**: **Callback**.
   - **Variable groups**: link `decionis`.
   - **Control options**: **Time between evaluations** `0`, **Timeout** as long as an ESCALATE may
     wait (at most 48 hours, the token's lifetime).

Like the Govern check, this approves the stage's access to the environment. It doesn't bind the
command the stage runs; add the Govern task to the stage for that.

## Build and test

Use Node 22 or later (the task runs on the agent's Node 24 runner).

```sh
cd azure-devops
npm test          # compiles the task and runs its unit tests (download, verify, input mapping, outputs)
npm run package   # builds build/govern and writes out/decionis.govern-<version>.vsix with tfx-cli
```

`node_modules/`, `build/`, `out/` and `.vsix` files are never committed.

### Publishing

The extension is published by the [`decionis` publisher](https://marketplace.visualstudio.com/publishers/decionis),
private first (`"public": false` in `vss-extension.json`) and shared with a test organization.

1. Create a personal access token with the **Marketplace (Publish)** scope, for the account that
   owns the `decionis` publisher. Keep it in your shell's environment only, for example
   `export MARKETPLACE_TOKEN=…` from your password manager. Never write it into this repository,
   a script or a pipeline file.
2. Build and publish, sharing with the test organization:

   ```sh
   cd azure-devops
   npm run build
   npx tfx-cli@0.24.2 extension publish --manifest-globs vss-extension.json \
     --share-with <org> --token "$MARKETPLACE_TOKEN"
   ```

3. In `<org>`, install the extension from **Organization settings › Extensions › Shared with me**,
   then run the checks under [The Govern check](#the-govern-check) and an end-to-end pipeline.
4. When it holds up, set `"public": true`, remove the `Preview` gallery flag, bump the version and
   publish again (public listing needs a verified publisher).

### Moving to a new Govern release

Replace `govern.release.json` at the repository root with `govern/release.json` from the AgentSafe
commit tagged for the release, bump the task's `version` in `tasks/govern/task.json` and the
extension's `version` in `vss-extension.json`, and run `npm test` and `npm run package`. The Jenkins
library reads a copy of the same file; `scripts/sync-govern-release.sh` refreshes it.

Built by [Decionis](https://decionis.com?source=govern_azure_devops) · Apache-2.0
