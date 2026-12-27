import { existsSync, readFileSync } from "node:fs";

interface Report {
  mode?: string;
  intent?: { id?: string; hash?: string };
  decision?: {
    verdict?: string;
    decision_id?: string;
    dossier_id?: string;
    reason_codes?: string[];
    policy_version?: string;
    fail_closed?: boolean;
    verification_url?: string;
    dossier_url?: string;
    asked?: boolean;
  };
  policy?: { sha256?: string };
  command?: { executed?: boolean; exit_code?: number; outcome?: string; finalization?: string; claimed?: boolean };
}

/**
 * The step's output variables, read from the JSON record govern writes
 * (`--report`), which is the same on every runner. Reading the record, not a
 * runner-specific surface, keeps the outputs the same whichever host govern
 * detected.
 */
export class ReportOutputs {
  static fromFile(path: string): Array<[string, string]> {
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8").trim();
    if (!text) return [];
    return ReportOutputs.fromJson(text);
  }

  static fromJson(text: string): Array<[string, string]> {
    // govern writes one indented record per run and replaces the file.
    const report = JSON.parse(text) as Report;
    const decision = report.decision ?? {};
    const command = report.command;
    const flag = (value: boolean | undefined): string => (value === undefined ? "" : String(value));
    const asked = decision.asked !== false;
    return [
      ["decision", asked ? (decision.verdict ?? "") : ""],
      ["decision_id", decision.decision_id ?? ""],
      ["dossier_id", decision.dossier_id ?? ""],
      ["dossier_url", decision.dossier_url ?? ""],
      ["verify_url", decision.verification_url ?? ""],
      ["intent_id", report.intent?.id ?? ""],
      ["intent_hash", report.intent?.hash ?? ""],
      ["reason_codes", (decision.reason_codes ?? []).join(",")],
      ["policy_version", decision.policy_version ?? ""],
      ["policy_sha256", report.policy?.sha256 ?? ""],
      ["mode", report.mode ?? ""],
      ["fail_closed", flag(decision.fail_closed)],
      ["executed", command ? flag(command.executed) : ""],
      ["claimed", command ? flag(command.claimed) : ""],
      ["exit_code", command?.exit_code === undefined ? "" : String(command.exit_code)],
      ["outcome", command?.outcome ?? ""],
      ["finalization", command?.finalization ?? ""],
    ];
  }
}
