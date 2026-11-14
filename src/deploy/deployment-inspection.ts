import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { prepareSource } from "./source.js";
import { JOBS_ROOT, cleanupWorkspace } from "./jobs.js";
import { inspectDependencyEvidence } from "./application-plan.js";
import { COMPOSE_FILE_NAMES } from "./compose-plan.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { deploymentSettings } from "./settings.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import type { DeploymentIntentEvidence } from "./deployment-intent.js";
import type { ProjectAnalysis } from "../railpack.js";
import { requireLinuxDocker } from "../sandbox/docker-availability.js";

export async function inspectDeploymentSource(source: string, options: { appDirectory?: string; composeFile?: string }, signal: AbortSignal,
  progress: (message: string) => void): Promise<{ evidence: DeploymentIntentEvidence; snapshotHash: string }> {
  const id = randomUUID(), directory = path.join(JOBS_ROOT, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const runner = new RailpackRunner(({ message }) => progress(message));
  try {
    progress("Получаем снимок репозитория и изучаем состав приложения");
    const prepared = await prepareSource(source, directory, signal, undefined, options.appDirectory ?? ".");
    const dependencies = await inspectDependencyEvidence(prepared.directory);
    const files: DeploymentIntentEvidence["files"] = [];
    const names = new Set(["README.md", "package.json", "Dockerfile", ...COMPOSE_FILE_NAMES, ...(options.composeFile ? [options.composeFile] : [])]);
    for (const name of names) {
      if (!/^[a-zA-Z0-9_./-]+$/.test(name) || name.split("/").includes("..") || name.startsWith("/")) throw new Error("Недопустимый путь конфигурации приложения.");
      const file = path.join(prepared.directory, name), info = await stat(file).catch(() => undefined);
      if (info?.isFile() && info.size <= 128 * 1024) files.push({ name, text: redactDiagnosticLog((await readFile(file, "utf8")).slice(0, 3500), deploymentSettings()) });
    }
    const compose = Boolean(options.composeFile) || files.some(file => (COMPOSE_FILE_NAMES as readonly string[]).includes(file.name));
    let analysis: ProjectAnalysis | null = null;
    const notes: string[] = [];
    if (!compose) {
      progress("Railpack анализирует среду, сборку и запуск");
      await requireLinuxDocker(signal);
      runner.configure(deploymentSettings());
      await runner.create({ id, directory, source: prepared.directory, entrypoint: prepared.entrypoint, expiresAt: Date.now() + 10 * 60_000, executablePaths: prepared.executablePaths }, signal);
      await runner.execute("analyze", signal);
      analysis = { ...await runner.analysis(signal), portHints: prepared.portHints, environmentVariables: prepared.environmentVariables };
    } else notes.push("Найдена конфигурация Compose. Railpack анализирует и собирает компоненты с build без Dockerfile после согласования плана; Dockerfile собирает BuildKit.");
    const availableTargets: DeploymentIntentEvidence["availableTargets"] = compose ? ["managed-kubernetes"] : ["container-apps", "vm"];
    if (analysis?.isStaticFrontend === true) availableTargets.push("s3");
    return { snapshotHash: prepared.hash, evidence: { analysis, dependencies, compose, files, notes, availableTargets } };
  } finally {
    try { await runner.cleanup(); }
    finally { await cleanupWorkspace(directory, id); }
  }
}
