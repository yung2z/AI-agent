import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WORKER_IMAGE, workerCreateArgs, removeSandboxContainer } from "../sandbox/local-docker.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { deploymentSettings, RESOURCE_PROFILES, type DeploymentSettings } from "./settings.js";
import { SANDBOX_LIMITS, type SandboxJob, type SandboxRunner } from "../sandbox/types.js";
import { runProcess } from "../sandbox/process.js";
import { CloudruPublisher, type CloudPublisher } from "../cloudru/deploy.js";
import { loadCloudruConfig, type CloudruConfig } from "../cloudru/config.js";
import { removeRegistryArtifact } from "../cloudru/registry.js";
import { healthy, validateHealthPath } from "./health.js";
import { prepareSource } from "./source.js";
import { inspectStack } from "./stacks.js";
import { acquireDeployLock, cleanupExpiredContainers, cleanupWorkspace, JOBS_ROOT, loadJobs, saveJob, type DeploymentJob } from "./jobs.js";
import { preliminaryInfrastructure } from "../railpack.js";
import type { ProjectAnalysis } from "../railpack.js";
import { DeploymentCancelledError } from "../domain/errors.js";

export interface DeploymentReview {
  jobId: string; projectId: string; registry: string; image: string; service: string;
  resources: { cpu: string; memory: string; minInstances: number; maxInstances: number }; snapshotHash: string; sourceIdentity: string;
  port: number; environmentNames: string[]; buildEnvironmentNames: string[];
}
export interface DeployOptions {
  settings?: Partial<DeploymentSettings>;
  configure?: (analysis: ProjectAnalysis, defaults: DeploymentSettings, signal: AbortSignal) => Promise<DeploymentSettings>;
  entrypoint?: string; healthPath?: string; buildOnly?: boolean; analyzeOnly?: boolean;
  signal?: AbortSignal; approve?: (review: DeploymentReview, signal: AbortSignal) => Promise<boolean>;
  onStep?: (step: string) => void;
}
export interface DeployDependencies {
  runner?: SandboxRunner; publisher?: CloudPublisher;
  config?: CloudruConfig; publishImage?: typeof publishDockerImage;
  localHealth?: typeof localHealth; cloudHealth?: typeof healthy;
  cleanupLocal?: () => Promise<void>;
  jobsRoot?: string;
  removeImage?: typeof removeRegistryArtifact;
  cleanupJobContainers?: (id: string) => Promise<void>;
}

export async function publishDockerImage(image: string, target: string, config: CloudruConfig, directory: string, signal: AbortSignal): Promise<string> {
  const dockerConfig = path.join(directory, "docker-auth");
  await mkdir(dockerConfig, { mode: 0o700 });
  await writeFile(path.join(dockerConfig, "config.json"), "{}", { mode: 0o600 });
  const command = (args: string[], stdin?: string) => runProcess("docker", ["--config", dockerConfig, ...args], {
    signal, timeoutMs: 5 * 60_000, label: "Публикация образа", ...(stdin ? { stdin } : {}),
  });
  try {
    await command(["login", config.registry, "--username", config.keyId, "--password-stdin"], `${config.keySecret}\n`);
    await command(["tag", image, target]);
    await command(["push", target]);
    const digests: unknown = JSON.parse(await command(["image", "inspect", "--format", "{{json .RepoDigests}}", target]));
    const repository = target.slice(0, target.lastIndexOf(":"));
    const digest = Array.isArray(digests) && digests.find((entry: unknown) => typeof entry === "string"
      && entry.startsWith(`${repository}@sha256:`) && /@sha256:[a-f0-9]{64}$/.test(entry));
    if (typeof digest !== "string") throw new Error("Не удалось подтвердить digest опубликованного образа.");
    return digest;
  } finally { await rm(dockerConfig, { recursive: true, force: true }); }
}

async function localHealth(image: string, sandbox: SandboxJob, healthPath: string, signal: AbortSignal, settings = deploymentSettings()): Promise<void> {
  const name = `agent-check-${sandbox.id}`;
  const args = workerCreateArgs(sandbox);
  args[args.indexOf(`agent-job-${sandbox.id}`)] = name;
  args[args.indexOf("bridge")] = "none";
  args[args.indexOf("--cpus") + 1] = RESOURCE_PROFILES[settings.profile].cpu;
  args[args.indexOf("--memory") + 1] = settings.profile === "small" ? "512m" : "2048m";
  args[args.indexOf("--memory-swap") + 1] = args[args.indexOf("--memory") + 1]!;
  args[args.length - 1] = image;
  args.splice(args.length - 1, 0, "--env", `PORT=${settings.port}`, "--env", "NODE_ENV=production");
  const envFile = path.join(sandbox.directory, "runtime.env");
  if (Object.keys(settings.env).length) {
    if (Object.values(settings.env).some((value) => /[\r\n]/.test(value))) throw new Error("Многострочные переменные runtime пока не поддерживаются.");
    await writeFile(envFile, Object.entries(settings.env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
    args.splice(args.length - 1, 0, "--env-file", envFile);
  }
  const command = (argv: string[]) => runProcess("docker", argv, { signal, timeoutMs: 30_000, label: "Локальная проверка приложения" });
  try {
    await command(args); await command(["start", name]);
    const code = `const r=require('http').get({host:'127.0.0.1',port:${settings.port},path:${JSON.stringify(healthPath)}},s=>{s.destroy();process.exit(s.statusCode>=200&&s.statusCode<400?0:1)});r.setTimeout(2000,()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1));`;
    for (let attempt = 0; attempt < 10; attempt++) {
      try { await command(["run", "--rm", "--name", `agent-probe-${sandbox.id}`, "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${sandbox.expiresAt}`,
        "--network", `container:${name}`, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
        "--memory", "128m", "--pids-limit", "32", "--entrypoint", "node", WORKER_IMAGE, "-e", code]); return; }
      catch { signal.throwIfAborted(); await delay(1000, undefined, { signal }); }
    }
    throw new Error(`Приложение не прошло локальный health check на порту ${settings.port}. Проверьте запуск, переменные и привязку к 0.0.0.0.`);
  } finally { await removeSandboxContainer(`agent-probe-${sandbox.id}`); await removeSandboxContainer(name); await rm(envFile, { force: true }); }
}

export async function deployProject(source: string, options: DeployOptions = {}, deps: DeployDependencies = {}) {
  let settings = deploymentSettings({ ...options.settings, ...(options.healthPath ? { healthPath: options.healthPath } : {}) });
  let healthPath = validateHealthPath(options.healthPath ?? settings.healthPath);
  const jobsRoot = deps.jobsRoot ?? JOBS_ROOT;
  const release = await acquireDeployLock(jobsRoot);
  const id = randomUUID(), directory = path.join(jobsRoot, id);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, options.signal ?? new AbortController().signal, AbortSignal.timeout(SANDBOX_LIMITS.deadlineMs)]);
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt); process.once("SIGTERM", onInterrupt);
  const runner = deps.runner ?? new RailpackRunner();
  let publisher = deps.publisher;
  let job: DeploymentJob = { id, status: "preparing", createdAt: Date.now(), expiresAt: Date.now() + SANDBOX_LIMITS.deadlineMs, createAttempted: false, deployed: false, publishAttempted: false };
  let cloudConfig: CloudruConfig | undefined = deps.config;
  let workerCreated = false;
  let complete = false;
  const step = async (status: DeploymentJob["status"]) => { job.status = status; await saveJob(directory, job); options.onStep?.(status); };
  try {
    await mkdir(directory, { mode: 0o700 }); await saveJob(directory, job);
    options.onStep?.("preparing");
    await (deps.cleanupLocal ?? cleanupExpiredContainers)();
    // With the global lock held, older unfinished jobs cannot belong to a live deployment.
    for (const previous of await loadJobs(jobsRoot)) {
      if (previous.job.id === id || previous.job.deployed || ["completed", "built", "cancelled"].includes(previous.job.status)) continue;
      await (deps.cleanupJobContainers ?? cleanupJobContainers)(previous.job.id);
      if (previous.job.createAttempted && previous.job.service) {
        const config = deps.config ?? loadCloudruConfig();
        if (config.projectId !== previous.job.projectId || config.registry !== previous.job.registry) throw new Error("Для очистки прерванного деплоя восстановите исходные настройки Cloud.ru и выполните deploy-cleanup.");
        await (deps.publisher ?? new CloudruPublisher(config)).removeOwned(previous.job.service, previous.job.id);
        previous.job.createAttempted = false;
        await saveJob(previous.directory, previous.job);
      }
      if (previous.job.publishAttempted) {
        const config = deps.config ?? loadCloudruConfig();
        if (config.projectId !== previous.job.projectId || config.registry !== previous.job.registry) throw new Error("Для очистки образа нужны настройки исходного проекта.");
        try {
          await (deps.removeImage ?? removeRegistryArtifact)(config, previous.job.id);
          previous.job.publishAttempted = false;
        } catch {
          previous.job.status = "cleanup-required";
          previous.job.error = "Сервис удалён; образ ожидает очистки. Для удаления образов нужна ar.admin на исходный реестр.";
          await saveJob(previous.directory, previous.job);
          options.onStep?.("registry-cleanup-pending");
          await cleanupWorkspace(previous.directory, previous.job.id, jobsRoot);
          continue;
        }
      }
      previous.job.status = "cancelled"; await saveJob(previous.directory, previous.job);
      await cleanupWorkspace(previous.directory, previous.job.id, jobsRoot);
    }
    const prepared = await prepareSource(source, directory, signal, options.entrypoint);
    job.sourceIdentity = prepared.identity; job.snapshotHash = prepared.hash;
    const sandbox = { id, directory, source: prepared.directory, entrypoint: prepared.entrypoint, expiresAt: job.expiresAt };
    workerCreated = true;
    await runner.create(sandbox, signal);
    await step("analyzing"); await runner.execute("analyze", signal);
    if (options.analyzeOnly) {
      const analysis = { ...await runner.analysis(signal), environmentVariables: prepared.environmentVariables, portHints: prepared.portHints };
      await step("completed"); complete = true;
      return { mode: "inspect", jobId: id, analysis, infrastructure: preliminaryInfrastructure(analysis) };
    }
    const analysis = { ...await runner.analysis(signal), environmentVariables: prepared.environmentVariables, portHints: prepared.portHints };
    const project = await inspectStack(prepared.directory, analysis, options.entrypoint);
    if (project.databaseHints.length) throw new Error("В проекте найдены зависимости базы данных. Автоматическое подключение внешних сервисов пока не поддерживается этим HTTP MVP.");
    if (options.configure) settings = deploymentSettings(await abortable(options.configure(analysis, settings, signal), signal));
    healthPath = validateHealthPath(settings.healthPath);
    runner.configure?.(settings);
    await step("dependencies"); await runner.execute("dependencies", signal);
    await step("building"); await runner.execute("build-test", signal);
    const result = await runner.collect(signal);
    job.image = result.image;
    await (deps.localHealth ?? localHealth)(result.image, sandbox, healthPath, signal, settings);
    if (options.buildOnly) {
      await step("built"); complete = true;
      return { mode: "build", jobId: id, image: result.image, tests: result.tests, analysis: result.analysis };
    }
    const config = deps.config ?? loadCloudruConfig();
    cloudConfig = config;
    job.projectId = config.projectId; job.registry = config.registry; job.service = `agent-${id}`;
    const target = `${config.registry}/agent-${id}:snapshot`;
    await step("awaiting-approval");
    const approved = await abortable(options.approve?.({ jobId: id, projectId: config.projectId, registry: config.registry,
      image: target, service: job.service, resources: { ...RESOURCE_PROFILES[settings.profile], minInstances: settings.keepWarm ? 1 : 0 }, snapshotHash: prepared.hash, sourceIdentity: prepared.identity,
      port: settings.port, environmentNames: Object.keys(settings.env), buildEnvironmentNames: Object.keys(settings.buildEnv) }, signal) ?? Promise.resolve(false), signal);
    if (!approved) { await step("cancelled"); return { mode: "deploy", jobId: id, status: "cancelled", image: result.image }; }
    signal.throwIfAborted();
    job.publishAttempted = true; await step("publishing");
    const digest = await (deps.publishImage ?? publishDockerImage)(result.image, target, config, directory, signal);
    publisher ??= new CloudruPublisher(config);
    job.createAttempted = true;
    await step("starting"); // Record intent before the POST so interrupted creation can be reconciled.
    await publisher.create(job.service, digest, id, signal, settings);
    const healthDeadline = Date.now() + 180_000;
    while (Date.now() < healthDeadline) {
      signal.throwIfAborted();
      const url = await publisher.publicUrl(job.service, id, signal);
      if (url && await (deps.cloudHealth ?? healthy)(url, healthPath, signal)) {
        job.url = url; job.deployed = true; await step("completed"); complete = true;
        return { mode: "deploy", jobId: id, status: "completed", url, image: digest, tests: result.tests };
      }
      await delay(3000, undefined, { signal });
    }
    throw new Error("Облачное приложение не прошло health check за 3 минуты.");
  } catch (error) {
    job.status = signal.aborted || error instanceof DeploymentCancelledError ? "cancelled" : "failed";
    // Only messages produced by our boundaries are persisted, never SDK errors or repository logs.
    let message = error instanceof SyntaxError ? "Недопустимый JSON в исходниках или ответе инструмента."
      : error instanceof Error ? error.message : "Ошибка задания.";
    for (const [key, value] of Object.entries(process.env)) {
      if (/SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL/i.test(key) && value && value.length >= 8) message = message.split(value).join("[REDACTED]");
    }
    if (deps.config?.keySecret) message = message.split(deps.config.keySecret).join("[REDACTED]");
    for (const value of Object.values(settings.env)) if (value.length >= 4) message = message.split(value).join("[REDACTED]");
    job.error = message.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 500);
    await saveJob(directory, job).catch(() => {});
    throw new Error(`Задание ${id}: ${job.error}`);
  } finally {
    const failures: string[] = [];
    // Stop all project code before waiting for any cloud API cleanup.
    if (workerCreated) { try { await runner.cleanup(); } catch { failures.push("Docker-контейнер"); } }
    if (!complete && job.createAttempted && publisher && job.service) {
      try { await publisher.removeOwned(job.service, id); job.createAttempted = false; }
      catch { failures.push("облачный сервис"); }
    }
    if (!complete && !job.createAttempted && job.publishAttempted && cloudConfig) {
      try { await (deps.removeImage ?? removeRegistryArtifact)(cloudConfig, id); job.publishAttempted = false; }
      catch { failures.push("образ Artifact Registry"); }
    }
    try { await cleanupWorkspace(directory, id, jobsRoot); } catch { failures.push("временные файлы"); }
    if (failures.length) { job.status = "cleanup-required"; job.error = `${job.error ? `${job.error} ` : ""}Не удалось очистить: ${failures.join(", ")}. Выполните deploy-cleanup.`.slice(0, 1000); }
    await saveJob(directory, job).catch(() => {});
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onInterrupt);
    await release();
    if (failures.length) throw new Error(`Задание ${id}: ${job.error}`);
  }
}

export async function cleanupDeployments(jobId?: string): Promise<{ cleaned: string[] }> {
  const release = await acquireDeployLock();
  try {
    await cleanupExpiredContainers();
    const jobs = await loadJobs(); const cleaned: string[] = [];
    for (const { directory, job } of jobs) {
      if (jobId ? job.id !== jobId : job.deployed || job.status === "completed" || job.expiresAt > Date.now()) continue;
      await cleanupJobContainers(job.id);
      if (job.createAttempted && job.service) {
        const config = loadCloudruConfig();
        if (config.projectId !== job.projectId || config.registry !== job.registry) throw new Error("Для очистки нужны настройки исходного проекта и реестра.");
        await new CloudruPublisher(config).removeOwned(job.service, job.id);
        job.createAttempted = false;
        job.deployed = false; delete job.url;
        await saveJob(directory, job);
      }
      if (job.publishAttempted) {
        const config = loadCloudruConfig();
        if (config.projectId !== job.projectId || config.registry !== job.registry) throw new Error("Для очистки образа нужны настройки исходного проекта.");
        try { await removeRegistryArtifact(config, job.id); job.publishAttempted = false; }
        catch (error) { job.status = "cleanup-required"; await saveJob(directory, job); throw error; }
      }
      job.status = "cancelled"; await saveJob(directory, job);
      // Only fixed children of a validated UUID job directory may be recursively deleted.
      await cleanupWorkspace(directory, job.id);
      for (const image of [`deploy-agent-local:${job.id}`, ...(job.registry ? [`${job.registry}/agent-${job.id}:snapshot`] : [])]) {
        await runProcess("docker", ["image", "rm", image], { timeoutMs: 30_000 }).catch(() => {});
      }
      cleaned.push(job.id);
    }
    if (jobId && !cleaned.length) throw new Error("Задание не найдено.");
    return { cleaned };
  } finally { await release(); }
}

async function cleanupJobContainers(id: string): Promise<void> {
  await removeSandboxContainer(`agent-buildkit-${id}`);
  await removeSandboxContainer(`agent-probe-${id}`);
  await removeSandboxContainer(`agent-job-${id}`);
  await removeSandboxContainer(`agent-check-${id}`);
}

export async function inspectSandbox(source: string, options: { entrypoint?: string; onStep?: (step: string) => void } = {}) {
  const result = await deployProject(source, { ...options, analyzeOnly: true });
  if (!("analysis" in result) || !result.analysis) throw new Error("Анализ не завершён.");
  return { mode: "inspect", jobId: result.jobId, analysis: result.analysis, infrastructure: preliminaryInfrastructure(result.analysis) };
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Задание отменено во время подтверждения."));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
