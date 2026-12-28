# Decionis Govern

**One verdict before a workflow step runs — a deploy, a migration, an infrastructure change, an
agent's action — with a signed Decision Dossier of it.**

[![Marketplace](https://img.shields.io/github/v/release/decionis/govern?label=marketplace&logo=githubactions&logoColor=white&color=6D28D9)](https://github.com/marketplace/actions/decionis-action-gate)
[![Governed by Decionis](https://img.shields.io/badge/Governed%20by-Decionis-6D28D9?logo=shield&logoColor=white)](https://github.com/decionis/agentsafe/tree/master/govern)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)

```yaml
- uses: decionis/govern@v2
  with:
    api-key: ${{ secrets.DECIONIS_API_KEY }}
    tenant-id: ${{ vars.DECIONIS_TENANT_ID }}
    action: production-deploy
    environment: production
    run: ./scripts/deploy.sh # runs only on an ALLOW whose grant this step claimed
```

The step becomes an execution intent, Decionis decides on exactly that intent, the command runs
only on an `ALLOW` whose single-use grant the step claimed first, and what happened is finalized
into a signed Decision Dossier. `BLOCK` ends the step with the command never started; `ESCALATE`
can hold it while Decionis orchestrates a person's approval; `mode: shadow` starts the command at
once and records the verdict beside it, never failing a build. Nothing is decided locally: a
Decionis that cannot be reached is a refusal, and the command does not run.

## Platforms

| Platform | What you add | Status |
| --- | --- | --- |
| **Govern for GitHub** | This Action, `uses: decionis/govern@v2`. | Production |
| | The Govern GitHub App: a required check and one pull request comment, with change facts read from GitHub. It's registered, and opens for installs once Decionis serves its install and webhook handlers. | Planned |
| **Govern for Azure DevOps** | The Decionis Govern extension, in [`azure-devops/`](./azure-devops): a `Govern@2` task, a Govern check for **Approvals and checks**, and a `Decionis` service connection. Planned until it's published on the Visual Studio Marketplace. | Planned |
| | Azure DevOps' built-in Invoke REST API check pointed at Decionis, with no extension, once Decionis serves `/v1/govern/checks`. | Planned |
| **Govern for Jenkins** | The `governRun` shared library, in [`jenkins/`](./jenkins): the deploy and Terraform gate. Pull request comments come from the GitHub, GitLab or Azure DevOps side. Planned until it has run on a real Jenkins. | Planned |
| **Govern for GitLab** | The CI/CD component, in [`gitlab/`](./gitlab): a `govern` job that runs the pinned, checksum-verified binary, on every GitLab tier. Planned until it has run on GitLab. | Planned |
| | The governed-merge Duo flow, in [`gitlab/duo/`](./gitlab/duo): assign its service account as a reviewer, and Decionis reads the change from GitLab, decides, and merges exactly the approved head. Planned until it has merged a merge request on GitLab. | Planned |

Only `govern run` and `govern terraform` bind the exact command to a single-use grant: the Action's
`run`, the `Govern@2` task, `governRun`, and the GitLab component's job. A required check, an
Azure DevOps check or a deployment rule approves a merge or lets a job start; what that job then
runs is up to the job, so pair the check with one of those steps where the command matters.

## Where the gate lives

This repository is the Marketplace address. The gate itself — one Go binary for GitHub Actions,
GitLab CI, Jenkins and any other runner, speaking the Decionis execution contract the
[AgentSafe runtime](https://github.com/decionis/agentsafe) speaks — lives in
[`decionis/agentsafe` under `govern/`](https://github.com/decionis/agentsafe/tree/master/govern),
with its tests, its releases and its page, [docs/govern.md](https://github.com/decionis/agentsafe/blob/master/docs/govern.md).
[`action.yml`](./action.yml) here carries the listing's metadata and delegates every input and
output to that action at a pinned commit, which downloads the release binary its commit names and
verifies it before running.

- Every input, output, exit code and runner surface: [the gate's README](https://github.com/decionis/agentsafe/blob/master/govern/README.md).
- The recipes in [`examples/`](./examples) are copies of the gate's: a deploy, `terraform apply`
  on the plan's blast radius, a release held for the release manager, shadow comments on every
  pull request, Dependabot auto-merge.
- Agent-authored pull requests aren't a workflow recipe any more. Whether an agent wrote a change,
  and what it weakened, are facts Decionis reads from GitHub itself, never values a workflow
  sends. Govern for GitHub does that through its GitHub App, whose registration is pending.
- Starting a repository: install the binary and run `govern init`, which writes a shadow-mode
  workflow and a `DECIONIS_POLICY.md` and touches nothing else.

## v1

`uses: decionis/govern@v1` is the earlier node20 action, which spoke the evaluate-decision API
with `org-id` and `workflow-key` inputs and evaluated a rules block locally. It stays where its
tags point ([v1.9.3](https://github.com/decionis/govern/tree/v1.9.3)) and is not developed
further; v2 speaks the execution contract, has no local policy engine, and takes `tenant-id` in
place of `org-id` and `workflow-key`. Keys and workspaces are the same.

Built by [Decionis](https://decionis.com?source=govern_readme) · Apache-2.0
