# Govern for GitLab

**Status: Planned** until it has run on GitLab. A GitLab CI/CD component with one job, `govern`.

Decionis decides whether a step may run before it runs: **ALLOW**, **ESCALATE** or **BLOCK**, with a
signed Decision Dossier of every verdict. The component is the gate for what a pipeline runs, such
as a deploy, a migration or `terraform apply`. It runs your command through the pinned `govern`
binary, so in enforce mode the command runs only on an ALLOW whose single-use grant the job claimed.
With `command: terraform`, the grant is bound to the saved plan's SHA-256.

It works on every GitLab tier, gitlab.com and self-managed, on Linux runners with the docker,
kubernetes or shell executor. It quotes inputs with GitLab's `posix_escape` function, so
self-managed GitLab needs a version that has it.

## Before you start

You need a Decionis API key and the workspace id it belongs to. Create both at
[decionis.com/start](https://decionis.com/start?source=gitlab&cta=get_keys). The workspace id is a
UUID on the same page as the key.

In **Settings › CI/CD › Variables**, add:

- `DECIONIS_API_KEY`: the API key. Mark it **Masked** and **Protected**, and run the job on
  protected branches or tags.
- `DECIONIS_TENANT_ID`: the workspace id.
- `GOVERN_GITLAB_TOKEN`, if you want the verdict on the merge request: a project access token with
  the `api` scope and the Reporter role or above. Mark it **Masked**. Without it the job still
  decides; it just doesn't comment.

## Add it

Include the component from `.gitlab-ci.yml` at a release tag or commit of decionis/govern. Pin it
rather than tracking a branch:

```yaml
include:
  - remote: https://raw.githubusercontent.com/decionis/govern/<tag or commit>/gitlab/templates/govern.yml
    inputs:
      stage: deploy
      action: production-deploy
      environment: production
      run: ./scripts/deploy.sh # runs only on an ALLOW whose grant this job claimed
```

To watch first, add `mode: shadow`. The command then starts at once, the verdict is recorded beside
it, and the job never fails because of the gate.

For `terraform apply`, use an image that has Terraform, save the plan in an earlier job, and pass it
through:

```yaml
include:
  - remote: https://raw.githubusercontent.com/decionis/govern/<tag or commit>/gitlab/templates/govern.yml
    inputs:
      job-name: terraform-apply
      stage: deploy
      image: hashicorp/terraform:1.10
      command: terraform
      plan: tfplan
```

The job adds `rules`, `needs` and `environment` the usual way: define a job with the same name in
`.gitlab-ci.yml` and GitLab merges it with the component's.

## What the job does

1. Downloads the `govern` archive for the runner's architecture, and the release's `SHA256SUMS`.
2. Runs the archive only when three SHA-256 values agree: the one the component pins, the one
   `SHA256SUMS` lists, and the downloaded bytes'. Anything else is a refusal and the job fails.
3. Runs `govern run` (or `govern terraform`) with your inputs as its `GOVERN_*` settings. An input
   left empty keeps Govern's own default. Inputs are quoted for the shell with GitLab's
   `posix_escape`, so a command reaches the shell exactly as you wrote it.
4. Writes the verdict to `govern.env` as a dotenv report, so later jobs read `GOVERN_DECISION`,
   `GOVERN_DOSSIER_ID`, `GOVERN_OUTCOME` and the rest.

Enforcement never runs ungoverned. Without `DECIONIS_API_KEY`, an enforcing job fails and the
command never starts; a shadow job warns, runs the command, and says it was not governed.

The command doesn't inherit `DECIONIS_API_KEY` or `GOVERN_GITLAB_TOKEN`. A command that needs a
token of its own should read it under another name.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `job-name` | `govern` | The job's name |
| `stage` | `test` | The stage it runs in |
| `image` | `alpine:3.21` | The job's image, with its entrypoint cleared. It needs `sh`, `tar` and `sha256sum`, plus `curl` and `git`; on an image with `apk`, missing `curl` and `git` are added |
| `command` | `run` | `run`, or `terraform` to apply exactly the saved plan in `plan` |
| `run` | — | The command the verdict gates |
| `plan` | — | With `command: terraform`, the saved plan file |
| `shell` | `sh` | `sh` or `bash`, for `run` |
| `mode` | `enforce` | `enforce` or `shadow` |
| `action`, `resource`, `payload` | Govern's | The action's type, what it acts on, and its parameters as a JSON object |
| `environment` | `CI_ENVIRONMENT_NAME` | The deployment environment |
| `service`, `risk` | — | For the change record; `risk` is `low`, `medium`, `high` or `critical` |
| `fail-on` | `block` | For a job without a command: `block`, `escalate`, `block_or_escalate` or `never` |
| `escalation`, `approver`, `approver-role` | — | Hold an ESCALATE for Decionis' approval flow, and who approves it |
| `policy-file` | `DECIONIS_POLICY.md` | The repository policy file the decision is pinned to |
| `comment` | `true` | Post the verdict on the merge request; needs `GOVERN_GITLAB_TOKEN` |
| `ai` | `on` | `off` asks Decionis for no AI summary of a BLOCK, an ESCALATE or a gated deploy |
| `timeout` | `20s` | Per authority call |
| `intent-ttl` | `5m` | How long the intent stays decidable; at most 5 minutes |

Every setting is described in [Govern's README](https://github.com/decionis/agentsafe/blob/master/govern/README.md).

## The pinned release

The component pins the Govern release in [`govern.release.json`](../govern.release.json), the same
one the GitHub Action, the Azure DevOps task and the Jenkins library pin.
[`scripts/sync-govern-release.sh`](../scripts/sync-govern-release.sh) writes it into the
component's `GOVERN_PIN_*` variables, and CI fails if they drift.

## Merge requests

The component gates what a pipeline runs. It doesn't hold a merge on its own. To keep a merge
request from merging on a held or refused verdict, run the job in merge request pipelines and turn
on **Pipelines must succeed** in **Settings › Merge requests**.

To have Decionis decide the merge itself and merge only the approved head, use the governed-merge
Duo flow in [`duo/`](./duo).

## Tests

```sh
pip install pyyaml==6.0.2
python3 gitlab/test/component_test.py
```

The tests render the component the way GitLab includes it, then run its job in Docker in the
default image against the pinned release:

- a shadow job runs the command exactly as written;
- an enforcing job without a key fails and never starts the command;
- a wrong pinned sum is refused.
