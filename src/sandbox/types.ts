import type { ProjectAnalysis } from "../railpack.js";
import type { DeploymentSettings } from "../deploy/settings.js";

export const SANDBOX_LIMITS = Object.freeze({
  cpus: 2, memoryMiB: 4096, pids: 256, workspaceMiB: 2048,
  deadlineMs: 15 * 60_000, logBytes: 2 * 1024 * 1024,
  sourceBytes: 50 * 1024 * 1024, artifactBytes: 512 * 1024 * 1024,
});
export type SandboxStage = "analyze" | "dependencies" | "build-test";
export interface SandboxJob { id: string; directory: string; source: string; entrypoint: string; expiresAt: number; executablePaths?: string[] }
export interface SandboxResult { analysis: ProjectAnalysis; context: string; image: string; tests: "passed" | "not-provided" }
export interface SandboxRunner {
  configure?(settings: DeploymentSettings): void;
  create(job: SandboxJob, signal: AbortSignal): Promise<void>;
  execute(stage: SandboxStage, signal: AbortSignal): Promise<void>;
  analysis(signal: AbortSignal): Promise<ProjectAnalysis>;
  collect(signal: AbortSignal): Promise<SandboxResult>;
  cleanup(): Promise<void>;
}
