import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { LocalDockerRunner, removeSandboxContainer } from "./local-docker.js";
import { packSource } from "./archive.js";
import { SANDBOX_LIMITS, type SandboxJob, type SandboxResult, type SandboxStage } from "./types.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";
import type { ProjectAnalysis } from "../railpack.js";
import { inspectStack, detectedStack, type StackProject } from "../deploy/stacks.js";

export function assertSupportedNodeRuntime(analysis: ProjectAnalysis): void {
  const version = analysis.runtimeVersions.find((item) => item.name === "node")?.version;
  const [major, minor, patch] = (version ?? "").split(".").map(Number);
  const minimum = ({ 22: [23, 4], 24: [22, 1], 26: [12, 1] } as Record<number, [number, number]>)[major ?? 0];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !minimum || minor === undefined || patch === undefined || minor < minimum[0] || minor === minimum[0] && patch < minimum[1]) {
    throw new Error("Railpack выбрал неподдерживаемый или устаревший Node.js. Обновите engines до исправленной ветки: 22.23.4+, 24.22.1+ или 26.12.1+.");
  }
}

export function finalizeRailpackPlan(plan: unknown, hasTests: boolean | string, port = 8080) {
  const parsed = z.object({ steps: z.array(z.object({ name: z.string(), commands: z.array(z.record(z.string(), z.unknown())).optional() }).passthrough()).max(40), deploy: z.object({}).passthrough() }).passthrough().parse(plan);
  const install = parsed.steps.find((step) => step.name === "install");
  parsed.deploy.variables = { ...z.record(z.string(), z.string()).parse(parsed.deploy.variables ?? {}),
    PORT: String(z.number().int().min(1025).max(65535).parse(port)) };
  for (const command of install?.commands ?? []) if (command.cmd === "npm install") command.cmd = "npm ci";
  if (hasTests) {
    let build = parsed.steps.find((step) => step.name === "build");
    if (!build) {
      const install = parsed.steps.find((step) => step.name === "install");
      if (!install) throw new Error("Railpack не создал этап для запуска тестов.");
      // Python plans may have no build step. Run tests over installed dependencies + the
      // source snapshot and make the deployment depend on this step, so tests cannot be skipped.
      build = { name: "agent-tests", inputs: [{ step: install.name }, { local: true, include: ["."] }],
        variables: install.variables ?? {}, commands: [] };
      parsed.steps.push(build);
      const inputs = z.array(z.record(z.string(), z.unknown())).parse(parsed.deploy.inputs ?? []);
      parsed.deploy.inputs = inputs.map((input) => input.step === install.name ? { ...input, step: build!.name } : input);
      if (!inputs.some((input) => input.step === install.name)) throw new Error("Не удалось привязать тесты к результату сборки Railpack.");
    }
    build.commands ??= [];
    build.commands.push({ cmd: typeof hasTests === "string" ? hasTests : "npm test", customName: "run project tests" });
  }
  return parsed;
}

export const BUILDKIT_IMAGE = "moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1";
export const RAILPACK_FRONTEND = "ghcr.io/railwayapp/railpack-frontend:v0.43.0@sha256:355ef61fae6f2551103cd8b10c710cb07167dd353d561f15c69b8d7ac1c676cc";
export function buildkitCreateArgs(job: SandboxJob): string[] {
  return ["create", "--platform", "linux/amd64", "--name", `agent-buildkit-${job.id}`,
    "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${job.expiresAt}`,
    "--user", "1000:1000", "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined",
    "--security-opt", "systempaths=unconfined", "--cpus", "2", "--memory", "4096m", "--memory-swap", "4096m",
    "--tmpfs", "/home/user/.local/share/buildkit:rw,nosuid,nodev,size=6144m,uid=1000,gid=1000,mode=0700",
    "--pids-limit", "512", "--network", "bridge", "--log-driver", "none", BUILDKIT_IMAGE,
    "--oci-worker-snapshotter=overlayfs", "--oci-max-parallelism=2"];
}

/** One rootless BuildKit per job. No socket, host directories, credentials or shared build cache. */
export class RailpackRunner extends LocalDockerRunner {
  private buildJob?: SandboxJob;
  private settings = deploymentSettings();
  private built = false;
  private project?: StackProject;
  configure(settings: DeploymentSettings): void { this.settings = deploymentSettings(settings); }
  override async create(job: SandboxJob, signal: AbortSignal): Promise<void> {
    this.buildJob = job;
    await super.create(job, signal);
  }
  override async execute(stage: SandboxStage, signal: AbortSignal): Promise<void> {
    if (stage === "analyze") return super.execute(stage, signal);
    if (stage === "dependencies") {
      const analysis = await this.analysis(signal);
      if (detectedStack(analysis) === "node") assertSupportedNodeRuntime(analysis);
      if (!this.buildJob) throw new Error("Задание не создано.");
      this.project = await inspectStack(this.buildJob.source, analysis, this.buildJob.entrypoint);
      return;
    }
    const job = this.buildJob;
    if (!job) throw new Error("Задание не создано.");
    const worker = `agent-job-${job.id}`, builder = `agent-buildkit-${job.id}`;
    const project = this.project ?? await inspectStack(job.source, await this.analysis(signal), job.entrypoint);
    const manifest = project.stack === "node" ? JSON.parse(await readFile(path.join(job.source, "package.json"), "utf8")) : {};
    if (this.settings.kind === "frontend" && project.stack !== "node") throw new Error("Для Python/Go выберите HTTP backend; статический frontend пока на Node.js.");
    const frontend = this.settings.kind === "frontend" || this.settings.kind === "auto"
      && /^vite preview(?:\s|$)/.test(manifest.scripts?.start ?? "") && (manifest.dependencies?.vite || manifest.devDependencies?.vite);
    const args = ["exec", worker, "railpack", "prepare", "/work/app", "--plan-out", "/work/railpack-plan.json",
      "--info-out", "/work/railpack-info.json", "--hide-pretty-plan", "--error-missing-start"];
    if (frontend) args.push("--env", `RAILPACK_SPA_OUTPUT_DIR=${this.settings.staticDirectory}`);
    if (this.settings.kind === "backend" && project.stack === "node") args.push("--env", "RAILPACK_NO_SPA=1");
    if (job.entrypoint || this.settings.startCommand) args.push("--start-cmd", this.settings.startCommand ?? `node ${job.entrypoint}`);
    for (const [name, value] of Object.entries(this.settings.buildEnv)) args.push("--env", `${name}=${value}`);
    await this.docker(args, { signal, timeoutMs: 120_000, label: "Railpack: подготовка плана" });
    const plan = JSON.parse(await this.docker(["exec", worker, "cat", "/work/railpack-plan.json"], { signal }));
    // A project cannot provide its own frontend, imports or host entitlements. Only the trusted CLI produces the plan.
    const finalPlan = finalizeRailpackPlan(plan, project.testCommand ?? false, this.settings.port);
    const planFile = path.join(job.directory, "railpack-plan.json");
    await writeFile(planFile, JSON.stringify(finalPlan), { mode: 0o600 });
    await this.docker(buildkitCreateArgs(job), { signal });
    await this.docker(["start", builder], { signal });
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try { await this.docker(["exec", builder, "buildctl", "debug", "workers"], { signal, timeoutMs: 5000 }); ready = true; break; }
      catch { signal.throwIfAborted(); await delay(500, undefined, { signal }); }
    }
    if (!ready) throw new Error("Rootless BuildKit не запустился. Проверьте поддержку user namespaces в Docker.");
    await this.docker(["exec", builder, "mkdir", "-p", "/home/user/context", "/home/user/plan"], { signal });
    const archive = path.join(job.directory, "build-source.tar");
    await packSource(job.source, archive);
    await this.docker(["exec", "-i", builder, "tar", "-xf", "-", "-C", "/home/user/context"], { signal, stdinFile: archive });
    await this.docker(["exec", "-i", builder, "sh", "-c", "cat > /home/user/plan/railpack-plan.json"], { signal, stdinFile: planFile });
    const output = path.join(job.directory, "image.tar");
    const image = `deploy-agent-local:${job.id}`;
    const buildArgs = ["exec", builder, "buildctl", "build", "--frontend=gateway.v0",
      "--local", "context=/home/user/context", "--local", "dockerfile=/home/user/plan",
      "--opt", `source=${RAILPACK_FRONTEND}`, "--opt", "filename=railpack-plan.json",
      "--opt", `build-arg:cache-key=${job.id}`, "--opt", "platform=linux/amd64",
      "--output", `type=docker,name=${image}`, "--progress=plain"];
    // Public compile-time variables are delivered as BuildKit secrets, never inherited from the agent.
    for (const [name, value] of Object.entries({
      ...(frontend ? { RAILPACK_SPA_OUTPUT_DIR: this.settings.staticDirectory } : {}),
      ...(this.settings.kind === "backend" && project.stack === "node" ? { RAILPACK_NO_SPA: "1" } : {}), ...this.settings.buildEnv })) {
      await this.docker(["exec", "-i", builder, "sh", "-c", `cat > /home/user/plan/${name}`], { signal, stdin: value });
      buildArgs.push("--secret", `id=${name},src=/home/user/plan/${name}`);
    }
    await this.docker(buildArgs, { signal, timeoutMs: 10 * 60_000, stdoutFile: output,
      stderrFile: path.join(job.directory, "build.log"),
      maxBytes: SANDBOX_LIMITS.artifactBytes, label: "Сборка образа Railpack / BuildKit" });
    await this.docker(["load", "--input", output], { signal, timeoutMs: 120_000 });
    this.built = true;
  }
  override async collect(signal: AbortSignal): Promise<SandboxResult> {
    if (!this.buildJob || !this.built) throw new Error("Сборка Railpack не завершена.");
    return { analysis: await this.analysis(signal), context: this.buildJob.source,
      image: `deploy-agent-local:${this.buildJob.id}`, tests: this.project?.testCommand ? "passed" : "not-provided" };
  }
  override async cleanup(): Promise<void> {
    try { if (this.buildJob) await removeSandboxContainer(`agent-buildkit-${this.buildJob.id}`); }
    finally { await super.cleanup(); }
  }
}
