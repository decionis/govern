# Govern for Jenkins

**Status: Planned** until it has run on a real Jenkins. A Jenkins shared library with one step, `governRun`.

Decionis decides whether a step may run before it runs: **ALLOW**, **ESCALATE** or **BLOCK**, with a
signed Decision Dossier of every verdict. `governRun` is the gate for deploys and `terraform apply`
in Jenkins: it runs your command through the pinned `govern` binary, so in enforce mode the command
runs only on an ALLOW whose single-use grant the step claimed. With `command: 'terraform'`, the
grant is bound to the saved plan's SHA-256 (Govern 2.3.0 or later).

Jenkins has no pull request comment of its own. Comments come from Govern for GitHub, Govern for
GitLab or Govern for Azure DevOps on the repository; use `governRun` for what Jenkins deploys.

## Before you start

You need a Decionis API key and the workspace id it belongs to. Create both at
[decionis.com/start](https://decionis.com/start?source=jenkins&cta=get_keys); the workspace id is a
UUID on the same page as the key.

The library uses these plugins: Pipeline, Pipeline: Groovy Libraries, Credentials Binding and Git.
Windows agents also use the `powershell` step from Pipeline: Nodes and Processes.

## Set up

1. **Credentials.** In **Manage Jenkins › Credentials**, add two **Secret text** credentials:
   - `decionis-api-key`: the API key.
   - `decionis-workspace-id`: the workspace id. It isn't a secret; you can pass `workspaceId:`
     to the step instead.
2. **The library.** In **Manage Jenkins › System › Global Trusted Pipeline Libraries** (called
   **Global Pipeline Libraries** on older Jenkins), add a library:
   - **Name**: `decionis-govern`
   - **Default version**: a release tag or a commit of decionis/govern. Pin it; don't track a branch.
   - **Retrieval method**: Modern SCM › Git, **Project repository**
     `https://github.com/decionis/govern.git`
   - **Library Path**: `jenkins/`
   - Leave **Load implicitly** off, so each Jenkinsfile says it uses the library.

   It must be a trusted library: it reads its pinned release with `JsonSlurperClassic`, which the
   Groovy sandbox doesn't allow.

## Use it

Enforce first: the deploy runs only on an ALLOW.

```groovy
// Jenkinsfile
@Library('decionis-govern') _

pipeline {
  agent any
  stages {
    stage('Deploy') {
      when { branch 'main' }
      steps {
        script {
          def verdict = governRun(
            action: 'production-deploy',
            environment: 'production',
            payload: [service: 'api'],
            run: './scripts/deploy.sh' // runs only on an ALLOW whose grant this step claimed
          )
          echo "Decionis: ${verdict.decision}, dossier ${verdict.dossierId}, outcome ${verdict.outcome}"
        }
      }
    }
  }
}
```

A BLOCK fails the stage with the command never started. An ESCALATE fails it too unless you set
`escalation: 'managed'` and an `approver` or `approverRole`, which holds the step while that person
decides through Decionis, at most until the intent expires (five minutes).

Then watch a second path in shadow, where the command runs at once and the verdict is recorded
beside it. A shadow step never fails because of the verdict, so you can see what Decionis would do
before you enforce it:

```groovy
governRun(mode: 'shadow', action: 'database-migration', environment: 'production', run: './scripts/migrate.sh')
```

When shadow shows what you expect, drop `mode: 'shadow'`.

### Terraform

```groovy
stage('Apply') {
  steps {
    dir('infra') {
      sh 'terraform init -input=false && terraform plan -input=false -out=tfplan'
      script {
        governRun(
          command: 'terraform',
          action: 'terraform-apply',
          environment: 'production',
          args: [] // govern terraform's own flags; `govern terraform --help` lists them
        )
      }
    }
  }
}
```

`govern terraform` (Govern 2.3.0 or later) summarizes the plan, asks Decionis, claims the grant,
checks the plan's SHA-256 again and refuses to apply a plan that changed after the decision.

### What comes back

`governRun` returns a map and sets the same values in `env`:

| Map key | `env` | Meaning |
| --- | --- | --- |
| `status` | `GOVERN_STATUS` | govern's exit code: the command's own when it ran, `1` when it didn't |
| `decision` | `GOVERN_DECISION` | ALLOW, ESCALATE or BLOCK; empty when Decionis wasn't asked |
| `decisionId`, `dossierId`, `dossierUrl`, `verifyUrl` | `GOVERN_DECISION_ID`, … | The decision and its signed Decision Dossier |
| `intentId`, `intentHash` | `GOVERN_INTENT_ID`, `GOVERN_INTENT_HASH` | The intent and its SHA-256 |
| `reasonCodes`, `policyVersion` | `GOVERN_REASON_CODES`, `GOVERN_POLICY_VERSION` | Why, and under which policy version |
| `mode`, `failClosed` | `GOVERN_MODE`, `GOVERN_FAIL_CLOSED` | `SHADOW` or `ENFORCEMENT`; `true` when no decision was reached |
| `executed`, `claimed`, `exitCode` | `GOVERN_EXECUTED`, … | Whether the command ran, on a claimed grant, and how it exited |
| `outcome`, `finalization` | `GOVERN_OUTCOME`, `GOVERN_FINALIZATION` | `COMMITTED`, `FAILED` or `INDETERMINATE`; `RECORDED` or `PENDING` |

A non-zero `status` fails the build. Pass `propagate: false` to get it back in the map instead.
Every setting is in [`vars/governRun.txt`](./vars/governRun.txt), which Jenkins shows under
**Pipeline Syntax › Global Variables Reference**.

## What runs on the agent

The library runs one pinned Govern release, named in
[`resources/com/decionis/govern/release.json`](./resources/com/decionis/govern/release.json), a copy
of the repository's [`govern.release.json`](../govern.release.json). On each agent it downloads
`govern-<version>-<os>-<arch>.tar.gz` (Linux and macOS, x64 and ARM64) or the Windows x64 `.zip`,
and the release's `SHA256SUMS`, from [decionis/agentsafe releases](https://github.com/decionis/agentsafe/releases).
It runs the binary only when three SHA-256 values agree: the pin's, the one `SHA256SUMS` lists, and
the downloaded archive's. The verified archive is kept in the workspace's `@tmp` directory, checked
against the pin again on every run, and unpacked fresh each time.

The key and the workspace id reach `govern` only inside `withCredentials`, as `DECIONIS_API_KEY` and
`DECIONIS_TENANT_ID`; Jenkins masks them in the log. `govern` detects Jenkins from `JENKINS_URL` and
`BUILD_NUMBER` and reads the build's facts from Jenkins' own variables.

On an agent behind a proxy, set `releaseBaseUrl` to an internal https mirror of the release assets,
laid out as `<base>/<tag>/<archive>`.

## Testing

`jenkins/test/run.sh` runs [`GovernRunTest.groovy`](./test/GovernRunTest.groovy). It compiles
`vars/governRun.groovy` as Jenkins does and runs it against stand-ins for the pipeline steps. On
Linux and macOS, `sh` really runs: the install script downloads the pinned release, verifies it, and
runs the real binary (shadow without a key, and enforce without a key, which refuses). It needs Java
and Groovy (a `groovy` on the path, or `GROOVY_CLASSPATH` naming groovy and groovy-json jars);
`GOVERN_TEST_OFFLINE=1` skips the cases that download.

It doesn't run the CPS transform, `withCredentials` or Windows' `powershell` step for real. Before a
release, check those on a real Jenkins:

1. `docker run --rm -p 8080:8080 jenkins/jenkins:lts-jdk17`, finish setup with the suggested
   plugins, and add a Linux agent (or use the built-in node).
2. Add the two credentials and the library as under [Set up](#set-up), pointing **Default version**
   at the branch under test.
3. Run a pipeline with the shadow example, then the enforce example, then
   `governRun(run: 'true', propagate: false)` with a wrong key: expect `status: 1`,
   `failClosed: 'true'` and the command not run.
4. Repeat on a Windows agent.

Built by [Decionis](https://decionis.com?source=govern_jenkins) · Apache-2.0
