import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** What the task reads from its inputs; the agent's task-lib in production, a map in tests. */
export interface InputReader {
  get(name: string): string | undefined;
  getBool(name: string, fallback: boolean): boolean;
}

/** The `decionis` service connection, as the agent hands it to the task. */
export interface Connection {
  url: string;
  apiKey: string;
  workspaceId: string;
}

export interface InvocationContext {
  inputs: InputReader;
  connection: Connection;
  /** The job's System.AccessToken; only passed on when the step comments. */
  accessToken?: string;
  /** Agent.TempDirectory. */
  tempDir: string;
  /** System.DefaultWorkingDirectory, when the input is empty. */
  defaultWorkingDirectory: string;
}

export interface Invocation {
  /** The govern subcommand: run or terraform. */
  subcommand: "run" | "terraform";
  /** Arguments after the subcommand, already split. */
  args: string[];
  /** A line of extra arguments for the agent's tool runner to split. */
  argumentLine: string;
  /** Variables set for govern; an empty value clears one the agent inherited. */
  env: Record<string, string>;
  /** Values the log must mask. */
  secrets: string[];
  cwd: string;
  reportPath: string;
  mode: "enforce" | "shadow";
}

const MODES = ["enforce", "shadow"] as const;
const FAIL_ON = ["block", "escalate", "block_or_escalate", "never"];
const ESCALATION = ["none", "managed"];
const SHELLS = ["bash", "sh", "pwsh", "powershell", "cmd"];

/**
 * Maps the task's inputs and the service connection onto the variables govern
 * reads (GOVERN_* and DECIONIS_*, the same ones the GitHub Action and the
 * Jenkins library set). The host (Azure Pipelines) is left for govern to
 * detect from TF_BUILD.
 */
export class GovernInvocation {
  static build(context: InvocationContext): Invocation {
    const { inputs, connection } = context;
    const text = (name: string): string => (inputs.get(name) ?? "").trim();

    const subcommand = text("command") || "run";
    if (subcommand !== "run" && subcommand !== "terraform") throw new Error(`command must be run or terraform, not ${subcommand}`);

    const mode = (text("mode") || "enforce") as Invocation["mode"];
    if (!MODES.includes(mode)) throw new Error(`mode must be enforce or shadow, not ${mode}`);

    const apiUrl = connection.url.trim().replace(/\/+$/, "") || "https://api.decionis.com";
    if (!/^https:\/\//.test(apiUrl)) throw new Error("the Decionis connection's API URL must be https");
    const apiKey = connection.apiKey.trim();
    const workspaceId = connection.workspaceId.trim();
    if (mode === "enforce" && (!apiKey || !workspaceId)) {
      throw new Error("enforce mode needs the Decionis connection's API key and workspace id; the command did not run");
    }

    const payload = (inputs.get("payload") ?? "").trim();
    if (payload) GovernInvocation.requireObject(payload);

    const pick = (name: string, allowed: string[], fallback: string): string => {
      const value = text(name) || fallback;
      if (!allowed.includes(value)) throw new Error(`${name} must be one of ${allowed.join(", ")}, not ${value}`);
      return value;
    };
    const failOn = pick("failOn", FAIL_ON, "block");
    const escalation = pick("escalation", ESCALATION, "none");
    const shellInput = text("shell");
    const shell = shellInput === "auto" ? "" : shellInput;
    if (shell && !SHELLS.includes(shell)) throw new Error(`shell must be one of ${SHELLS.join(", ")}, not ${shell}`);

    const ai = text("ai") || "on";
    if (ai !== "on" && ai !== "off") throw new Error(`ai must be on or off, not ${ai}`);

    const comment = inputs.getBool("comment", false);
    const cwd = text("workingDirectory") || context.defaultWorkingDirectory;
    const reportPath = text("report") || join(context.tempDir, `govern-report-${randomBytes(6).toString("hex")}.json`);
    // Not given: govern's default (DECIONIS_POLICY.md). Given empty: send none.
    const policyInput = inputs.get("policyFile");
    const policyFile = (policyInput ?? "").trim();
    const policyCleared = policyInput !== undefined && policyFile === "";
    const run = subcommand === "run" ? (inputs.get("run") ?? "").trim() : "";

    const env: Record<string, string> = {
      DECIONIS_API_URL: apiUrl,
      DECIONIS_API_KEY: apiKey,
      DECIONIS_TENANT_ID: workspaceId,
      GOVERN_MODE: mode,
      GOVERN_ACTION: text("action") || "workflow.step",
      GOVERN_RESOURCE: text("resource"),
      GOVERN_PAYLOAD: payload,
      GOVERN_ENVIRONMENT: text("environment"),
      GOVERN_RUN: run,
      GOVERN_SHELL: shell,
      GOVERN_FAIL_ON: failOn,
      GOVERN_ESCALATION: escalation,
      GOVERN_APPROVER: escalation === "managed" ? text("approver") : "",
      GOVERN_APPROVER_ROLE: escalation === "managed" ? text("approverRole") : "",
      GOVERN_POLICY_FILE: policyFile,
      GOVERN_COMMENT: comment ? "true" : "false",
      GOVERN_ATTRIBUTION: inputs.getBool("attribution", true) ? "true" : "false",
      GOVERN_AI: ai,
      GOVERN_TIMEOUT: text("timeout") || "20s",
      GOVERN_INTENT_TTL: text("intentTtl") || "5m",
      GOVERN_REPORT: reportPath,
      GOVERN_WORKSPACE: cwd,
      // Set by the step from this input alone, never inherited.
      SYSTEM_ACCESSTOKEN: "",
    };
    const secrets = [apiKey].filter(Boolean);
    if (comment && context.accessToken) {
      env.SYSTEM_ACCESSTOKEN = context.accessToken;
      secrets.push(context.accessToken);
    }

    // An empty variable means "unset" to govern, so a cleared policy file is a flag.
    const args = subcommand === "run" && policyCleared ? ["--policy-file="] : [];
    return { subcommand, args, argumentLine: text("arguments"), env, secrets, cwd, reportPath, mode };
  }

  static requireObject(payload: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new Error("payload must be a JSON object");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("payload must be a JSON object");
  }
}
