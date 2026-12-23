import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { LocalDockerRunner, removeSandboxContainer } from "./local-docker.js";
import { packSource } from "./archive.js";
import { SANDBOX_LIMITS, type SandboxJob, type SandboxResult, type SandboxStage } from "./types.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";
import { inspectStack, type StackProject } from "../deploy/project-hints.js";
import { TransientBuildInfrastructureError } from "../domain/errors.js";
import { buildProgressMessage, railpackProgressMessages, trackProgress } from "./progress.js";

export function isPreProjectFrontendCrash(log: string): boolean {
  return /^#1\s/m.test(log) && /^#2\s/m.test(log)
    && /error: failed to solve: exit code: 139\s*$/.test(log)
    && !/^#(?:[3-9]|\d{2,})\s/m.test(log);
}

export function finalizeRailpackPlan(plan: unknown, testCommand: false | string, port = 8080, testSetupCommand?: string, viteAtSiteRoot = false) {
  const parsed = z.object({ steps: z.array(z.object({ name: z.string(), commands: z.array(z.record(z.string(), z.unknown())).optional() }).passthrough()).max(40), deploy: z.object({}).passthrough() }).passthrough().parse(plan);
  parsed.deploy.variables = { ...z.record(z.string(), z.string()).parse(parsed.deploy.variables ?? {}),
    PORT: String(z.number().int().min(1025).max(65535).parse(port)) };
  const base = z.object({ image: z.string().optional(), step: z.string().optional() }).passthrough().safeParse(parsed.deploy.base);
  if (base.success) {
    const parent = parsed.steps.find(step => step.name === base.data.step);
    const inputs = z.array(z.object({ image: z.string().optional() }).passthrough()).safeParse(parent?.inputs);
    const image = base.data.image ?? (inputs.success ? inputs.data[0]?.image : undefined);
    if (image?.startsWith("ghcr.io/railwayapp/railpack-runtime:")) {
      const name = "agent-runtime-user";
      if (parsed.steps.some(step => step.name === name)) throw new Error("Имя этапа agent-runtime-user зарезервировано исполнителем.");
      parsed.steps.push({ name, inputs: [base.data], commands: [{
        cmd: "sh -ec '(getent group 1000 >/dev/null || groupadd -g 1000 app-runtime) && (getent passwd 1000 >/dev/null || useradd -M -u 1000 -g 1000 -d /tmp -s /usr/sbin/nologin app-runtime)'",
        customName: "register runtime UID 1000",
      }] });
      parsed.deploy.base = { step: name };
    }
  }
  if (viteAtSiteRoot) {
    // Keep Railpack's package manager and lifecycle hooks, overriding Vite's old hosting URL.
    for (const command of parsed.steps.find(step => step.name === "build")?.commands ?? []) {
      if (typeof command.cmd === "string" && /^(?:npm|pnpm|yarn|bun) run build$/.test(command.cmd)) {
        command.cmd += command.cmd.startsWith("npm ") ? " -- --base=/" : " --base=/";
      }
    }
  }
  if (testCommand) {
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
    build.variables = { ...z.record(z.string(), z.string()).parse(build.variables ?? {}), CI: "true" };
    if (testSetupCommand) build.commands.push({ cmd: `env NODE_ENV=test ${testSetupCommand}`, customName: "prepare project tests" });
    build.commands.push({ cmd: `env NODE_ENV=test VITEST_MAX_WORKERS=1 ${testCommand}`, customName: "run project tests" });
  }
  return parsed;
}

export const BUILDKIT_IMAGE = "moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1";
export const RAILPACK_FRONTEND = "ghcr.io/railwayapp/railpack-frontend:v0.43.0@sha256:355ef61fae6f2551103cd8b10c710cb07167dd353d561f15c69b8d7ac1c676cc";
export function railpackRuntimeVersionEnv(settings: DeploymentSettings): Record<string, string> {
  return Object.fromEntries(Object.entries(settings.runtimeVersions).map(([runtime, version]) => [`RAILPACK_${runtime.toUpperCase()}_VERSION`, version]));
}
export function buildkitMemoryMiB(): number {
  const parsed = z.coerce.number().int().min(4096).max(8192).multipleOf(1024)
    .safeParse(process.env.BUILDKIT_MEMORY_MIB ?? SANDBOX_LIMITS.memoryMiB);
  if (!parsed.success) throw new Error("В настройках владельца BUILDKIT_MEMORY_MIB должен быть от 4096 до 8192 с шагом 1024 МиБ.");
  return parsed.data;
}
export function buildkitCreateArgs(job: SandboxJob): string[] {
  const memory = `${buildkitMemoryMiB()}m`;
  const apparmorProfile = process.env.BUILDKIT_APPARMOR_PROFILE ?? "unconfined";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(apparmorProfile)) throw new Error("Некорректное имя профиля AppArmor сборщика.");
  return ["create", "--platform", "linux/amd64", "--name", `agent-buildkit-${job.id}`,
    "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${job.expiresAt}`,
    "--user", "1000:1000", "--security-opt", "seccomp=unconfined", "--security-opt", `apparmor=${apparmorProfile}`,
    "--security-opt", "systempaths=unconfined", "--cpus", "2", "--memory", memory, "--memory-swap", memory,
    "--device", "/dev/fuse",
    "--tmpfs", "/home/user/.local/share/buildkit:rw,exec,nosuid,nodev,size=6144m,uid=1000,gid=1000,mode=0700",
    "--pids-limit", "512", "--network", "bridge", "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=1", "--log-opt", "compress=false", BUILDKIT_IMAGE,
    "--oci-worker-snapshotter=auto", "--oci-max-parallelism=2", "--debug"];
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
    this.built = false; delete this.project;
    await super.create(job, signal);
  }
  override async execute(stage: SandboxStage, signal: AbortSignal): Promise<void> {
    if (stage === "analyze") return super.execute(stage, signal);
    if (stage === "dependencies") {
      const analysis = await this.analysis(signal);
      if (!this.buildJob) throw new Error("Задание не создано.");
      this.project = await inspectStack(this.buildJob.source, analysis, this.buildJob.entrypoint);
      return;
    }
    const job = this.buildJob;
    if (!job) throw new Error("Задание не создано.");
    await rm(path.join(job.directory, "build-resources.json"), { force: true });
    const worker = `agent-job-${job.id}`, builder = `agent-buildkit-${job.id}`;
    const project = this.project ?? await inspectStack(job.source, await this.analysis(signal), job.entrypoint);
    const frontend = this.settings.kind === "frontend";
    const args = ["exec", worker, "railpack", "prepare", "/work/app", "--plan-out", "/work/railpack-plan.json",
      "--info-out", "/work/railpack-info.json", "--hide-pretty-plan", "--error-missing-start"];
    if (frontend) args.push("--env", `RAILPACK_SPA_OUTPUT_DIR=${this.settings.staticDirectory}`);
    if (this.settings.kind === "backend" && project.stack === "node") args.push("--env", "RAILPACK_NO_SPA=1");
    for (const [name, value] of Object.entries(railpackRuntimeVersionEnv(this.settings))) args.push("--env", `${name}=${value}`);
    if (job.entrypoint || this.settings.startCommand) args.push("--start-cmd", this.settings.startCommand ?? `node ${job.entrypoint}`);
    for (const [name, value] of Object.entries(this.settings.buildEnv)) args.push("--env", `${name}=${value}`);
    await trackProgress("Railpack готовит план сборки и запуска", () => this.docker(args, { signal, timeoutMs: 120_000, label: "Railpack: подготовка плана" }), this.progress);
    const plan = JSON.parse(await this.docker(["exec", worker, "cat", "/work/railpack-plan.json"], { signal }));
    // A project cannot provide its own frontend, imports or host entitlements. Only the trusted CLI produces the plan.
    const viteAtSiteRoot = frontend && this.settings.staticHosting === "s3" && project.usesPlainViteBuild;
    const finalPlan = finalizeRailpackPlan(plan, this.settings.testCommand ?? project.testCommand ?? false, this.settings.port, project.testSetupCommand, viteAtSiteRoot);
    const progressMessages = railpackProgressMessages(finalPlan);
    const planFile = path.join(job.directory, "railpack-plan.json");
    await writeFile(planFile, JSON.stringify(finalPlan), { mode: 0o600 });
    await trackProgress("Создаём изолированный сборщик BuildKit", () => this.docker(buildkitCreateArgs(job), { signal }), this.progress);
    try { await this.docker(["start", builder], { signal, stderrFile: path.join(job.directory, "builder-start.log") }); }
    catch (error) {
      await this.docker(["logs", "--tail", "150", builder], { signal, timeoutMs: 10_000,
        stdoutFile: path.join(job.directory, "builder-stdout.log"), stderrFile: path.join(job.directory, "builder-stderr.log") }).catch(() => {});
      throw error;
    }
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try { await this.docker(["exec", builder, "buildctl", "debug", "workers"], { signal, timeoutMs: 5000 }); ready = true; break; }
      catch { signal.throwIfAborted(); await delay(500, undefined, { signal }); }
    }
    if (!ready) throw new Error("Rootless BuildKit не запустился. Проверьте поддержку user namespaces в Docker.");
    await this.docker(["exec", builder, "mkdir", "-p", "/home/user/context", "/home/user/plan"], { signal });
    const archive = path.join(job.directory, "build-source.tar");
    await packSource(job.source, archive, new Set(job.executablePaths ?? []));
    await this.docker(["exec", "-i", builder, "tar", "-xf", "-", "-C", "/home/user/context"], { signal, stdinFile: archive });
    await this.docker(["exec", "-i", builder, "sh", "-c", "cat > /home/user/plan/railpack-plan.json"], { signal, stdinFile: planFile });
    const output = path.join(job.directory, "image.tar");
    const image = `deploy-agent-local:${job.id}`;
    const buildArgs = ["exec", builder, "buildctl", "build", "--frontend=gateway.v0",
      "--local", "context=/home/user/context", "--local", "dockerfile=/home/user/plan",
      "--opt", `source=${RAILPACK_FRONTEND}`, "--opt", "filename=railpack-plan.json",
      "--opt", `build-arg:cache-key=${job.id}`, "--opt", "platform=linux/amd64",
      "--output", `type=docker,name=${image},compression-level=1`, "--progress=plain"];
    // Public compile-time variables are delivered as BuildKit secrets, never inherited from the agent.
    for (const [name, value] of Object.entries({
      ...(frontend ? { RAILPACK_SPA_OUTPUT_DIR: this.settings.staticDirectory } : {}),
      ...(this.settings.kind === "backend" && project.stack === "node" ? { RAILPACK_NO_SPA: "1" } : {}),
      ...railpackRuntimeVersionEnv(this.settings), ...this.settings.buildEnv })) {
      await this.docker(["exec", "-i", builder, "sh", "-c", `cat > /home/user/plan/${name}`], { signal, stdin: value });
      buildArgs.push("--secret", `id=${name},src=/home/user/plan/${name}`);
    }
    try {
      let current = "BuildKit собирает образ";
      const started = Date.now();
      await trackProgress(current, () => this.docker(buildArgs, { signal, timeoutMs: 10 * 60_000, stdoutFile: output,
        stderrFile: path.join(job.directory, "build.log"),
        onStderrLine: (line) => {
          const message = buildProgressMessage(line, progressMessages);
          if (message && message !== current) { current = message; this.progress?.({ message, elapsedSeconds: Math.floor((Date.now() - started) / 1000) }); }
        },
        maxBytes: SANDBOX_LIMITS.artifactBytes, label: "Сборка образа Railpack / BuildKit" }),
        this.progress ? (update) => this.progress!({ ...update, message: current }) : undefined);
    } catch (error) {
      const log = await readFile(path.join(job.directory, "build.log"), "utf8").catch(() => "");
      await this.docker(["logs", "--tail", "150", builder], { signal, timeoutMs: 10_000,
        stdoutFile: path.join(job.directory, "builder-stdout.log"), stderrFile: path.join(job.directory, "builder-stderr.log") }).catch(() => {});
      const events = await this.docker(["exec", builder, "cat", "/sys/fs/cgroup/memory.events"],
        { signal, timeoutMs: 5000 }).catch(() => "");
      const oomKilled = await this.docker(["inspect", "--format", "{{.State.OOMKilled}}", builder],
        { signal, timeoutMs: 5000 }).catch(() => "");
      const memoryBytes = await this.docker(["inspect", "--format", "{{.HostConfig.Memory}}", builder],
        { signal, timeoutMs: 5000 }).catch(() => "");
      const memoryMiB = Number(memoryBytes) / 1024 ** 2;
      if (events || oomKilled) {
        const kills = /^oom_kill\s+(\d+)$/m.exec(events)?.[1];
        await writeFile(path.join(job.directory, "build-resources.json"), JSON.stringify({
          memoryLimitMiB: Number.isSafeInteger(memoryMiB) && memoryMiB > 0 ? memoryMiB : buildkitMemoryMiB(),
          oomKilled: oomKilled.trim() === "true" || (Number(kills ?? 0) > 0 && /exit code: 137\s*$/.test(log)),
        }), { mode: 0o600 }).catch(() => {});
      }
      if (isPreProjectFrontendCrash(log)) {
        throw new TransientBuildInfrastructureError("Сборка образа Railpack / BuildKit: frontend завершился с кодом 139 до запуска проекта.");
      }
      throw error;
    }
    await trackProgress("Загружаем собранный образ в локальный Docker", () => this.docker(["load", "--input", output], { signal, timeoutMs: 120_000 }), this.progress);
    this.built = true;
  }
  override async collect(signal: AbortSignal): Promise<SandboxResult> {
    if (!this.buildJob || !this.built) throw new Error("Сборка Railpack не завершена.");
    return { analysis: await this.analysis(signal), context: this.buildJob.source,
      image: `deploy-agent-local:${this.buildJob.id}`, tests: this.settings.testCommand || this.project?.testCommand ? "passed" : "not-provided" };
  }
  override async cleanup(): Promise<void> {
    try { if (this.buildJob) await removeSandboxContainer(`agent-buildkit-${this.buildJob.id}`); }
    finally { await super.cleanup(); }
  }
}
