import * as path from "node:path";
import * as tl from "azure-pipelines-task-lib/task";
import { GovernInstaller } from "./GovernInstaller";
import { GovernInvocation, InputReader } from "./GovernInvocation";
import { GovernRelease } from "./GovernRelease";
import { ReportOutputs } from "./ReportOutputs";

/** The task's own folder, where the build places release.json beside task.json. */
const TASK_ROOT = path.resolve(__dirname, "..", "..");

const reader: InputReader = {
  get: (name) => tl.getInput(name, false),
  getBool: (name, fallback) => {
    const value = tl.getInput(name, false);
    return value === undefined || value === "" ? fallback : tl.getBoolInput(name, false);
  },
};

async function main(): Promise<void> {
  const release = GovernRelease.fromFile(path.join(TASK_ROOT, "release.json"));
  const target = GovernRelease.targetFor(process.platform, process.arch);
  const tempDir = tl.getVariable("Agent.TempDirectory") ?? tl.getVariable("Agent.TempDir") ?? path.join(TASK_ROOT, ".tmp");

  const connectionId = tl.getInput("connection", true) as string;
  const connection = {
    url: tl.getEndpointUrl(connectionId, true) ?? "",
    apiKey: tl.getEndpointAuthorizationParameter(connectionId, "apitoken", true) ?? "",
    workspaceId: tl.getEndpointDataParameter(connectionId, "workspaceId", true) ?? "",
  };
  // The job's own token, for the pull request thread; never the connection's key.
  const accessToken = tl.getEndpointAuthorizationParameter("SYSTEMVSSCONNECTION", "AccessToken", true);

  const invocation = GovernInvocation.build({
    inputs: reader,
    connection,
    accessToken,
    tempDir,
    defaultWorkingDirectory: tl.getVariable("System.DefaultWorkingDirectory") ?? process.cwd(),
  });
  invocation.secrets.forEach((secret) => tl.setSecret(secret));
  if (invocation.env.GOVERN_COMMENT === "true" && !invocation.env.SYSTEM_ACCESSTOKEN) {
    tl.warning("comment is on, but the job's access token is not available, so no pull request thread will be written.");
  }

  const installed = await GovernInstaller.install({
    release,
    target,
    workDir: tempDir,
    mirror: tl.getInput("releaseBaseUrl", false),
    log: (line) => console.log(line),
  });
  tl.setVariable("govern_version", installed.version, false, true);

  const tool = tl.tool(installed.executable).arg(invocation.subcommand).arg(invocation.args);
  if (invocation.argumentLine) tool.line(invocation.argumentLine);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  for (const [key, value] of Object.entries(invocation.env)) {
    if (value === "") delete env[key];
    else env[key] = value;
  }
  const code = await tool.execAsync({ cwd: invocation.cwd, env, ignoreReturnCode: true, failOnStdErr: false });

  try {
    for (const [name, value] of ReportOutputs.fromFile(invocation.reportPath)) tl.setVariable(name, value, false, true);
  } catch (error) {
    tl.warning(`govern's record could not be read, so the step's outputs are empty: ${(error as Error).message}`);
  }

  if (code === 0) {
    tl.setResult(tl.TaskResult.Succeeded, `govern ${invocation.subcommand} finished`);
  } else {
    tl.setResult(tl.TaskResult.Failed, `govern ${invocation.subcommand} exited ${code}`);
  }
}

main().catch((error: unknown) => {
  tl.setResult(tl.TaskResult.Failed, error instanceof Error ? error.message : String(error));
});
