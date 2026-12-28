# Govern for GitLab: the governed-merge flow

**Status: Planned** until it has merged a merge request on GitLab. A GitLab Duo flow that merges a
merge request only when Decionis allows it.

Assign the flow's service account as a reviewer, and the flow asks Decionis to govern the merge.
Decionis reads the merge request from GitLab itself and waits for the head pipeline to pass. It then
decides: **ALLOW**, **ESCALATE** or **BLOCK**. On ALLOW in enforce mode, Decionis merges exactly the
head it decided on. On ESCALATE, it waits for a person holding the approver role to approve that head
in Decionis, then merges. A push ends the wait. In shadow mode it records the verdict and never
merges.

Every decision has a signed Decision Dossier. Decionis keeps one note on the merge request, and the
merge commit carries `Decionis-Decision` and `Decionis-Dossier` trailers.

## What the AI does

The flow's agent reads the diff and can only add risk. It may flag one of eight kinds, such as a
loosened assertion or a new network path, citing a file and a line. A flag can send a change to a
person; nothing the agent writes can approve, merge or lower a verdict. A flag that doesn't cite a
line inside the diff is dropped. When the review is missing or unreadable, the facts decide alone.

A second agent explains the result in the flow's session. Neither agent has tools.

## What runs where

| Part | Where | Holds |
| --- | --- | --- |
| [`flows/governed-merge.yml`](./flows/governed-merge.yml) | The AI Catalog, as a custom flow | Two fixed commands, two prompts |
| [`agent-config.yml`](./agent-config.yml) | `.gitlab/duo/agent-config.yml` on your default branch | The image, the ID token's audience, the network policy |
| [`govern-duo.mjs`](./govern-duo.mjs) | Inside the image `ghcr.io/decionis/govern-duo` | Nothing but the job's GitLab ID token |
| The connection | Your Decionis workspace | A project access token, sealed |

The flow never sees a Decionis key or a GitLab token. Its only credential is a GitLab ID token
whose audience is `https://api.decionis.com/v1/govern/gitlab`. Decionis accepts it only when:

- the token was signed by your GitLab instance;
- it names the connected project and namespace, the flow's service account and a Duo flow job;
- GitLab confirms the job is running.

## Before you start

- GitLab Duo Agent Platform with custom flows turned on for the project.
- The Maintainer or Owner role on the project.
- A Decionis workspace where you're an admin.

## Set it up

1. **Register the flow.** In the project, open **AI › Flows › New flow**. Name it **Decionis Govern**,
   keep it private, and paste [`flows/governed-merge.yml`](./flows/governed-merge.yml). Turn it on in
   the project with the **Assign reviewer** trigger. GitLab creates a service account for the flow.
   Note its user ID.
2. **Give it the image.** Copy [`agent-config.yml`](./agent-config.yml) to
   `.gitlab/duo/agent-config.yml` on the default branch. Replace the digest with the one in the
   release you install.
3. **Create a project access token** with the `api` scope and the Developer role or above. Decionis
   uses it to read the merge request, write its note and merge. The flow's service account needs
   the Developer role or above too.
4. **Connect the project in Decionis.** Open
   [decionis.com/workspace/govern/gitlab](https://decionis.com/workspace/govern/gitlab) as a
   workspace admin. Give it the project ID, the service account's user ID, the token, and a mode.
   Start with `shadow`, which records verdicts and never merges. When the verdicts look right, open
   **Change settings** on the project and switch it to `enforce`; you don't need a new token for
   that. Decionis checks the token's scope and both accounts' access before it saves anything. It
   keeps the token sealed and never shows it again.
5. **Request a review.** On a merge request, assign the flow's service account as a reviewer.

The page uses the workspace API, which you can also call yourself with an admin's session:
`POST /v1/public/account/workspace/govern/gitlab/projects` connects a project, and
`PATCH /v1/public/account/workspace/govern/gitlab/projects/{connectionId}` changes one.

## What you'll see

- The flow's session explains the result: waiting for the pipeline, waiting for approval, merged,
  recorded (shadow), or why it stopped.
- One **Decionis Govern** note on the merge request, kept current, covering:
  - the verdict and why;
  - the facts it was decided on;
  - AI flags, marked unsigned;
  - what to do next;
  - the Dossier, with `npx @decionis/verify` to check it offline.
- On a merge, the commit message trailers point back to the decision and the Dossier.

When the pipeline fails or someone pushes, nothing runs. Assign the reviewer again for the new head.

## Limits

- It governs the merge, not what runs after it. To gate a deploy or `terraform apply`, use the
  CI/CD component, which runs the command through `govern` and binds it to a single-use grant.
- No commit status is set. An external status would join the head pipeline the merge waits on.
- Self-managed GitLab works when Decionis can reach the instance over https. Add your instance's
  domain to `allowed_domains`.

## Tests

From the repository root:

```sh
node --test gitlab/duo/test/govern-duo.test.mjs
python3 gitlab/duo/test/flow_test.py   # needs PyYAML
```
