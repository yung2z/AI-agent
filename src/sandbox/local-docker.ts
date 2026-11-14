import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { z } from "zod";
import { runProcess, type ProcessOptions } from "./process.js";
import { extractArchive, packSource } from "./archive.js";
import { SANDBOX_LIMITS, type SandboxJob, type SandboxResult, type SandboxRunner, type SandboxStage } from "./types.js";
import { summarizeRailpack, type ProjectAnalysis } from "../railpack.js";
import { inspectStack, detectedStack } from "../deploy/project-hints.js";
import { trackProgress, type ProgressHandler } from "./progress.js";
import { requireLinuxDocker } from "./docker-availability.js";

export const WORKER_IMAGE = "deploy-agent-worker:node22-railpack043-v1";
export const RUNTIME_IMAGE = "node:22.23.4-bookworm-slim";
export async function removeSandboxContainer(name: string): Promise<void> {
  if (!/^agent-(?:job|check|buildkit|probe)-[a-f0-9-]{36}$/.test(name)) throw new Error("Недопустимое имя контейнера очистки.");
  const exists = async () => Boolean(await runProcess("docker", ["ps", "-aq", "--filter", `name=^/${name}$`],
    { timeoutMs: 15_000, label: "Проверка контейнера очистки" }));
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await exists()) return;
    try { await runProcess("docker", ["rm", "-fv", name], { timeoutMs: 30_000, label: "Очистка контейнера" }); }
    catch (error) { lastError = error; }
    await delay(500);
  }
  if (await exists()) throw lastError ?? new Error("Docker пока не подтвердил удаление временного контейнера.");
}
export function workerCreateArgs(job: SandboxJob): string[] {
  return ["create", "--platform", "linux/amd64", "--name", `agent-job-${job.id}`,
    "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${job.expiresAt}`,
    "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--cpus", String(SANDBOX_LIMITS.cpus), "--memory", `${SANDBOX_LIMITS.memoryMiB}m`,
    "--memory-swap", `${SANDBOX_LIMITS.memoryMiB}m`, "--pids-limit", String(SANDBOX_LIMITS.pids),
    "--tmpfs", `/work:rw,nosuid,nodev,size=${SANDBOX_LIMITS.workspaceMiB}m,uid=1000,gid=1000,mode=0700`,
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=128m,uid=1000,gid=1000,mode=0700",
    "--network", "bridge", "--log-driver", "none", WORKER_IMAGE];
}

export class LocalDockerRunner implements SandboxRunner {
  constructor(protected readonly progress?: ProgressHandler) {}
  private job: SandboxJob | undefined;
  private container = "";
  private signal: AbortSignal | undefined;
  private networkDisabled = false;

  async docker(args: string[], options: ProcessOptions = {}): Promise<string> {
    return runProcess("docker", args, { label: `Docker ${args[0] ?? ""}`, timeoutMs: 120_000,
      ...(this.signal ? { signal: this.signal } : {}), ...options });
  }
  async create(job: SandboxJob, signal: AbortSignal): Promise<void> {
    if (!z.uuid().safeParse(job.id).success) throw new Error("Недопустимый UUID задания.");
    this.job = job; this.signal = signal; this.container = `agent-job-${job.id}`;
    await requireLinuxDocker(signal);
    const workerContext = fileURLToPath(new URL("../../docker/worker", import.meta.url));
    await trackProgress("Проверяем служебный образ анализатора", () => this.docker(["build", "--platform", "linux/amd64", "--tag", WORKER_IMAGE, workerContext], { timeoutMs: 8 * 60_000 }), this.progress);
    await this.docker(workerCreateArgs(job));
    await this.docker(["start", this.container]);
    await this.docker(["exec", this.container, "node", "-e", "require('fs').mkdirSync('/work/app',{recursive:true})"]);
    const archive = path.join(job.directory, "snapshot.tar");
    await packSource(job.source, archive, new Set(job.executablePaths ?? []));
    await this.docker(["exec", "-i", this.container, "tar", "--no-same-owner", "-xf", "-", "-C", "/work/app"], { stdinFile: archive });
  }
  async execute(stage: SandboxStage, signal: AbortSignal): Promise<void> {
    if (!this.job) throw new Error("Задание не создано.");
    if (stage === "build-test") {
      await this.docker(["network", "disconnect", "bridge", this.container], { signal });
      const networks = await this.docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.container], { signal });
      if (Object.keys(JSON.parse(networks) as object).length) throw new Error("Не удалось отключить сеть исполнителя.");
      this.networkDisabled = true;
    }
    if (this.networkDisabled && stage !== "build-test") throw new Error("Сетевая стадия после выполнения кода запрещена.");
    try { await this.docker(["exec", this.container, "node", "/opt/worker/stage.mjs", stage], { signal, timeoutMs: 10 * 60_000 }); }
    catch (error) {
      if (stage === "analyze") await this.docker(["exec", this.container, "cat", "/work/analysis-error.log"], { signal,
        stdoutFile: path.join(this.job.directory, "analyze.log") }).catch(() => {});
      throw error;
    }
  }
  async collect(signal: AbortSignal): Promise<SandboxResult> {
    if (!this.job || !this.networkDisabled) throw new Error("Сборка ещё не завершена.");
    const analysis = await this.analysis(signal);
    const result = z.object({ tests: z.enum(["passed", "not-provided"]) }).parse(JSON.parse(
      await this.docker(["exec", this.container, "cat", "/work/result.json"], { signal })));
    const archive = path.join(this.job.directory, "artifacts.tar");
    await this.docker(["exec", this.container, "tar", "-cf", "-", "--exclude=.bin", "-C", "/work", "app"], {
      signal, stdoutFile: archive, maxBytes: SANDBOX_LIMITS.artifactBytes,
    });
    const context = path.join(this.job.directory, "context"), app = path.join(context, "app");
    await extractArchive(archive, app, { stripRoot: true, maxBytes: SANDBOX_LIMITS.artifactBytes });
    await readFile(path.join(app, this.job.entrypoint));
    await mkdir(context, { recursive: true });
    await writeFile(path.join(context, "Dockerfile"), [
      `FROM ${RUNTIME_IMAGE}`, "WORKDIR /app", "COPY --chown=1000:1000 app/ /app/", "USER 1000:1000",
      "ENV NODE_ENV=production PORT=8080", "EXPOSE 8080", `CMD ${JSON.stringify(["node", this.job.entrypoint])}`, "",
    ].join("\n"));
    const image = `deploy-agent-local:${this.job.id}`;
    await this.docker(["build", "--platform", "linux/amd64", "--network", "none", "--tag", image, context], { signal, timeoutMs: 5 * 60_000 });
    return { analysis, context, image, tests: result.tests };
  }
  async analysis(signal: AbortSignal): Promise<ProjectAnalysis> {
    if (!this.job) throw new Error("Задание не создано.");
    const raw = await this.docker(["exec", this.container, "cat", "/work/analysis.json"], { signal });
    // Dependency detection uses the original, immutable snapshot, not the build's modified manifest.
    let summary;
    try { summary = summarizeRailpack(JSON.parse(raw)); }
    catch (error) {
      const diagnostics = z.object({ logs: z.array(z.object({ Msg: z.string().max(2048) })).max(100) }).safeParse(JSON.parse(raw));
      if (diagnostics.success) await writeFile(path.join(this.job.directory, "analyze.log"), diagnostics.data.logs.map((entry) => entry.Msg).join("\n"), { mode: 0o600 });
      throw error;
    }
    if (!detectedStack(summary)) return { ...summary, detectedFrameworks: [], databaseHints: [], availableScripts: [] };
    const metadata = await inspectStack(this.job.source, summary);
    return { ...summary, testCommandDetected: Boolean(metadata.testCommand), detectedFrameworks: metadata.detectedFrameworks, databaseHints: metadata.databaseHints, availableScripts: metadata.availableScripts,
      ...(metadata.runtimeCommandCandidate ? { runtimeCommandCandidate: metadata.runtimeCommandCandidate } : {}) };
  }
  async cleanup(): Promise<void> {
    if (!this.container) return;
    await removeSandboxContainer(this.container);
  }
}
