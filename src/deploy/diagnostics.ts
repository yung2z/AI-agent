import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertSafeModelOutput } from "../security/boundaries.js";
import type { ProjectAnalysis } from "../railpack.js";
import { buildPlanningPayload } from "../security/planning-input.js";
import { deploymentSettings, DeploymentSettingsSchema, type DeploymentSettings } from "./settings.js";
import { runtimeCommandAfterBuild } from "./runtime-command.js";
import { ProcessExecutionError } from "../sandbox/process.js";
export { runtimeCommandAfterBuild } from "./runtime-command.js";

export const DiagnosisSchema = z.strictObject({
  category: z.enum(["build", "startup", "configuration", "resources", "infrastructure", "unknown"]),
  hypotheses: z.array(z.string().min(1).max(400)).min(1).max(3),
  explanation: z.string().min(1).max(800),
  nextAction: z.enum(["retry", "ask-start-command", "ask-runtime-env", "review-resources", "review-runtime", "review-static-output", "source-fix", "stop"]),
  environmentNames: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).max(10).default([]),
  suggestedChecks: z.array(z.enum(["startup-command", "port-binding", "environment", "memory", "dependency-versions", "cloud-status", "compose-configuration", "persistent-storage", "source-files"])).max(6),
});
export type Diagnosis = z.infer<typeof DiagnosisSchema>;
export const ExecutionEvidenceSchema = z.strictObject({
  buildSucceeded: z.boolean(), readOnlyRootFilesystem: z.literal(true), port: z.number().int(),
  profile: z.enum(["small", "standard"]), startupBuildDetected: z.boolean(),
  runtimeCommandCandidate: z.string().max(300).optional(),
  containerStatus: z.enum(["created", "running", "paused", "restarting", "removing", "exited", "dead"]).optional(),
  exitCode: z.number().int().optional(), oomKilled: z.boolean().optional(),
});
export const ProcessFailureSchema = z.strictObject({ timedOut: z.boolean(), exitCode: z.number().int().nullable() });
export const BuildResourcesSchema = z.strictObject({ memoryLimitMiB: z.number().int().min(128).max(65536), oomKilled: z.boolean() });
export interface DiagnosticEvidence { stage: "analysis" | "build" | "health"; attempt: number; facts: unknown; logExcerpt: string;
  buildResources?: { memoryLimitMiB: number; oomKilled: boolean };
  process?: z.infer<typeof ProcessFailureSchema>;
  execution?: z.infer<typeof ExecutionEvidenceSchema> }

/** Logs cannot grant capabilities. Only bounded, redacted evidence reaches the advisory model. */
export function redactDiagnosticLog(raw: string, settings: DeploymentSettings): string {
  let value = raw.slice(-16_384).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
  const secrets = [...Object.entries(process.env).filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)).map(([, item]) => item ?? ""), ...Object.values(settings.env)];
  for (const secret of secrets.filter((item) => item.length >= 4).sort((a, b) => b.length - a.length)) {
    for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")]) value = value.split(form).join("[REDACTED]");
  }
  value = value.replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, "https://[REDACTED]@")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_.=-]+/gi, "[REDACTED AUTH]")
    .split("\n").filter((line) => !/PRIVATE KEY|(?:SECRET|PASSWORD|CREDENTIAL|TOKEN|API_KEY)\s*[:=]/i.test(line)).join("\n");
  return value.slice(-8000);
}
export async function diagnosticEvidence(directory: string, stage: DiagnosticEvidence["stage"], attempt: number, analysis: ProjectAnalysis, settings: DeploymentSettings, error?: unknown): Promise<DiagnosticEvidence> {
  const facts = JSON.parse(buildPlanningPayload(JSON.stringify({ analysis }), []));
  const process = error instanceof ProcessExecutionError ? { timedOut: error.timedOut, exitCode: error.exitCode } : undefined;
  const execution: z.infer<typeof ExecutionEvidenceSchema> = { buildSucceeded: stage === "health", readOnlyRootFilesystem: true, port: settings.port, profile: settings.profile, startupBuildDetected: false };
  if (stage === "health") {
    try {
      const file = path.join(directory, "runtime-state.json");
      if ((await stat(file)).size < 4096) Object.assign(execution, z.object({ containerStatus: ExecutionEvidenceSchema.shape.containerStatus, exitCode: z.number().int(), oomKilled: z.boolean() }).parse(JSON.parse(await readFile(file, "utf8"))));
    } catch { /* Missing status must not become a guessed OOM or exit. */ }
    if (!settings.startCommand && analysis.providers.includes("node")) {
      try {
        const root = path.join(directory, "source", settings.appDirectory);
        const manifestFile = path.join(root, "package.json");
        if ((await stat(manifestFile)).size < 65536) {
          const manifest = z.object({ scripts: z.object({ start: z.string().max(300) }) }).parse(JSON.parse(await readFile(manifestFile, "utf8")));
          const candidate = runtimeCommandAfterBuild(manifest.scripts.start);
          if (candidate && (await stat(path.join(root, candidate.slice(5)))).isFile()) {
            execution.startupBuildDetected = true; execution.runtimeCommandCandidate = candidate;
          }
        }
      } catch { /* Optional metadata is never an admission gate. */ }
    }
  }
  if (stage === "health" && Object.keys(settings.env).length) {
    return { stage, attempt, facts, execution, ...(process ? { process } : {}), logExcerpt: "Runtime log withheld: application environment values are configured. Diagnose from static facts; do not request secret values." };
  }
  const chunks: string[] = [];
  let buildResources: DiagnosticEvidence["buildResources"];
  if (stage === "build") {
    try {
      const filename = path.join(directory, "build-resources.json");
      if ((await stat(filename)).size < 4096) buildResources = BuildResourcesSchema.parse(JSON.parse(await readFile(filename, "utf8")));
    } catch { /* An unavailable counter does not confirm an out-of-memory failure. */ }
  }
  for (const name of stage === "analysis" ? ["analyze.log"] : stage === "build" ? ["builder-stderr.log", "build.log"] : ["runtime-stdout.log", "runtime-stderr.log"]) {
    const file = path.join(directory, name);
    try { if ((await stat(file)).size <= 2 * 1024 * 1024) chunks.push(await readFile(file, "utf8")); } catch { /* No log is preferable to unbounded or foreign paths. */ }
  }
  return { stage, attempt, facts, ...(stage === "health" ? { execution } : {}), ...(process ? { process } : {}),
    ...(buildResources ? { buildResources } : {}), logExcerpt: redactDiagnosticLog(chunks.join("\n"), settings) };
}
export function validateDiagnosis(input: unknown): Diagnosis {
  assertSafeModelOutput(input);
  const diagnosis = DiagnosisSchema.parse(input);
  for (const name of diagnosis.environmentNames) deploymentSettings({ env: { [name]: "" } });
  return diagnosis;
}
export type RepairSettings = Partial<Pick<DeploymentSettings, "startCommand" | "port" | "env" | "profile" | "runtimeVersions" | "kind" | "staticDirectory">>;
export function applyRepair(settings: DeploymentSettings, input: unknown): DeploymentSettings {
  const patch = z.strictObject({ startCommand: z.string().min(1).max(300).optional(), port: z.number().int().min(1025).max(65535).optional(),
    kind: z.literal("frontend").optional(), staticDirectory: DeploymentSettingsSchema.shape.staticDirectory.optional(),
    env: z.record(z.string(), z.string()).optional(), runtimeVersions: DeploymentSettingsSchema.shape.runtimeVersions.optional(), profile: z.enum(["small", "standard"]).optional() }).parse(input);
  return deploymentSettings({ ...settings, ...patch, ...(patch.kind === "frontend" ? { startCommand: undefined } : {}),
    env: { ...settings.env, ...patch.env },runtimeVersions:{...settings.runtimeVersions,...patch.runtimeVersions} });
}
