import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WORKER_IMAGE, workerCreateArgs, removeSandboxContainer } from "../sandbox/local-docker.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { deploymentSettings, RESOURCE_PROFILES, type DeploymentSettings } from "./settings.js";
import { SANDBOX_LIMITS, type SandboxJob, type SandboxRunner } from "../sandbox/types.js";
import { runProcess } from "../sandbox/process.js";
import { CloudruPublisher, type CloudPublisher } from "../cloudru/deploy.js";
import { loadCloudruConfig, type CloudruConfig } from "../cloudru/config.js";
import { removeRegistryArtifact, publishDockerImage } from "../cloudru/registry.js";
import { cleanupManagedKubernetes, expiredManagedKubernetesTest } from "./kubernetes-cloud.js";
import { healthy, validateHealthPath, verifyTelegramWebhook } from "./health.js";
import { prepareSource } from "./source.js";
import { acquireDeployLock, cleanupExpiredContainers, cleanupWorkspace, JOBS_ROOT, loadJobs, saveJob, type DeploymentJob } from "./jobs.js";
import { preliminaryInfrastructure } from "../railpack.js";
import type { ProjectAnalysis } from "../railpack.js";
import { DeploymentCancelledError, TransientBuildInfrastructureError } from "../domain/errors.js";
import { fetchPriceCatalog, assertCurrentCatalog, priceScheduleKey, type PriceCatalog } from "../cloudru/pricing.js";
import { estimateDeployment, type DeploymentEstimate } from "./cost.js";
import { authorizeDeployment, loadDeploymentPolicy, loadExecutionLimits, type DeploymentPolicy } from "../security/deployment-policy.js";
import { diagnosticEvidence, applyRepair, type DiagnosticEvidence, type RepairSettings } from "./diagnostics.js";
import type { SandboxResult } from "../sandbox/types.js";
import { withLlmBudget, type LlmRequestBudget } from "../llm/budget.js";
import { parseRuntimeStats, type RuntimeObservation } from "./observations.js";
import { trackProgress, type ProgressHandler } from "../sandbox/progress.js";
import { assertUserBudget, monthlyBudget } from "./user-budget.js";
import { projectIdentity, recordEvent, saveProjectSnapshot } from "./project-history.js";
import { withTestPostgres } from "../sandbox/postgres-check.js";
import { deployManagedApplication, type ManagedReview } from "./managed-deployment.js";
import { createApplicationPlan, inspectDependencyEvidence, type DependencyEvidence } from "./application-plan.js";
import type { DeploymentPlan } from "../domain/deployment-plan.js";
import { startApplicationPreview } from "./local-preview.js";
import { cleanupLocalCompose } from "./compose-local.js";
import { stopLocalKubernetes } from "./kubernetes-local.js";
import { loadDeploymentSpec, saveDeploymentSpec } from "./deployment-spec.js";
import { deployStaticSite, cleanupStaticSite, type StaticReview } from "./static-deployment.js";
import { TelegramBot } from "../cloudru/telegram.js";
import { wrapPollingBot } from "../sandbox/bot-runtime.js";
import { telegramEgress, cleanupTelegramEgress } from "../sandbox/telegram-egress.js";

export interface DeploymentReview {
  jobId: string; projectId: string; registry: string; image: string; service: string;
  resources: { cpu: string; memory: string; minInstances: number; maxInstances: number }; snapshotHash: string; sourceIdentity: string;
  port: number; environmentNames: string[]; buildEnvironmentNames: string[];
  estimate: DeploymentEstimate; planDigest: string;
  monthlyBudgetRub?: number;
}
export interface DeployOptions {
  intentSummary?: string;
  conversationId?: string;
  expectedSnapshotHash?: string;
  approveStatic?: (review: StaticReview, signal: AbortSignal) => Promise<boolean>;
  updateJobId?: string;
  approveManaged?: (review: ManagedReview, signal: AbortSignal) => Promise<boolean>;
  monthlyBudgetRub?: number;
  settings?: Partial<DeploymentSettings>;
  configure?: (analysis: ProjectAnalysis, defaults: DeploymentSettings, signal: AbortSignal, plan?: DeploymentPlan, evidence?: DependencyEvidence) => Promise<DeploymentSettings>;
  entrypoint?: string; healthPath?: string; buildOnly?: boolean; analyzeOnly?: boolean; localPreview?: boolean;
  signal?: AbortSignal; approve?: (review: DeploymentReview, signal: AbortSignal) => Promise<boolean>;
  onStep?: (step: string) => void;
  onProgress?: ProgressHandler;
  diagnose?: (evidence: DiagnosticEvidence, settings: DeploymentSettings, signal: AbortSignal) => Promise<RepairSettings | undefined>;
  reviewRuntime?: (observation: RuntimeObservation, analysis: ProjectAnalysis, settings: DeploymentSettings, signal: AbortSignal) => Promise<DeploymentSettings["profile"]>;
}
export interface DeployDependencies {
  startPreview?: typeof startApplicationPreview;
  runner?: SandboxRunner; publisher?: CloudPublisher;
  config?: CloudruConfig; publishImage?: typeof publishDockerImage;
  localHealth?: typeof localHealth; cloudHealth?: typeof healthy;
  cleanupLocal?: () => Promise<void>;
  jobsRoot?: string;
  removeImage?: typeof removeRegistryArtifact;
  cleanupJobContainers?: (id: string) => Promise<void>;
  pricing?: (signal: AbortSignal) => Promise<PriceCatalog>;
  policy?: DeploymentPolicy;
}

export { publishDockerImage } from "../cloudru/registry.js";

export async function localHealth(image: string, sandbox: SandboxJob, healthPath: string, signal: AbortSignal, settings = deploymentSettings(), databaseNetwork?: string): Promise<RuntimeObservation | void> {
  if (settings.database && !databaseNetwork) return withTestPostgres(image, sandbox, settings, signal,
    (testSettings, network) => localHealth(image, sandbox, healthPath, signal, testSettings, network));
  if (databaseNetwork && databaseNetwork !== `agent-dbnet-${sandbox.id}`) throw new Error("Недопустимая сеть проверки БД.");
  const name = `agent-check-${sandbox.id}`;
  // A polling preflight must never consume real updates or compete with the running release.
  const egress = settings.bot?.mode === "webhook" ? await telegramEgress(sandbox.id, signal) : undefined;
  const args = workerCreateArgs(sandbox);
  args[args.indexOf(`agent-job-${sandbox.id}`)] = name;
  args[args.indexOf("bridge")] = egress?.network ?? databaseNetwork ?? "none";
  args[args.indexOf("--cpus") + 1] = RESOURCE_PROFILES[settings.profile].cpu;
  args[args.indexOf("--memory") + 1] = settings.profile === "small" ? "512m" : "2048m";
  args[args.indexOf("--memory-swap") + 1] = args[args.indexOf("--memory") + 1]!;
  args[args.length - 1] = image;
  args[args.indexOf("--log-driver") + 1] = "local";
  args.splice(args.length - 1, 0, "--log-opt", "max-size=1m", "--log-opt", "max-file=1", "--log-opt", "compress=false");
  args.splice(args.length - 1, 0, "--env", `PORT=${settings.port}`, "--env", "NODE_ENV=production");
  if (egress) args.splice(args.length - 1, 0, "--add-host", `api.telegram.org:${egress.address}`);
  const envFile = path.join(sandbox.directory, "runtime.env");
  if (Object.keys(settings.env).length) {
    if (Object.values(settings.env).some((value) => /[\r\n]/.test(value))) throw new Error("Многострочные переменные runtime пока не поддерживаются.");
    await writeFile(envFile, Object.entries(settings.env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
    args.splice(args.length - 1, 0, "--env-file", envFile);
  }
  const command = (argv: string[]) => runProcess("docker", argv, { signal, timeoutMs: 30_000, label: "Локальная проверка приложения" });
  try {
    await command(args); await command(["start", name]);
    const startupDeadline = Date.now() + 90_000;
    const code = `const r=require('http').get({host:'127.0.0.1',port:${settings.port},path:${JSON.stringify(healthPath)}},s=>{s.destroy();process.exit(s.statusCode>=200&&s.statusCode<400?0:1)});r.setTimeout(2000,()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1));`;
    for (let attempt = 0; attempt < 60 && Date.now() < startupDeadline; attempt++) {
      try { await command(["run", "--rm", "--name", `agent-probe-${sandbox.id}`, "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${sandbox.expiresAt}`,
        "--network", `container:${name}`, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
        "--memory", "128m", "--pids-limit", "32", "--entrypoint", "node", WORKER_IMAGE, "-e", code]);
        try { return parseRuntimeStats(JSON.parse(await command(["stats", "--no-stream", "--format", "{{json .}}", name]))); }
        catch { signal.throwIfAborted(); return parseRuntimeStats({}); }
      }
      catch {
        signal.throwIfAborted();
        const running = await command(["inspect", "--format", "{{.State.Running}}", name]);
        if (running === "false") break;
        await delay(1000, undefined, { signal });
      }
    }
    throw new Error(`Приложение не прошло локальный health check на порту ${settings.port}. Проверьте запуск, переменные и привязку к 0.0.0.0.`);
  } catch (error) {
    try {
      const state = JSON.parse(await command(["inspect", "--format", "{{json .State}}", name]));
      await writeFile(path.join(sandbox.directory, "runtime-state.json"), JSON.stringify({
        containerStatus: state.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled,
      }), { mode: 0o600 });
    } catch { /* Failure to inspect is not evidence of an application exit. */ }
    await runProcess("docker", ["logs", "--tail", "100", name], { signal, timeoutMs: 10_000, label: "Диагностика запуска",
      stdoutFile: path.join(sandbox.directory, "runtime-stdout.log"), stderrFile: path.join(sandbox.directory, "runtime-stderr.log") }).catch(() => {});
    throw error;
  } finally {
    await removeSandboxContainer(`agent-probe-${sandbox.id}`); await removeSandboxContainer(name); await rm(envFile, { force: true });
    if (egress) await cleanupTelegramEgress(sandbox.id);
  }
}

export async function deployProject(source: string, options: DeployOptions = {}, deps: DeployDependencies = {}) {
  const userBudget = options.monthlyBudgetRub === undefined ? undefined : monthlyBudget(options.monthlyBudgetRub);
  const executionLimits = deps.policy ?? await loadExecutionLimits();
  const llmBudget: LlmRequestBudget = { maxRequests: 3 + executionLimits.maxDiagnosticAttempts, requests: 0, inputBytes: 0, maxKopecks: executionLimits.maxLlmRubPerJob * 100 };
  if ("llmTariff" in executionLimits && executionLimits.llmTariff) llmBudget.ownerTariff = executionLimits.llmTariff;
  let settings = deploymentSettings({ ...options.settings, ...(options.healthPath ? { healthPath: options.healthPath } : {}) });
  let healthPath = validateHealthPath(options.healthPath ?? settings.healthPath);
  const jobsRoot = deps.jobsRoot ?? JOBS_ROOT;
  const release = await acquireDeployLock(jobsRoot);
  const id = randomUUID(), directory = path.join(jobsRoot, id);
  const controller = new AbortController();
  const deadlineMs = executionLimits.maxJobMinutes * 60_000;
  const signal = AbortSignal.any([controller.signal, options.signal ?? new AbortController().signal, AbortSignal.timeout(deadlineMs)]);
  llmBudget.signal = signal;
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt); process.once("SIGTERM", onInterrupt);
  const runner = deps.runner ?? new RailpackRunner(options.onProgress);
  let publisher = deps.publisher;
  let job: DeploymentJob = { id, status: "preparing", createdAt: Date.now(), expiresAt: Date.now() + deadlineMs, createAttempted: false, deployed: false, publishAttempted: false };
  let cloudConfig: CloudruConfig | undefined = deps.config;
  let workerCreated = false;
  let complete = false;
  let previous: Awaited<ReturnType<typeof loadJobs>>[number] | undefined;
  let updateApplied = false;
  let localUpdateApplied = false;
  let restorationFailed = false;
  const step = async (status: DeploymentJob["status"]) => { job.status = status; await saveJob(directory, job); await recordEvent(directory, status); options.onStep?.(status); };
  try {
    await mkdir(directory, { mode: 0o700 }); await saveJob(directory, job);
    if (options.intentSummary) await writeFile(path.join(directory, "deployment-intent.json"), JSON.stringify({ summary: options.intentSummary, conversationId: options.conversationId }), { mode: 0o600 });
    if (options.updateJobId) {
      previous = (await loadJobs(jobsRoot)).find(({ job: saved }) => saved.id === options.updateJobId);
      if (!previous?.job.deployed || previous.job.status !== "completed" ||
        previous.job.deploymentTarget && !["container-apps", "s3", ...(options.localPreview ? ["local-compose"] : [])].includes(previous.job.deploymentTarget) ||
        !previous.job.service && previous.job.deploymentTarget !== "s3" && !options.localPreview) {
        throw new Error("Для обновления нужен работающий деплой из истории.");
      }
      if (previous.job.projectKey !== projectIdentity(source).projectKey) throw new Error("Репозиторий отличается от исходного приложения.");
      job.deploymentId = previous.job.deploymentId ?? previous.job.id;
      job.previousJobId = previous.job.id;
      job.serviceOwnerId = previous.job.serviceOwnerId ?? previous.job.id;
      if ((settings.staticHosting === "s3") !== (previous.job.deploymentTarget === "s3")) throw new Error("Обновление сохраняет исходный способ размещения. Для смены создайте отдельный деплой.");
    }
    options.onStep?.("preparing");
    await (deps.cleanupLocal ?? cleanupExpiredContainers)();
    // With the global lock held, older unfinished jobs cannot belong to a live deployment.
    for (const previous of await loadJobs(jobsRoot)) {
      if (previous.job.id === id || previous.job.deployed || ["completed", "built", "cancelled"].includes(previous.job.status)) continue;
      // Other executors own their resource journals and cleanup. A new container
      // deployment must not hide a pending cluster/VM deletion as "cancelled".
      if (previous.job.deploymentTarget && !["container-apps", "s3"].includes(previous.job.deploymentTarget)) continue;
      if (previous.job.previousJobId) {
        const journal = await readFile(path.join(previous.directory, previous.job.deploymentTarget === "s3" ? "static-state.json" : "update-state.json"), "utf8")
          .then(value => JSON.parse(value)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
        if (journal?.status && !["restored", "completed"].includes(journal.status)) throw new Error(`Восстановите прерванное обновление командой update-recover ${previous.job.id}.`);
        if (journal?.status === "restored") continue;
      }
      if (previous.job.deploymentTarget === "s3") {
        throw new Error(`Предыдущее S3-задание требует проверки. Выполните update-recover ${previous.job.id} или deploy-cleanup ${previous.job.id}.`);
      }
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
    const prepared = await trackProgress("Скачиваем и проверяем снимок исходников", () => prepareSource(source, directory, signal, options.entrypoint, settings.appDirectory), options.onProgress);
    if (options.expectedSnapshotHash && prepared.hash !== options.expectedSnapshotHash) throw new Error("Репозиторий изменился после обсуждения. Запустите анализ заново, чтобы согласовать актуальный проект.");
    job.sourceIdentity = prepared.identity; job.snapshotHash = prepared.hash;
    Object.assign(job, projectIdentity(source), userBudget === undefined ? {} : { monthlyBudgetRub: userBudget });
    await saveJob(directory, job);
    const sandbox = { id, directory, source: prepared.directory, entrypoint: prepared.entrypoint, expiresAt: job.expiresAt, executablePaths: prepared.executablePaths };
    workerCreated = true;
    await runner.create(sandbox, signal);
    let diagnosesUsed = 0;
    const unknownAnalysis: ProjectAnalysis = { railpackVersion: null, providers: [], packageManager: null, runtime: null,
      isStaticFrontend: null, hasStartCommand: false, buildSteps: [], runtimeVersions: [], detectedFrameworks: [], databaseHints: [], availableScripts: [], limitations: [] };
    async function repairFailure(stage: DiagnosticEvidence["stage"], facts: ProjectAnalysis, error: unknown) {
      signal.throwIfAborted();
      const recordedEvidence = await diagnosticEvidence(directory, stage, diagnosesUsed + 1, facts, settings, error).catch(() => undefined);
      if (recordedEvidence) await writeFile(path.join(directory, "last-failure.json"), JSON.stringify(recordedEvidence, null, 2), { mode: 0o600 }).catch(() => {});
      const transient = error instanceof TransientBuildInfrastructureError;
      if ((!options.diagnose && !transient) || diagnosesUsed >= executionLimits.maxDiagnosticAttempts) {
        if (recordedEvidence?.buildResources?.oomKilled) throw new Error(`Сборщику не хватило памяти при лимите ${recordedEvidence.buildResources.memoryLimitMiB} МиБ. Подробности сохранены в истории задания.`);
        if (!options.diagnose && recordedEvidence?.execution?.startupBuildDetected && recordedEvidence.execution.runtimeCommandCandidate) {
          throw new Error(`Команда запуска повторяет сборку уже собранного приложения. Укажите --start-command "${recordedEvidence.execution.runtimeCommandCandidate}" или подтвердите запуск готового сервера в интерактивном режиме.`);
        }
        throw error;
      }
      await runner.cleanup();
      diagnosesUsed++;
      await recordEvent(directory, `diagnosing-${stage}`);
      if (transient) options.onStep?.("retrying-infrastructure");
      else {
        const evidence = await diagnosticEvidence(directory, stage, diagnosesUsed, facts, settings, error);
        const repair = await abortable(withLlmBudget(llmBudget, () => options.diagnose!(evidence, structuredClone(settings), signal)), signal);
        if (!repair) throw error;
        settings = applyRepair(settings, repair);
        await saveProjectSnapshot(directory, prepared.directory, facts, settings, userBudget);
      }
      for (const name of ["snapshot.tar", "build-source.tar", "railpack-plan.json", "image.tar", "runtime-stdout.log", "runtime-stderr.log", "runtime-state.json", "builder-stdout.log", "builder-stderr.log", "analyze.log"]) await rm(path.join(directory, name), { force: true });
      await runner.create(sandbox, signal);
    }
    async function analyzeSnapshot(): Promise<ProjectAnalysis> {
      while (true) {
        try {
          await step("analyzing"); await trackProgress("Railpack определяет среду и команды проекта", () => runner.execute("analyze", signal), options.onProgress);
          return { ...await runner.analysis(signal), environmentVariables: prepared.environmentVariables, portHints: prepared.portHints };
        } catch (error) { await repairFailure("analysis", unknownAnalysis, error); }
      }
    }
    let analysis = await analyzeSnapshot();
    const dependencyEvidence = await inspectDependencyEvidence(prepared.directory);
    const applicationPlan = createApplicationPlan(analysis, dependencyEvidence);
    await saveProjectSnapshot(directory, prepared.directory, analysis, settings, userBudget, applicationPlan, dependencyEvidence);
    if (options.analyzeOnly) {
      await step("completed"); complete = true;
      return { mode: "inspect", jobId: id, analysis, applicationPlan, dependencyEvidence, infrastructure: preliminaryInfrastructure(analysis) };
    }
    const analyzedDirectory = settings.appDirectory;
    if (options.configure) settings = deploymentSettings(await abortable(withLlmBudget(llmBudget, () => options.configure!(analysis, settings, signal, applicationPlan, dependencyEvidence)), signal));
    if (settings.appDirectory !== analyzedDirectory) throw new Error("Для изменения каталога приложения нужен новый анализ.");
    await saveProjectSnapshot(directory, prepared.directory, analysis, settings, userBudget, applicationPlan, dependencyEvidence);
    healthPath = validateHealthPath(settings.healthPath);
    let botIdentity: { id: number; is_bot: true; username: string } | undefined;
    let botClient: TelegramBot | undefined;
    if (settings.bot) {
      const token = settings.env[settings.bot.tokenVariable];
      if (!token) throw new Error(`Введите токен от BotFather в runtime-переменную ${settings.bot.tokenVariable}.`);
      botClient = new TelegramBot(token);
      botIdentity = await botClient.identity(signal);
      job.botUrl = `https://t.me/${botIdentity.username}`;
      if (settings.bot.mode === "webhook") settings.env[settings.bot.secretVariable] ??= randomBytes(32).toString("hex");
      else { settings.healthPath = "/health"; healthPath = "/health"; }
      if (settings.bot.mode === "webhook" && !/^[a-zA-Z0-9_-]{1,256}$/.test(settings.env[settings.bot.secretVariable]!)) throw new Error("Секрет webhook должен содержать 1–256 латинских букв, цифр, дефисов или подчёркиваний.");
    }
    let result: SandboxResult | undefined;
    let observation: RuntimeObservation | void = undefined;
    for (let attempt = 0; attempt <= executionLimits.maxDiagnosticAttempts; attempt++) {
      let stage: "build" | "health" = "build";
      try {
        runner.configure?.(settings);
        await step("dependencies"); await runner.execute("dependencies", signal);
        await step("building"); await runner.execute("build-test", signal);
        result = await runner.collect(signal);
        if (settings.bot?.mode === "polling") result.image = await wrapPollingBot(result.image, sandbox, signal);
        job.image = result.image; stage = "health";
        options.onStep?.("checking-local");
        await recordEvent(directory, "checking-local");
        observation = await trackProgress(`Проверяем запуск приложения и HTTP на порту ${settings.port}`, () => (deps.localHealth ?? localHealth)(result!.image, sandbox, healthPath, signal, settings), options.onProgress);
        break;
      } catch (error) {
        await repairFailure(stage, analysis, error);
        analysis = await analyzeSnapshot();
      }
    }
    if (!result) throw new Error("Сборка не завершилась после разрешённых попыток.");
    if (observation && options.reviewRuntime) {
      const profile = await abortable(withLlmBudget(llmBudget, () => options.reviewRuntime!(observation!, analysis, structuredClone(settings), signal)), signal);
      const revised = deploymentSettings({ ...settings, profile });
      if (revised.profile !== settings.profile) {
        settings = revised;
        await saveProjectSnapshot(directory, prepared.directory, analysis, settings, userBudget);
        observation = await (deps.localHealth ?? localHealth)(result.image, sandbox, healthPath, signal, settings);
      }
    }
    if (settings.budget) { job.budget = settings.budget; await saveJob(directory, job); }
    await saveDeploymentSpec(directory, source, settings, options.localPreview ? "local-http" : "cloudru");
    if (options.buildOnly) {
      await step("built"); complete = true;
      return { mode: "build", jobId: id, image: result.image, tests: result.tests, analysis: result.analysis, runtimeVersionOverrides:settings.runtimeVersions, observation };
    }
    if (settings.staticHosting === "s3" && !options.localPreview) {
      const deployed = await deployStaticSite({ directory, job, settings, image: result.image, signal,
        ...(previous ? { previous } : {}), approve: options.approveStatic ?? (async () => false),
        progress: message => options.onProgress?.({ message, elapsedSeconds: 0 }),
      });
      if (!deployed) { await step("cancelled"); return { mode: "deploy", jobId: id, status: "cancelled", image: result.image }; }
      job.url = deployed.url; job.deployed = true;
      await step("completed"); complete = true;
      if (previous) { previous.job.deployed = false; previous.job.replacedBy = id; await saveJob(previous.directory, previous.job); }
      return { mode: "deploy", jobId: id, status: "completed", url: deployed.url, image: result.image, tests: result.tests, staticReport: deployed };
    }
    if (options.localPreview) {
      job.deploymentTarget = "local-compose";
      job.createAttempted = !previous;
      await step("starting");
      const runtimeId = previous?.job.deploymentId ?? previous?.job.id;
      if (previous) {
        if (!previous.job.url) throw new Error("Не сохранён адрес локального приложения.");
        localUpdateApplied = true;
        await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id, status: "applying" }), { mode: 0o600 });
      }
      if (settings.bot?.mode === "polling") await botClient!.enablePolling(signal);
      const url = await (deps.startPreview ?? startApplicationPreview)(sandbox, result.image, settings, signal,
        (message) => options.onProgress?.({ message, elapsedSeconds: 0 }),
        ...(previous ? [{ id: runtimeId!, directory: path.join(jobsRoot, runtimeId!), url: previous.job.url! }] : []));
      await saveDeploymentSpec(directory, source, settings, "local-http");
      job.url = url; job.deployed = true;
      job.createAttempted = true;
      await step("completed"); complete = true;
      if (previous) {
        previous.job.deployed = false; previous.job.replacedBy = id; await saveJob(previous.directory, previous.job);
        await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id, status: "completed" }), { mode: 0o600 });
      }
      return { mode: "deploy", jobId: id, status: "completed", url, image: result.image, tests: result.tests, preview: true,
        ...(job.botUrl ? { botUrl: job.botUrl } : {}) };
    }
    const config = deps.config ?? loadCloudruConfig();
    cloudConfig = config;
    if (previous && (previous.job.projectId !== config.projectId || previous.job.registry !== config.registry)) {
      throw new Error("Для обновления восстановите проект и реестр исходного деплоя.");
    }
    if (previous && (settings.database || settings.compute === "vm")) throw new Error("Для переноса приложения на VM создайте отдельный деплой.");
    if (settings.database || settings.compute === "vm") {
      job.deploymentTarget='vm';
      job.projectId=config.projectId;job.registry=config.registry;
      await writeFile(path.join(directory,'managed-resume.json'),JSON.stringify({
        settings:{...settings,env:{},buildEnv:{}},runtimeVariableNames:Object.keys(settings.env),snapshotHash:prepared.hash,
      },null,2),{mode:0o600});
      await step("awaiting-approval");
      const managed=await deployManagedApplication({jobId:id,directory,config,settings,image:result.image,snapshotHash:prepared.hash,signal,
        ...(userBudget===undefined?{}:{monthlyBudgetRub:userBudget}),
        approve:options.approveManaged??(async()=>false),
        publish:async(target)=>{
          job.publishAttempted=true;
          await step("publishing");
          const digest=await (deps.publishImage??publishDockerImage)(result!.image,target,config,directory,signal);
          job.image=digest;await saveJob(directory,job);return digest;
        },beforeCreate:async()=>{job.createAttempted=true;await saveJob(directory,job);},onStep:message=>options.onStep?.(message)});
      if(managed.status==='cancelled'){await step('cancelled');return {mode:'deploy',jobId:id,status:'cancelled',image:result.image};}
      job.url=managed.url;job.deployed=true;
      await writeFile(path.join(directory,'managed-report.json'),JSON.stringify(managed,null,2),{mode:0o600});
      await step('completed');complete=true;
      return {mode:'deploy',jobId:id,status:'completed',url:managed.url,image:managed.image,tests:result.tests,managedReport:managed};
    }
    const policy = deps.policy ?? await loadDeploymentPolicy(config);
    const catalog = await (deps.pricing ?? fetchPriceCatalog)(signal);
    const llmUsage = { requests: llmBudget.authorizedRequests ?? 0, reservedKopecks: llmBudget.reservedKopecks ?? 0, tariff: llmBudget.tariff ?? null };
    const estimate = estimateDeployment(settings, catalog, SANDBOX_LIMITS.artifactBytes, Date.now(), llmUsage);
    assertUserBudget(estimate, userBudget);
    const authorizationDigest = authorizeDeployment(policy, config, settings, estimate, catalog, llmUsage);
    const planDigest = createHash("sha256").update(JSON.stringify({ authorizationDigest, userBudget, snapshotHash: prepared.hash, source: prepared.identity, jobId: id, image: result.image, healthPath })).digest("hex");
    job.planDigest = planDigest; job.monthlyInfrastructureKopecks = estimate.monthlyContinuous.totalKopecks;
    if (settings.budget) job.budget = settings.budget;
    await writeFile(path.join(directory, "estimate.json"), JSON.stringify(estimate, null, 2), { mode: 0o600 });
    job.projectId = config.projectId; job.registry = config.registry; job.service = previous?.job.service ?? `agent-${id}`;
    job.deploymentTarget = "container-apps";
    const target = `${config.registry}/agent-${id}:snapshot`;
    await step("awaiting-approval");
    const approved = await abortable(options.approve?.(structuredClone({ jobId: id, projectId: config.projectId, registry: config.registry,
      image: target, service: job.service, resources: { ...RESOURCE_PROFILES[settings.profile], minInstances: settings.keepWarm ? 1 : 0 }, snapshotHash: prepared.hash, sourceIdentity: prepared.identity,
      port: settings.port, environmentNames: Object.keys(settings.env), buildEnvironmentNames: Object.keys(settings.buildEnv), estimate, planDigest, ...(userBudget === undefined ? {} : { monthlyBudgetRub: userBudget }) }), signal) ?? Promise.resolve(false), signal);
    if (!approved) { await step("cancelled"); return { mode: "deploy", jobId: id, status: "cancelled", image: result.image }; }
    signal.throwIfAborted();
    assertCurrentCatalog(catalog);
    assertUserBudget(estimate, userBudget);
    if (priceScheduleKey(await (deps.pricing ?? fetchPriceCatalog)(signal)) !== priceScheduleKey(catalog)) throw new Error("Тарифы изменились после подтверждения. Нужна новая смета и подтверждение.");
    const currentPolicy = deps.policy ?? await loadDeploymentPolicy(config);
    if (authorizeDeployment(currentPolicy, config, settings, estimate, catalog, llmUsage) !== authorizationDigest) throw new Error("План или политика изменились после подтверждения. Нужно новое подтверждение.");
    job.publishAttempted = true; await step("publishing");
    const digest = await trackProgress("Загружаем проверенный образ в Artifact Registry", () => (deps.publishImage ?? publishDockerImage)(result!.image, target, config, directory, signal), options.onProgress);
    publisher ??= new CloudruPublisher(config);
    job.createAttempted = !previous;
    await step("starting"); // Record intent before the POST so interrupted creation can be reconciled.
    if (previous) {
      if (!publisher.update) throw new Error("Исполнитель не поддерживает обновление приложения.");
      // Save intent before PATCH. Recovery must restore the old revision, never delete its service.
      await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id,
        service: job.service, ownerId: job.serviceOwnerId, image: digest, status: "applying" }), { mode: 0o600 });
      updateApplied = true;
      await trackProgress("Cloud.ru обновляет существующее приложение", () => publisher!.update!(job.service!, digest, job.serviceOwnerId!, id, signal, settings), options.onProgress);
    } else await trackProgress("Cloud.ru создаёт Container Service", () => publisher!.create(job.service!, digest, id, signal, settings), options.onProgress);
    const healthDeadline = Date.now() + 180_000;
    while (Date.now() < healthDeadline) {
      signal.throwIfAborted();
      const url = await publisher.publicUrl(job.service, job.serviceOwnerId ?? id, signal);
      const revisionReady = !publisher.revisionReady || await publisher.revisionReady(job.service, job.serviceOwnerId ?? id, digest, signal);
      if (url && revisionReady && await (deps.cloudHealth ?? healthy)(url, healthPath, signal)) {
        if (settings.bot && botClient) {
          if (settings.bot.mode === "webhook") {
            await verifyTelegramWebhook(url, settings.bot.webhookPath, settings.env[settings.bot.secretVariable]!, signal);
            await botClient.setWebhook(url + settings.bot.webhookPath, settings.env[settings.bot.secretVariable]!, signal);
          } else await botClient.enablePolling(signal);
        }
        const report = { jobId: id, url, image: digest, sourceIdentity: prepared.identity, snapshotHash: prepared.hash,
          planDigest, resources: { ...RESOURCE_PROFILES[settings.profile], minInstances: settings.keepWarm ? 1 : 0 },
          port: settings.port, healthPath, checks: { localHttp: "passed", publicHttps: "passed", tests: result.tests },
          estimate, observation: observation ?? null, ...(botIdentity ? { bot: { username: botIdentity.username, id: botIdentity.id, url: job.botUrl, mode: settings.bot!.mode } } : {}),
          cleanup: `npm run dev -- deploy-cleanup ${id}` };
        await writeFile(path.join(directory, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
        job.url = url; job.image = digest; job.deployed = true; job.createAttempted = true;
        await step("completed"); complete = true;
        if (previous) {
          previous.job.deployed = false;
          previous.job.replacedBy = id;
          await saveJob(previous.directory, previous.job);
          await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id, status: "completed" }), { mode: 0o600 });
        }
        return { mode: "deploy", jobId: id, status: "completed", url, image: digest, tests: result.tests, report,
          ...(job.botUrl ? { botUrl: job.botUrl } : {}) };
      }
      await delay(3000, undefined, { signal });
    }
    throw new Error("Облачное приложение не прошло health check за 3 минуты.");
  } catch (error) {
    job.status = job.status === "cleanup-required" ? "cleanup-required" : signal.aborted || error instanceof DeploymentCancelledError ? "cancelled" : "failed";
    // Only messages produced by our boundaries are persisted, never SDK errors or repository logs.
    let message = error instanceof SyntaxError ? "Недопустимый JSON в исходниках или ответе инструмента."
      : error instanceof Error ? error.message : "Ошибка задания.";
    if (signal.aborted) message = signal.reason?.name === "TimeoutError"
      ? "Превышено время проверки проекта. Диагностика сохранена в истории задания."
      : "Запуск остановлен пользователем.";
    for (const [key, value] of Object.entries(process.env)) {
      if (/SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL/i.test(key) && value && value.length >= 8) message = message.split(value).join("[REDACTED]");
    }
    if (deps.config?.keySecret) message = message.split(deps.config.keySecret).join("[REDACTED]");
    for (const value of Object.values(settings.env)) if (value.length >= 4) message = message.split(value).join("[REDACTED]");
    job.error = message.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 500);
    await recordEvent(directory, job.status).catch(() => {});
    await saveJob(directory, job).catch(() => {});
    throw new Error(`Задание ${id}: ${job.error}`);
  } finally {
    const failures: string[] = [];
    if (!complete && localUpdateApplied && previous) {
      try {
        const spec = await loadDeploymentSpec(previous.directory, previous.job);
        const rootId = previous.job.deploymentId ?? previous.job.id;
        if (!previous.job.image || !previous.job.url) throw new Error("Не сохранена предыдущая локальная версия.");
        await (deps.startPreview ?? startApplicationPreview)({ id: rootId, directory: path.join(jobsRoot, rootId), source: "", entrypoint: "", expiresAt: job.expiresAt },
          previous.job.image, spec.settings, AbortSignal.timeout(180000), () => {},
          { id: rootId, directory: path.join(jobsRoot, rootId), url: previous.job.url });
        previous.job.status = "completed";
        previous.job.deployed = true;
        delete previous.job.replacedBy;
        await saveJob(previous.directory, previous.job);
        await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id, status: "restored" }), { mode: 0o600 });
      } catch { restorationFailed = true; failures.push("восстановление локального приложения; выполните update-recover"); }
    }
    if (!complete && updateApplied && previous && publisher?.update && job.service) {
      try {
        const oldSpec = await loadDeploymentSpec(previous.directory, previous.job);
        let oldImage = previous.job.image;
        if (!oldImage?.includes("@sha256:")) {
          oldImage = JSON.parse(await readFile(path.join(previous.directory, "report.json"), "utf8")).image;
        }
        if (!oldImage) throw new Error("Не сохранён предыдущий образ.");
        await publisher.update(job.service, oldImage, job.serviceOwnerId!, previous.job.id, AbortSignal.timeout(60000), oldSpec.settings);
        const recoverySignal = AbortSignal.timeout(90000);
        for (;;) {
          const url = await publisher.publicUrl(job.service, job.serviceOwnerId!, recoverySignal);
          const ready = !publisher.revisionReady || await publisher.revisionReady(job.service, job.serviceOwnerId!, oldImage, recoverySignal);
          if (url && ready && await (deps.cloudHealth ?? healthy)(url, oldSpec.settings.healthPath, recoverySignal)) break;
          await delay(2000, undefined, { signal: recoverySignal });
        }
        if (oldSpec.settings.bot?.mode === "webhook" && previous.job.url) {
          const bot = oldSpec.settings.bot;
          await new TelegramBot(oldSpec.settings.env[bot.tokenVariable]!).setWebhook(previous.job.url + bot.webhookPath,
            oldSpec.settings.env[bot.secretVariable]!, recoverySignal);
        }
        previous.job.status = "completed";
        previous.job.deployed = true;
        delete previous.job.replacedBy;
        await saveJob(previous.directory, previous.job);
        await writeFile(path.join(directory, "update-state.json"), JSON.stringify({ previousJobId: previous.job.id, status: "restored" }), { mode: 0o600 });
      } catch { restorationFailed = true; failures.push("восстановление предыдущей версии; выполните update-recover"); }
    }
    // Stop all project code before waiting for any cloud API cleanup.
    if (workerCreated) { try { await runner.cleanup(); } catch { failures.push("Docker-контейнер"); } }
    if (!complete && job.createAttempted && publisher && job.service) {
      try { await publisher.removeOwned(job.service, id); job.createAttempted = false; }
      catch { failures.push("облачный сервис"); }
    }
    if (!complete && !restorationFailed && job.deploymentTarget!=='vm' && !job.createAttempted && job.publishAttempted && cloudConfig) {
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

export async function cleanupDeployments(jobId?: string, purgeData = false): Promise<{ cleaned: string[] }> {
  const release = await acquireDeployLock();
  try {
    await cleanupExpiredContainers();
    const jobs = await loadJobs(); const cleaned: string[] = [];
    const requested = jobId ? jobs.find(item => item.job.id === jobId) : undefined;
    if (requested?.job.previousJobId && !requested.job.deployed && requested.job.status !== "completed") {
      throw new Error(`Это прерванное обновление. Выполните update-recover ${requested.job.id}, затем удаляйте приложение по ID работающей версии.`);
    }
    const requestedRoot = requested ? requested.job.deploymentId ?? requested.job.id : undefined;
    for (const { directory, job } of jobs) {
      const expiredKubernetes = !jobId && job.deploymentTarget === "managed-kubernetes" && job.expiresAt <= Date.now() && await expiredManagedKubernetesTest(job.id);
      if (jobId ? (job.deploymentId ?? job.id) !== requestedRoot : !expiredKubernetes && (job.deployed || job.status === "completed" || job.expiresAt > Date.now())) continue;
      if (job.previousJobId && !job.deployed && job.status !== "completed") continue;
      if(job.deploymentTarget==='vm')throw new Error(`Задание ${job.id} использует VM. Проверьте ресурсы командой infrastructure-status ${job.id}; очистка выполняется через infrastructure-cleanup.`);
      if (job.deploymentTarget === "s3") {
        await cleanupStaticSite(directory, job);
        cleaned.push(job.id);
        continue;
      }
      if (job.deploymentTarget === "managed-kubernetes") {
        await cleanupManagedKubernetes(job.id, undefined, purgeData);
        cleaned.push(job.id);
        continue;
      }
      if (job.deploymentTarget === "local-compose" || job.deploymentTarget === "local-kubernetes") {
        if (!jobId) continue;
        if (job.deploymentTarget === "local-compose") await cleanupLocalCompose(job.id, purgeData);
        else await stopLocalKubernetes(job.id);
        cleaned.push(job.id);
        continue;
      }
      await cleanupJobContainers(job.id);
      if (job.createAttempted && job.service) {
        if (job.botUrl && job.url) {
          const spec = await loadDeploymentSpec(directory, job);
          if (spec.settings.bot?.mode === "webhook") {
            const token = spec.settings.env[spec.settings.bot.tokenVariable];
            if (token) await new TelegramBot(token).removeOwnedWebhook(job.url + spec.settings.bot.webhookPath, AbortSignal.timeout(20000));
          }
        }
        const config = loadCloudruConfig();
        if (config.projectId !== job.projectId || config.registry !== job.registry) throw new Error("Для очистки нужны настройки исходного проекта и реестра.");
        await new CloudruPublisher(config).removeOwned(job.service, job.serviceOwnerId ?? job.id);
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
  await cleanupTelegramEgress(id);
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
