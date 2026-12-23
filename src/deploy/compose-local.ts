import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { requireLinuxDocker } from "../sandbox/docker-availability.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { buildDockerfile } from "../sandbox/dockerfile-build.js";
import { deploymentSettings } from "./settings.js";
import { prepareSource, type PreparedSource } from "./source.js";
import { COMPOSE_FILE_NAMES, ComposePlanError, readComposePlan, type ComposeApplicationPlan } from "./compose-plan.js";
import { acquireDeployLock, JOBS_ROOT, loadJobs, saveJob, JobSchema, type DeploymentJob } from "./jobs.js";
import { projectIdentity, recordEvent } from "./project-history.js";
import type { SandboxJob } from "../sandbox/types.js";
import { startLocalKubernetes, stopLocalKubernetes } from "./kubernetes-local.js";
import { monthlyBudget, UserBudgetSchema, type UserBudget } from "./user-budget.js";
import { requiredRuntimeVariables } from "./runtime-requirements.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { trackProgress } from "../sandbox/progress.js";
import { startManagedKubernetes, cleanupManagedKubernetes } from "./kubernetes-cloud.js";
import { prepareKubernetesDeployment, type KubernetesPreparation } from "./kubernetes-cost.js";
import { renderKubernetesPlan } from "./kubernetes-plan.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { cleanupTelegramEgress } from "../sandbox/telegram-egress.js";
import { loadComposeSnapshot, saveComposeSnapshot } from "./compose-snapshot.js";
import { prepareApplication, type PrepareApplication } from "./application-preparation.js";
import { wrapPollingBot } from "../sandbox/bot-runtime.js";
import { componentCommand } from "./component-command.js";
import { withLlmBudget } from "../llm/budget.js";
import { loadExecutionLimits } from "../security/deployment-policy.js";
import { addApplicationEgress } from "./application-egress.js";
import { startComposeRuntime, captureComposeFailure } from "./compose-runtime.js";
export { renderLocalCompose, startComposeRuntime, captureComposeFailure } from "./compose-runtime.js";

const serviceName = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const RESERVED_RUNTIME_VARIABLE = /^(?:CLOUDRU_|GIGACHAT_|LLM_|DOCKER_|BUILDKIT_|DEPLOY_POLICY_FILE$|LD_|NODE_OPTIONS$)/i;
const environmentSchema = z.record(serviceName, z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192))
  .refine((variables) => Object.keys(variables).length <= 80));
export type ServiceEnvironment = z.infer<typeof environmentSchema>;
const stateSchema = z.strictObject({ jobId: z.uuid(), entryService: serviceName, entryPort: z.number().int().min(1).max(65535),
  services: z.array(serviceName).min(1).max(12), volumes: z.array(serviceName).max(24), images: z.array(z.string()).max(12) });
export interface ComposeLocalOptions {
  intentSummary?: string;
  conversationId?: string;
  expectedSnapshotHash?: string;
  composeFile?: string; service?: string; port?: number; healthPath?: string;
  runtimeEnvFile?: string; buildOnly?: boolean;
  runtimeEnvironment?: ServiceEnvironment;
  kubernetes?: boolean;
  managedKubernetes?: boolean;
  resumeJobId?: string;
  monthlyBudgetRub?: number;
  budget?: UserBudget;
  prepareApplication?: PrepareApplication;
  askPreparation?: (questions: string[]) => Promise<string[]>;
  selectService?: (services: { name: string; ports: number[] }[]) => Promise<string | undefined>;
  requestEnvironment?: (required: { service: string; variables: string[] }[]) => Promise<ServiceEnvironment | undefined>;
  approve?: (review: { services: string[]; entryService: string; entryPort: number; notes?: string[] }) => Promise<boolean>;
  approveInfrastructure?: (preparation: KubernetesPreparation) => Promise<boolean>;
  onProgress?: (message: string) => void;
  onConfigurationError?: (message: string, signal: AbortSignal, directory?: string) => Promise<void>;
}

async function reusableImages(snapshotHash: string, plan: ComposeApplicationPlan): Promise<Record<string, string> | undefined> {
  const services = Object.keys(plan.services);
  const candidates = (await loadJobs()).filter(({ job }) => job.snapshotHash === snapshotHash && ["local-compose", "local-kubernetes", "managed-kubernetes"].includes(job.deploymentTarget ?? ""))
    .sort((a, b) => b.job.createdAt - a.job.createdAt).slice(0, 10);
  for (const { directory } of candidates) {
    try {
      const snapshot = await loadComposeSnapshot(directory);
      if (!snapshot || snapshot.cacheVersion !== 2) continue;
      // Runtime commands, environment and volumes do not change a Dockerfile build.
      // The immutable source hash includes the complete build context.
      if (services.some(name => plan.services[name]!.build &&
        !isDeepStrictEqual(snapshot.plan.services[name]?.build, plan.services[name]!.build))) continue;
      const images: Record<string, string> = {};
      for (const name of services.filter(name => plan.services[name]!.build)) {
        const reference = snapshot.images[name] ?? "";
        if (!/^(?:sha256:[a-f0-9]{64}|deploy-agent-local:[a-f0-9-]{36})$/.test(reference)) throw new Error("Invalid cached image");
        const digest = await runProcess("docker", ["image", "inspect", "--format", "{{.Id}}", reference]);
        if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid cached image digest");
        images[name] = digest;
      }
      return images;
    } catch { /* An incomplete job or removed image is a cache miss. */ }
  }
  return undefined;
}

export function resolveServiceEnvironment(plan: ComposeApplicationPlan, input: unknown = {}): ServiceEnvironment {
  const overrides = environmentSchema.parse(input);
  for (const name of Object.keys(overrides)) if (!Object.hasOwn(plan.services, name)) throw new Error(`Неизвестный сервис в runtime-переменных ${name}.`);
  const result: ServiceEnvironment = {};
  for (const [name, service] of Object.entries(plan.services)) {
    const values = { ...service.environment, ...overrides[name] };
    if (Object.keys(values).length > 80) throw new Error(`У сервиса ${name} больше 80 runtime-переменных.`);
    for (const [key, value] of Object.entries(values)) {
      if (RESERVED_RUNTIME_VARIABLE.test(key)) throw new Error(`Зарезервированная переменная ${key}.`);
      if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`Недопустимое значение runtime-переменной ${key}.`);
      if (!Object.hasOwn(overrides[name] ?? {}, key)) {
        const pattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([-?])([^{}$]*))?\}/g;
        const remainder = value.replace(pattern, "");
        if (remainder.includes("$") || /[{}]/.test(remainder)) throw new Error(`Неподдерживаемая подстановка в ${name}.${key}.`);
        values[key] = value.replace(pattern, (match, variable: string, operator: string | undefined, fallback: string | undefined, offset: number) => {
          const local = overrides[name]?.[variable];
          const supplied = [...new Set(Object.values(overrides).map(env => env[variable]).filter((item): item is string => item !== undefined))];
          if (local === undefined && supplied.length > 1) throw new Error(`Для ${variable} указаны разные значения. Задайте ${name}.${key} явно.`);
          const selected = local ?? supplied[0];
          const resolved = selected || (operator === "-" ? fallback : undefined);
          if (resolved === undefined) throw new Error(`Для сервиса ${name} задайте ${variable} через --runtime-env-file.`);
          // Passwords embedded into URL userinfo must not change its host, port or path.
          const authority = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value);
          const at = authority ? value.indexOf("@", authority[0].length) : -1;
          return authority && at > offset && offset >= authority[0].length ? encodeURIComponent(resolved) : resolved;
        });
      }
    }
    result[name] = values;
  }
  return result;
}

export function missingServiceEnvironment(plan: ComposeApplicationPlan, overrides: ServiceEnvironment): { service: string; variables: string[] }[] {
  const requested = new Set(Object.values(overrides).flatMap(values => Object.keys(values)));
  const result: { service: string; variables: string[] }[] = [];
  for (const [service, config] of Object.entries(plan.services)) {
    const variables: string[] = [];
    for (const [key, value] of Object.entries(config.environment)) {
      if (Object.hasOwn(overrides[service] ?? {}, key)) continue;
      for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([-?])[^{}$]*)?\}/g)) {
        const variable = match[1]!;
        if (match[2] === "-" || requested.has(variable)) continue;
        variables.push(variable); requested.add(variable);
      }
    }
    if (variables.length) result.push({ service, variables });
  }
  return result;
}

async function buildService(source: PreparedSource, name: string, build: { context: string; dockerfile?: string },
  directory: string, signal: AbortSignal, progress: (message: string) => void): Promise<string> {
  const id = randomUUID();
  const buildDirectory = path.join(directory, "components", name);
  await mkdir(buildDirectory, { recursive: true, mode: 0o700 });
  const prefix = build.context === "." ? "" : `${build.context}/`;
  const job: SandboxJob = { id, directory: buildDirectory, source: path.join(source.directory, build.context), entrypoint: "",
    expiresAt: Date.now() + 30 * 60_000,
    executablePaths: source.executablePaths.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length)) };
  const dockerfile = build.dockerfile ?? "Dockerfile";
  try {
    const info = await stat(path.join(job.source, dockerfile)).catch(() => undefined);
    if (info?.isFile()) return await buildDockerfile(job, dockerfile, signal, ({ message, elapsedSeconds }) => progress(`${name} · ${message} · ${elapsedSeconds} с`));
    if (build.dockerfile) throw new Error(`Dockerfile сервиса ${name} не найден.`);
    const runner = new RailpackRunner(({ message, elapsedSeconds }) => progress(`${name} · ${message} · ${elapsedSeconds} с`));
    runner.configure(deploymentSettings());
    try {
      await runner.create(job, signal);
      await runner.execute("analyze", signal);
      await runner.execute("dependencies", signal);
      await runner.execute("build-test", signal);
      return (await runner.collect(signal)).image;
    } finally { await runner.cleanup(); }
  } finally {
    for (const file of ["image.tar", "context.tar", "snapshot.tar", "build-source.tar"]) await rm(path.join(buildDirectory, file), { force: true });
  }
}

export async function deployLocalCompose(sourceInput: string, options: ComposeLocalOptions = {}) {
  if (options.resumeJobId && (!options.managedKubernetes || options.buildOnly)) throw new Error("Продолжение задания поддерживается для облачного Kubernetes.");
  const id = options.resumeJobId ? z.uuid().parse(options.resumeJobId) : randomUUID(), directory = path.join(JOBS_ROOT, id);
  const unlock = await acquireDeployLock();
  let signal = AbortSignal.timeout(options.managedKubernetes ? 120 * 60_000 : 30 * 60_000);
  let job: DeploymentJob = { id, createdAt: Date.now(), expiresAt: Date.now() + 30 * 60_000,
    status: "preparing", deployed: false, createAttempted: false, publishAttempted: false,
    deploymentTarget: options.managedKubernetes ? "managed-kubernetes" : options.kubernetes ? "local-kubernetes" : "local-compose", ...projectIdentity(sourceInput),
    ...(options.monthlyBudgetRub === undefined ? {} : { monthlyBudgetRub: monthlyBudget(options.monthlyBudgetRub) }),
    ...(options.budget ? { budget: UserBudgetSchema.parse(options.budget) } : {}) };
  const progress = (message: string) => options.onProgress?.(message);
  let started = false;
  let validResume = !options.resumeJobId;
  let runtimeEnvironments: ServiceEnvironment = {};
  try {
    if (options.resumeJobId) {
      const saved = JobSchema.parse(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")));
      if (saved.id !== id || saved.deploymentTarget !== "managed-kubernetes" || saved.deployed ||
        !["failed", "cleanup-required", "starting"].includes(saved.status)) throw new Error("Это задание нельзя продолжить.");
      if (saved.status === "failed" && !saved.createAttempted && !saved.publishAttempted) throw new Error("Ресурсы задания уже очищены. Создайте новый деплой.");
      const cloud = loadCloudruConfig();
      if (saved.projectId !== cloud.projectId || saved.registry !== cloud.registry) throw new Error("Для продолжения нужны исходные проект и реестр.");
      const remaining = saved.expiresAt - Date.now();
      if (remaining <= 0) throw new Error(`Срок разрешённого теста завершён. Выполните deploy-cleanup ${id}.`);
      signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      job = saved; validResume = true; job.status = "preparing"; delete job.error;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await saveJob(directory, job);
    if (options.intentSummary && !options.resumeJobId) await writeFile(path.join(directory, "deployment-intent.json"), JSON.stringify({ summary: options.intentSummary, conversationId: options.conversationId }), { mode: 0o600 });
    await requireLinuxDocker(signal);
    if (options.kubernetes || options.managedKubernetes) await runProcess("kubectl", ["version", "--client", "--output=json"], { signal, label: "Проверка kubectl" });
    else await runProcess("docker", ["compose", "version"], { signal, label: "Проверка Docker Compose" });
    progress("Получаем безопасный снимок проекта");
    await recordEvent(directory, "fetching-source");
    const resumed = options.resumeJobId ? await loadComposeSnapshot(directory) : undefined;
    if (options.resumeJobId && (!resumed || resumed.target !== "managed-kubernetes")) throw new Error("Не найден сохранённый план продолжения Kubernetes.");
    if (resumed) {
      const snapshotDirectory = path.resolve(directory, "source");
      if (path.dirname(snapshotDirectory) !== path.resolve(JOBS_ROOT, id)) throw new Error("Недопустимый каталог снимка задания.");
      await rm(snapshotDirectory, { recursive: true, force: true });
      await rm(path.join(directory, "source.tar.gz"), { force: true });
    }
    let source = await prepareSource(sourceInput, directory, signal, undefined, ".", resumed || options.prepareApplication ? undefined : options.composeFile ? [options.composeFile] : COMPOSE_FILE_NAMES);
    if (options.expectedSnapshotHash && source.hash !== options.expectedSnapshotHash) throw new Error("Репозиторий изменился после обсуждения. Запустите анализ заново, чтобы согласовать актуальный проект.");
    if (!options.resumeJobId) {
      job.sourceIdentity = source.identity; job.snapshotHash = source.hash;
      await saveJob(directory, job);
    }
    await recordEvent(directory, "reading-compose");
    const limits = !resumed && options.prepareApplication ? await loadExecutionLimits() : undefined;
    const preparation = !resumed && options.prepareApplication ? await withLlmBudget({ maxRequests: Number.MAX_SAFE_INTEGER, requests: 0, inputBytes: 0,
      signal, ...(limits!.llmTariff ? { ownerTariff: limits!.llmTariff } : {}) },
    () => prepareApplication(source.directory, options.composeFile, options.prepareApplication!, options.askPreparation)) : undefined;
    let plan = resumed ? structuredClone(resumed.plan) : preparation?.plan ?? await readComposePlan(source.directory, options.composeFile);
    if (plan && !resumed) {
      const hosts = await addApplicationEgress(plan, signal);
      if (hosts.length) preparation?.notes.push(`HTTPS-доступ приложения разрешён к ${hosts.join(", ")}.`);
    }
    if (preparation) {
      progress("Агент подготовил план компонентов");
      await writeFile(path.join(directory, "application-preparation.json"), JSON.stringify({ notes: preparation.notes, entryService: preparation.entryService }, null, 2), { mode: 0o600 });
    }
    if (!resumed && !options.prepareApplication && plan && Object.values(plan.services).some(service => service.build)) {
      progress("Compose содержит сборку. Получаем полный снимок исходников");
      await rm(path.join(directory, "source"), { recursive: true, force: true });
      await rm(path.join(directory, "source.tar.gz"), { force: true });
      source = await prepareSource(sourceInput, directory, signal);
      if (!options.resumeJobId) {
        job.sourceIdentity = source.identity; job.snapshotHash = source.hash;
        await saveJob(directory, job);
      }
      plan = await readComposePlan(source.directory, options.composeFile);
    }
    if (options.resumeJobId && job.snapshotHash !== source.hash) throw new Error("Исходники отличаются от снимка задания. Для изменённого проекта создайте новый деплой.");
    job.sourceIdentity = source.identity; job.snapshotHash = source.hash;
    if (!plan) throw new Error("Compose-файл не найден. Нужен compose.yaml или --compose-file с относительным путём.");
    if (!options.kubernetes && plan.services["agent-gateway"]) throw new Error("Имя agent-gateway зарезервировано для локального входа.");
    for (const service of Object.values(plan.services)) {
      if (!service.build) continue;
      const context = path.join(source.directory, service.build.context);
      if (!(await stat(context).catch(() => undefined))?.isDirectory())
        throw new ComposePlanError("Каталог сборки из Compose-файла отсутствует в снимке проекта. Проверьте build.context и состав репозитория.");
      if (service.build.dockerfile && !(await stat(path.join(context, service.build.dockerfile)).catch(() => undefined))?.isFile())
        throw new ComposePlanError("Dockerfile, явно указанный в Compose-файле, отсутствует в снимке проекта. Восстановите файл или исправьте build.dockerfile.");
      for (const name of await requiredRuntimeVariables(path.join(source.directory, service.build.context))) {
        service.environment[name] ??= `\${${name}}`;
      }
    }
    for (const service of Object.values(plan.services)) {
      const requestedNames = [...Object.keys(service.environment), ...Object.values(service.environment)
        .flatMap(value => [...value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]!))];
      for (const name of requestedNames) {
        if (RESERVED_RUNTIME_VARIABLE.test(name)) throw new Error(`Проект запрашивает служебную переменную ${name}. Используйте отдельные переменные приложения.`);
      }
    }
    const candidates = Object.entries(plan.services).filter(([, service]) => service.ports.length > 0);
    const webCandidates = candidates.filter(([name]) => /(?:^|[-_])(?:frontend|web|gateway|proxy)(?:[-_]|$)/.test(name));
    const entryService = options.service ?? resumed?.entryService ?? preparation?.entryService ?? (candidates.length === 1 ? candidates[0]![0] : webCandidates.length === 1 ? webCandidates[0]![0] :
      await options.selectService?.(candidates.map(([name, service]) => ({ name, ports: service.ports }))));
    if (!entryService || !plan.services[entryService]) throw new Error("Выберите HTTP-сервис через --service. Найдены сервисы " + Object.keys(plan.services).join(", "));
    const ports = plan.services[entryService]!.ports;
    const entryPort = options.port ?? resumed?.entryPort ?? (ports.length === 1 ? ports[0] : undefined);
    if (!entryPort || !Number.isInteger(entryPort) || entryPort < 1 || entryPort > 65535) throw new Error("Задайте внутренний HTTP-порт через --port.");
    const healthPath = options.healthPath ?? resumed?.healthPath ?? preparation?.healthPath ?? "/";
    if (!/^\/[a-zA-Z0-9/_-]*$/.test(healthPath) || healthPath.startsWith("//")) throw new Error("Недопустимый путь HTTP-проверки.");
    let overrides: ServiceEnvironment = Object.fromEntries(Object.entries(structuredClone(options.runtimeEnvironment ?? resumed?.overrides ?? {}))
      .filter(([name]) => Object.hasOwn(plan!.services, name)));
    if (options.runtimeEnvFile) {
      if ((await stat(options.runtimeEnvFile)).size > 64 * 1024) throw new Error("Runtime-файл больше 64 КиБ.");
      const supplied = environmentSchema.parse(JSON.parse(await readFile(options.runtimeEnvFile, "utf8")));
      for (const [name, values] of Object.entries(supplied)) overrides[name] = { ...overrides[name], ...values };
    }
    if (options.requestEnvironment) {
      const required = missingServiceEnvironment(plan, overrides);
      if (required.length) {
        const supplied = await options.requestEnvironment(required);
        if (!supplied) throw new Error("Ввод runtime-переменных отменён.");
        for (const [name, values] of Object.entries(supplied)) overrides[name] = { ...overrides[name], ...values };
      }
    }
    const environments = resolveServiceEnvironment(plan, overrides);
    runtimeEnvironments = environments;
    const review = { services: Object.keys(plan.services), entryService, entryPort, ...(preparation ? { notes: preparation.notes } : {}) };
    if (options.managedKubernetes || options.kubernetes) {
      const validationPlan = structuredClone(plan);
      for (const service of Object.values(validationPlan.services)) if (service.initialization) service.imageCommand ??= ["/validated-image-command"];
      renderKubernetesPlan(validationPlan, Object.fromEntries(review.services.map(name => [name, `validated/${name}`])), environments, {}, `agent-${id}`, entryService, entryPort);
    }
    await writeFile(path.join(directory, "application.json"), JSON.stringify({ ...review, snapshotHash: source.hash,
      components: Object.entries(plan.services).map(([name, service]) => ({ name, dependencies: service.dependsOn,
        build: service.build ?? null, image: service.image ?? null, environmentNames: Object.keys(environments[name] ?? {}) })) }, null, 2), { mode: 0o600 });
    if (options.approve && !await options.approve(review)) { job.status = "cancelled"; await saveJob(directory, job); return { jobId: id, status: job.status }; }
    let infrastructure: KubernetesPreparation | undefined;
    if (options.managedKubernetes && !options.buildOnly) {
      progress("Проверяем доступность ресурсов Kubernetes и актуальные тарифы");
      infrastructure = await prepareKubernetesDeployment(plan.volumes.length, review.services.length, options.monthlyBudgetRub, signal, options.budget);
      await writeFile(path.join(directory, "kubernetes-estimate.json"), JSON.stringify({ monthly: infrastructure.monthly, planned: infrastructure.planned,
        assumptions: infrastructure.assumptions, digest: infrastructure.digest, owner: infrastructure.owner }, null, 2), { mode: 0o600 });
      job.projectId = infrastructure.config.projectId; job.registry = infrastructure.config.registry; job.planDigest = infrastructure.digest;
      job.monthlyInfrastructureKopecks = infrastructure.monthly.totalKopecks;
      if (options.budget) job.budget = UserBudgetSchema.parse(options.budget);
      if (infrastructure.owner.testHours && !options.resumeJobId) job.expiresAt = Date.now() + infrastructure.planned.hours * 3600000;
      if (!options.approveInfrastructure || !await options.approveInfrastructure(infrastructure)) throw new Error("План платного Kubernetes не подтверждён.");
    }
    job.status = "building"; await saveJob(directory, job); await recordEvent(directory, "building-components");
    const images: Record<string, string> = {};
    const reusable = resumed || Object.values(plan.services).some(service => service.kind === "worker") ? undefined : await reusableImages(source.hash, plan);
    if (reusable) progress("Используем ранее собранные образы этого снимка проекта");
    const buildCache = new Map<string, string>();
    const users: Record<string, string> = {};
    const publicDockerConfig = path.join(directory, "public-docker");
    await mkdir(publicDockerConfig, { recursive: true, mode: 0o700 });
    await writeFile(path.join(publicDockerConfig, "config.json"), "{}", { mode: 0o600 });
    for (const [name, service] of Object.entries(plan.services)) {
      progress(`Подготавливаем сервис ${name}`);
      if (resumed) {
        const image = resumed.images[name], user = resumed.users[name];
        if (!image || !user) throw new Error(`Не сохранены образ и пользователь компонента ${name}.`);
        await runProcess("docker", ["image", "inspect", "--format", "{{.Id}}", image], { signal, label: `Проверка сохранённого образа ${name}` });
        images[name] = image; users[name] = user;
        progress(`Используем сохранённый образ компонента ${name}`);
        continue;
      }
      if (reusable?.[name] && service.build) images[name] = reusable[name];
      else if (service.build) {
        const key = JSON.stringify(service.build);
        images[name] = buildCache.get(key) ?? await buildService(source, name, service.build, directory, signal, progress);
        buildCache.set(key, images[name]);
      }
      else {
        await trackProgress(`Загружаем ${name}`, () => runProcess("docker", ["--config", publicDockerConfig, "pull", "--platform", "linux/amd64", service.image!],
          { signal, timeoutMs: 5 * 60_000, label: `Загрузка публичного образа ${name}` }),
          ({ elapsedSeconds }) => progress(`Загружаем публичный образ ${name} · ${elapsedSeconds} с`));
        const imageId = await runProcess("docker", ["image", "inspect", "--format", "{{.Id}}", service.image!], { signal });
        if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Некорректный идентификатор образа.");
        images[name] = imageId;
      }
      const configuredUser = await runProcess("docker", ["image", "inspect", "--format", "{{.Config.User}}", images[name]!], { signal });
      if (/^[1-9]\d{0,8}(?::[1-9]\d{0,8})?$/.test(configuredUser)) users[name] = configuredUser;
      else if (/^(?:docker\.io\/(?:library\/)?)?(?:postgres|redis)(?::|@)/.test(service.image ?? "")) users[name] = "999:999";
      else users[name] = "1000:1000";
      if (service.initialization?.length) {
        const config = JSON.parse(await runProcess("docker", ["image", "inspect", "--format", "{{json .Config}}", images[name]!], { signal }));
        service.imageCommand = [...(config.Entrypoint ?? []), ...(config.Cmd ?? [])];
        service.imageEntrypoint = config.Entrypoint ?? [];
      }
      if (service.kind === "worker") {
        const processId = randomUUID(), tag = `deploy-agent-local:${processId}`;
        await runProcess("docker", ["tag", images[name]!, tag], { signal });
        images[name] = await wrapPollingBot(tag, { id: processId, directory: path.join(directory, "components", name), source: source.directory,
          entrypoint: "", expiresAt: Date.now() + 120000 }, signal, { ...service, ...componentCommand(service) });
        delete service.command; delete service.entrypoint;
        delete service.initialization; delete service.imageCommand; delete service.imageEntrypoint;
      }
    }
    const state = { jobId: id, services: review.services, entryService, entryPort, volumes: plan.volumes, images: Object.values(images) };
    if (resumed && !isDeepStrictEqual({ plan, environments, images, users, entryService, entryPort, healthPath },
      { plan: resumed.plan, environments: resumed.environments, images: resumed.images, users: resumed.users,
        entryService: resumed.entryService, entryPort: resumed.entryPort, healthPath: resumed.healthPath }))
      throw new Error("Для продолжения восстановите сохранённые план, образы и runtime-переменные приложения.");
    await saveComposeSnapshot(directory, { version: 1, source: sourceInput,
      ...(options.composeFile ? { composeFile: options.composeFile } : {}),
      target: options.managedKubernetes ? "managed-kubernetes" : options.kubernetes ? "local-kubernetes" : "local-compose",
      entryService, entryPort, healthPath, plan, images, users, environments: runtimeEnvironments, overrides });
    await writeFile(path.join(directory, "compose-state.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
    if (options.buildOnly) { job.status = "built"; await saveJob(directory, job); return { jobId: id, status: job.status, services: review.services }; }
    job.status = "starting"; job.createAttempted = true; await saveJob(directory, job);
    await recordEvent(directory, "starting");
    let url: string;
    if (options.managedKubernetes && infrastructure) {
      started = true;
      url = await startManagedKubernetes({ id, directory, plan, images, environments, users, entryService, entryPort, progress,
        ...(resumed ? { resuming: true } : {}) }, infrastructure, signal);
    } else if (options.kubernetes) {
      started = true;
      url = await startLocalKubernetes({ id, directory, plan, images, environments, users, entryService, entryPort, progress }, signal);
    } else {
      started = true;
      url = await startComposeRuntime({ id, directory, plan, images, environments, users, entryService, entryPort, signal, progress });
    }
    await recordEvent(directory, "checking-http");
    progress("Проверяем HTTP-ответ приложения");
    let healthy = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (attempt % 10 === 0) progress("Ожидаем ответ сайта после запуска компонентов");
      try { const response = await fetch(url + healthPath, { signal: AbortSignal.timeout(2000), redirect: "manual" });
        await response.body?.cancel(); if (response.status >= 200 && response.status < 400) { healthy = true; break; } } catch { /* Keep waiting within the deadline. */ }
      await delay(1000, undefined, { signal });
    }
    if (!healthy) throw new Error("Сервисы запущены, но HTTP-проверка приложения не прошла.");
    job.status = "completed"; job.deployed = true; job.url = url;
    await saveJob(directory, job); await recordEvent(directory, "completed");
    return { jobId: id, status: job.status, url, services: review.services };
  } catch (error) {
    if (!validResume) throw error;
    job.status = "failed"; job.error = error instanceof Error ? error.message : "Ошибка Compose.";
    await saveJob(directory, job);
    if (options.resumeJobId && job.createAttempted) {
      job.status = "cleanup-required";
      progress(`Продолжение остановлено. Ресурсы задания сохранены. Повторите --resume ${id} или выполните deploy-cleanup ${id}.`);
    }
    if (started && !options.resumeJobId) {
      if (!options.kubernetes && !options.managedKubernetes) {
        const unhealthy = await captureComposeFailure(id, directory, runtimeEnvironments).catch(() => []);
        if (unhealthy.length) job.error += ` Проверку готовности не прошли: ${unhealthy.join(", ")}.`;
      }
      try {
        if (options.managedKubernetes) await cleanupManagedKubernetes(id, progress);
        else if (options.kubernetes) await stopLocalKubernetes(id);
        else await cleanupLocalCompose(id);
        job.createAttempted = false; job.publishAttempted = false; job.deployed = false; delete job.url;
      } catch { job.status = "cleanup-required"; }
    }
    await saveJob(directory, job);
    if (error instanceof ComposePlanError) {
      await recordEvent(directory, "configuration-failed").catch(() => {});
      await writeFile(path.join(directory, "compose-failure.json"), JSON.stringify({ stage: "configuration", sourceIdentity: job.sourceIdentity ?? null,
        snapshotHash: job.snapshotHash ?? null, message: redactDiagnosticLog(job.error!, deploymentSettings()) }, null, 2), { mode: 0o600 }).catch(() => {});
      await options.onConfigurationError?.(job.error!, signal, directory).catch(() => {});
    }
    throw new Error(`Задание ${id}. ${job.error}`);
  } finally {
    if (validResume) {
      await rm(path.join(directory, "source"), { recursive: true, force: true });
      await rm(path.join(directory, "source.tar.gz"), { force: true });
    }
    await unlock();
  }
}

export async function localComposeStatus(jobId: string) {
  z.uuid().parse(jobId);
  const state = stateSchema.parse(JSON.parse(await readFile(path.join(JOBS_ROOT, jobId, "compose-state.json"), "utf8")));
  if (state.jobId !== jobId) throw new Error("Журнал Compose не принадлежит заданию.");
  const raw = await runProcess("docker", ["ps", "-a", "--filter", `label=deploy-agent.compose-job=${jobId}`, "--format", "{{json .}}"]);
  return { jobId, services: raw.split("\n").filter(Boolean).map((line) => {
    const value = JSON.parse(line) as Record<string, string>;
    return { name: value.Names, status: value.Status, ports: value.Ports };
  }) };
}

export async function cleanupLocalCompose(jobId: string, purgeData = false): Promise<void> {
  z.uuid().parse(jobId);
  const directory = path.join(JOBS_ROOT, jobId);
  const raw = JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")) as DeploymentJob;
  if (raw.id !== jobId || raw.deploymentTarget !== "local-compose") throw new Error("Задание другого типа.");
  await requireLinuxDocker();
  const runtimeId = raw.deploymentId ?? jobId;
  for (const kind of ["container", "network", ...(purgeData ? ["volume"] : [])]) {
    const args = kind === "container" ? ["ps", "-aq"] : [kind, "ls", "-q"];
    const ids = await runProcess("docker", [...args, "--filter", `label=deploy-agent.compose-job=${runtimeId}`]);
    for (const id of ids.split(/\s+/).filter(Boolean)) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(id)) throw new Error("Небезопасное имя ресурса Compose.");
      await runProcess("docker", [kind, "rm", ...(kind === "container" ? ["-f"] : []), id]);
    }
  }
  await cleanupTelegramEgress(runtimeId);
  for (const entry of await loadJobs()) {
    if ((entry.job.deploymentId ?? entry.job.id) !== runtimeId || entry.job.id === jobId) continue;
    entry.job.deployed = false;
    entry.job.createAttempted = false;
    entry.job.status = "cancelled";
    await saveJob(entry.directory, entry.job);
  }
  raw.deployed = false; raw.createAttempted = false; delete raw.url; raw.status = "cancelled";
  await saveJob(directory, raw);
}
