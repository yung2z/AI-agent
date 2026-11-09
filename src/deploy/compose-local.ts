import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { requireLinuxDocker } from "../sandbox/docker-availability.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { WORKER_IMAGE } from "../sandbox/local-docker.js";
import { fileURLToPath } from "node:url";
import { buildDockerfile } from "../sandbox/dockerfile-build.js";
import { deploymentSettings } from "./settings.js";
import { prepareSource, type PreparedSource } from "./source.js";
import { COMPOSE_FILE_NAMES, ComposePlanError, readComposePlan, type ComposeApplicationPlan } from "./compose-plan.js";
import { acquireDeployLock, JOBS_ROOT, loadJobs, saveJob, JobSchema, type DeploymentJob } from "./jobs.js";
import { projectIdentity, recordEvent } from "./project-history.js";
import type { SandboxJob } from "../sandbox/types.js";
import { startLocalKubernetes, stopLocalKubernetes } from "./kubernetes-local.js";
import { monthlyBudget } from "./user-budget.js";
import { requiredRuntimeVariables } from "./runtime-requirements.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { inspectRuntimeIdentity, type RuntimeIdentity } from "../sandbox/runtime-identity.js";
import { trackProgress } from "../sandbox/progress.js";
import { startManagedKubernetes, cleanupManagedKubernetes } from "./kubernetes-cloud.js";
import { prepareKubernetesDeployment, type KubernetesPreparation } from "./kubernetes-cost.js";
import { renderKubernetesPlan } from "./kubernetes-plan.js";
import { loadCloudruConfig } from "../cloudru/config.js";

const serviceName = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const RESERVED_RUNTIME_VARIABLE = /^(?:CLOUDRU_|GIGACHAT_|LLM_|DOCKER_|BUILDKIT_|DEPLOY_POLICY_FILE$|LD_|NODE_OPTIONS$)/i;
const environmentSchema = z.record(serviceName, z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192))
  .refine((variables) => Object.keys(variables).length <= 80));
export type ServiceEnvironment = z.infer<typeof environmentSchema>;
const stateSchema = z.strictObject({ jobId: z.uuid(), entryService: serviceName, entryPort: z.number().int().min(1).max(65535),
  services: z.array(serviceName).min(1).max(12), volumes: z.array(serviceName).max(24), images: z.array(z.string()).max(12) });
export interface ComposeLocalOptions {
  composeFile?: string; service?: string; port?: number; healthPath?: string;
  runtimeEnvFile?: string; buildOnly?: boolean;
  kubernetes?: boolean;
  managedKubernetes?: boolean;
  resumeJobId?: string;
  monthlyBudgetRub?: number;
  selectService?: (services: { name: string; ports: number[] }[]) => Promise<string | undefined>;
  requestEnvironment?: (required: { service: string; variables: string[] }[]) => Promise<ServiceEnvironment | undefined>;
  approve?: (review: { services: string[]; entryService: string; entryPort: number }) => Promise<boolean>;
  approveInfrastructure?: (preparation: KubernetesPreparation) => Promise<boolean>;
  onProgress?: (message: string) => void;
  onConfigurationError?: (message: string, signal: AbortSignal) => Promise<void>;
}

async function reusableImages(snapshotHash: string, services: string[]): Promise<Record<string, string> | undefined> {
  const candidates = (await loadJobs()).filter(({ job }) => job.snapshotHash === snapshotHash && ["local-compose", "local-kubernetes", "managed-kubernetes"].includes(job.deploymentTarget ?? ""))
    .sort((a, b) => b.job.createdAt - a.job.createdAt).slice(0, 10);
  for (const { directory } of candidates) {
    try {
      const state = stateSchema.parse(JSON.parse(await readFile(path.join(directory, "compose-state.json"), "utf8")));
      if (JSON.stringify(state.services) !== JSON.stringify(services) || state.images.length !== services.length) continue;
      const images: Record<string, string> = {};
      for (let index = 0; index < services.length; index++) {
        const reference = state.images[index]!;
        if (!/^(?:sha256:[a-f0-9]{64}|deploy-agent-local:[a-f0-9-]{36})$/.test(reference)) throw new Error("Invalid cached image");
        const digest = await runProcess("docker", ["image", "inspect", "--format", "{{.Id}}", reference]);
        if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid cached image digest");
        images[services[index]!] = digest;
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
        const reference = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}$/.exec(value);
        if (reference) {
          if (reference[2] === undefined) throw new Error(`Для сервиса ${name} задайте ${key} через --runtime-env-file.`);
          values[key] = reference[2];
        } else if (value.includes("$")) throw new Error(`Неподдерживаемая подстановка в ${name}.${key}.`);
      }
    }
    result[name] = values;
  }
  return result;
}

/** Only agent-owned network/volumes and a single loopback port survive normalization. */
export function renderLocalCompose(plan: ComposeApplicationPlan, images: Record<string, string>, environments: ServiceEnvironment,
  jobId: string, entryService: string, entryPort: number, users: Record<string, string> = {}, identities: Record<string, RuntimeIdentity> = {}): Record<string, unknown> {
  z.uuid().parse(jobId);
  if (!plan.services[entryService]) throw new Error("HTTP-сервис отсутствует в плане.");
  const services: Record<string, unknown> = {};
  const labels = { "deploy-agent.compose-job": jobId };
  const configs: Record<string, unknown> = {};
  if (plan.services["agent-gateway"]) throw new Error("Имя agent-gateway зарезервировано для локального входа.");
  for (const [name, service] of Object.entries(plan.services)) {
    if (!images[name]) throw new Error(`Нет образа сервиса ${name}.`);
    const identity = identities[name];
    if (identity) {
      configs[`${name}-passwd`] = { file: `./identity-${name}-passwd` };
      configs[`${name}-group`] = { file: `./identity-${name}-group` };
    }
    services[name] = {
      image: images[name], pull_policy: "never", platform: "linux/amd64",
      labels, init: true, restart: "unless-stopped", read_only: true,
      user: users[name] ?? "1000:1000",
      ...(identity ? { configs: [{ source: `${name}-passwd`, target: "/etc/passwd" },
        { source: `${name}-group`, target: "/etc/group" }] } : {}),
      cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
      cpus: 0.5, mem_limit: "512m", memswap_limit: "512m", pids_limit: 128,
      tmpfs: ["/tmp:rw,nosuid,nodev,size=67108864,mode=1777", "/run:rw,nosuid,nodev,size=16777216,mode=1777",
        "/var/cache/nginx:rw,nosuid,nodev,size=67108864,mode=1777"],
      environment: Object.fromEntries(Object.entries(environments[name] ?? {}).map(([key, value]) => [key, value.replace(/\$/g, () => "$$")])),
      ...(service.command === undefined ? {} : { command: service.command }),
      ...(service.entrypoint === undefined ? {} : { entrypoint: service.entrypoint }),
      ...(service.workingDir === undefined ? {} : { working_dir: service.workingDir }),
      ...(service.healthcheck === undefined ? {} : { healthcheck: { ...service.healthcheck,
        test: typeof service.healthcheck.test === "string" ? service.healthcheck.test.replace(/\$/g, () => "$$") :
          service.healthcheck.test.map((part) => part.replace(/\$/g, () => "$$")) } }),
      ...(service.dependsOn.length ? { depends_on: Object.fromEntries(service.dependsOn.map((dependency) => [dependency,
        { condition: service.dependencyConditions[dependency] ?? "service_started" }])) } : {}),
      volumes: (service.volumes ?? []).map((volume) => ({ type: "volume", source: volume.name, target: volume.target, read_only: volume.readOnly ?? false })),
      logging: { driver: "local", options: { "max-size": "1m", "max-file": "2" } },
      networks: service.aliases ? { application: { aliases: service.aliases } } : ["application"],
    };
  }
  // Internal Docker networks intentionally suppress published ports. Only this trusted
  // fixed-target relay joins the ingress network. Project containers retain no egress.
  const relay = `const http=require('node:http');http.createServer((req,res)=>{
    if(!req.url.startsWith('/')||req.url.startsWith('//')){res.writeHead(400);res.end();return;}
    const upstream=http.request({hostname:${JSON.stringify(entryService)},port:${entryPort},path:req.url,method:req.method,
      headers:{...req.headers,host:${JSON.stringify(entryService)}}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
    upstream.setTimeout(30000,()=>upstream.destroy());upstream.on('error',()=>{res.writeHead(502);res.end();});
    req.on('aborted',()=>upstream.destroy());req.pipe(upstream);
  }).listen(8080,'0.0.0.0');`;
  services["agent-gateway"] = { image: WORKER_IMAGE, pull_policy: "never", labels,
    user: "1000:1000", command: ["node", "-e", relay], entrypoint: [], read_only: true,
    cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"], cpus: 0.2, mem_limit: "128m", pids_limit: 64,
    ports: [{ target: 8080, published: "0", host_ip: "127.0.0.1", protocol: "tcp" }],
    depends_on: [entryService], networks: ["application", "ingress"], restart: "unless-stopped",
    logging: { driver: "local", options: { "max-size": "1m", "max-file": "2" } } };
  return { services, configs, networks: { application: { internal: true, labels }, ingress: { labels } },
    volumes: Object.fromEntries(plan.volumes.map((name) => [name, { labels }])) };
}

export async function startComposeRuntime(input: {
  id: string; directory: string; plan: ComposeApplicationPlan; images: Record<string, string>;
  environments: ServiceEnvironment; users: Record<string, string>; entryService: string; entryPort: number;
  signal: AbortSignal; progress: (message: string) => void; migrationCommand?: string;
}): Promise<string> {
  const { id, directory, signal, progress } = input;
  await runProcess("docker", ["build", "--platform", "linux/amd64", "--tag", WORKER_IMAGE,
    fileURLToPath(new URL("../../docker/worker", import.meta.url))], { signal, timeoutMs: 8 * 60_000, label: "Подготовка входа приложения" });
  const runtimeFile = path.join(directory, "compose.runtime.json");
  const identities: Record<string, RuntimeIdentity> = {};
  for (const name of Object.keys(input.plan.services)) {
    const identity = await inspectRuntimeIdentity(input.images[name]!, input.users[name] ?? "1000:1000", id, directory, name, signal);
    if (identity) {
      identities[name] = identity;
      await writeFile(path.join(directory, `identity-${name}-passwd`), identity.passwd, { flag: "wx", mode: 0o444 });
      await writeFile(path.join(directory, `identity-${name}-group`), identity.group, { flag: "wx", mode: 0o444 });
    }
  }
  await writeFile(runtimeFile, JSON.stringify(renderLocalCompose(input.plan, input.images, input.environments, id, input.entryService, input.entryPort, input.users, identities)), { flag: "wx", mode: 0o600 });
  const args = ["compose", "--project-name", `agent-${id}`, "--file", runtimeFile];
  try {
    if (process.platform === "win32") await runProcess("icacls", [runtimeFile, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { signal, label: "Защита runtime-переменных" });
    if (input.migrationCommand) {
      progress("Подготавливаем тестовую базу данных");
      await runProcess("docker", [...args, "up", "-d", "--no-build", "--wait", "--wait-timeout", "120", "database"], { signal, timeoutMs: 180_000, label: "Запуск PostgreSQL" });
      await runProcess("docker", [...args, "run", "--rm", "--no-deps", "--entrypoint", "/bin/sh", input.entryService, "-c", input.migrationCommand],
        { signal, timeoutMs: 180_000, label: "Подготовка таблиц PostgreSQL", stderrFile: path.join(directory, "migration.log") });
    }
    progress("Запускаем компоненты приложения");
    try {
      await runProcess("docker", [...args, "up", "-d", "--no-build", "--wait", "--wait-timeout", "120"],
        { signal, timeoutMs: 180_000, label: "Запуск приложения", stderrFile: path.join(directory, "compose-start.log") });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Приложение не смогло запуститься. Проверяем настройки компонентов и сохраняем диагностику. Откройте отчёт командой npm run dev -- history ${id}.`, { cause: error });
    }
  } finally { await rm(runtimeFile, { force: true }); }
  const endpoint = await runProcess("docker", ["port", `agent-${id}-agent-gateway-1`, "8080/tcp"], { signal, label: "Получение URL" });
  const match = /^127\.0\.0\.1:(\d+)$/.exec(endpoint);
  if (!match) throw new Error("Не удалось определить ссылку приложения.");
  return `http://127.0.0.1:${match[1]}`;
}

export async function captureComposeFailure(jobId: string, directory: string, environments: ServiceEnvironment): Promise<void> {
  const rows = await runProcess("docker", ["ps", "-a", "--filter", `label=deploy-agent.compose-job=${jobId}`,
    "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}'], { timeoutMs: 10_000 });
  const reports = [];
  const privateValues = Object.fromEntries(Object.values(environments).flatMap((values, index) =>
    Object.values(values).map((value, number) => [`VALUE_${index}_${number}`, value])));
  const settings = { ...deploymentSettings(), env: privateValues };
  for (const row of rows.split("\n").filter(Boolean)) {
    const [id, service] = row.split(" ");
    if (!id || !/^[a-f0-9]{12,64}$/.test(id) || !service || !/^[a-z][a-z0-9_-]{0,62}$/.test(service)) continue;
    const state = JSON.parse(await runProcess("docker", ["inspect", "--format", "{{json .State}}", id], { timeoutMs: 10_000 }));
    let stderr = "";
    const stdout = await runProcess("docker", ["logs", "--tail", "60", id], { timeoutMs: 10_000,
      onStderrLine: (line) => { stderr = (stderr + "\n" + line).slice(-8000); } });
    reports.push({ service, status: state.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled,
      logExcerpt: redactDiagnosticLog(stdout + "\n" + stderr, settings) });
  }
  await writeFile(path.join(directory, "components-failure.json"), JSON.stringify(reports, null, 2), { mode: 0o600 });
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
  const signal = AbortSignal.timeout(options.managedKubernetes ? 90 * 60_000 : 30 * 60_000);
  let job: DeploymentJob = { id, createdAt: Date.now(), expiresAt: Date.now() + 30 * 60_000,
    status: "preparing", deployed: false, createAttempted: false, publishAttempted: false,
    deploymentTarget: options.managedKubernetes ? "managed-kubernetes" : options.kubernetes ? "local-kubernetes" : "local-compose", ...projectIdentity(sourceInput),
    ...(options.monthlyBudgetRub === undefined ? {} : { monthlyBudgetRub: monthlyBudget(options.monthlyBudgetRub) }) };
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
      job = saved; validResume = true; job.status = "preparing"; delete job.error;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await saveJob(directory, job);
    await requireLinuxDocker(signal);
    if (options.kubernetes || options.managedKubernetes) await runProcess("kubectl", ["version", "--client", "--output=json"], { signal, label: "Проверка kubectl" });
    else await runProcess("docker", ["compose", "version"], { signal, label: "Проверка Docker Compose" });
    progress("Получаем безопасный снимок проекта");
    let source = await prepareSource(sourceInput, directory, signal, undefined, ".", options.composeFile ? [options.composeFile] : COMPOSE_FILE_NAMES);
    let plan = await readComposePlan(source.directory, options.composeFile);
    if (plan && Object.values(plan.services).some(service => service.build)) {
      progress("Compose содержит сборку. Получаем полный снимок исходников");
      await rm(path.join(directory, "source"), { recursive: true, force: true });
      await rm(path.join(directory, "source.tar.gz"), { force: true });
      source = await prepareSource(sourceInput, directory, signal);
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
      for (const name of Object.keys(service.environment)) {
        if (RESERVED_RUNTIME_VARIABLE.test(name)) throw new Error(`Проект запрашивает служебную переменную ${name}. Используйте отдельные переменные приложения.`);
      }
    }
    const candidates = Object.entries(plan.services).filter(([, service]) => service.ports.length > 0);
    const webCandidates = candidates.filter(([name]) => /(?:^|[-_])(?:frontend|web|gateway|proxy)(?:[-_]|$)/.test(name));
    const entryService = options.service ?? (candidates.length === 1 ? candidates[0]![0] : webCandidates.length === 1 ? webCandidates[0]![0] :
      await options.selectService?.(candidates.map(([name, service]) => ({ name, ports: service.ports }))));
    if (!entryService || !plan.services[entryService]) throw new Error("Выберите HTTP-сервис через --service. Найдены сервисы " + Object.keys(plan.services).join(", "));
    const ports = plan.services[entryService]!.ports;
    const entryPort = options.port ?? (ports.length === 1 ? ports[0] : undefined);
    if (!entryPort || !Number.isInteger(entryPort) || entryPort < 1 || entryPort > 65535) throw new Error("Задайте внутренний HTTP-порт через --port.");
    const healthPath = options.healthPath ?? "/";
    if (!/^\/[a-zA-Z0-9/_-]*$/.test(healthPath) || healthPath.startsWith("//")) throw new Error("Недопустимый путь HTTP-проверки.");
    let overrides: unknown = {};
    if (options.runtimeEnvFile) {
      if ((await stat(options.runtimeEnvFile)).size > 64 * 1024) throw new Error("Runtime-файл больше 64 КиБ.");
      overrides = JSON.parse(await readFile(options.runtimeEnvFile, "utf8"));
    }
    if (options.requestEnvironment && !options.runtimeEnvFile) {
      const required = Object.entries(plan.services).map(([name, service]) => ({ service: name,
        variables: Object.entries(service.environment).filter(([, value]) => /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)).map(([key]) => key) }))
        .filter(({ variables }) => variables.length);
      if (required.length) {
        const supplied = await options.requestEnvironment(required);
        if (!supplied) throw new Error("Ввод runtime-переменных отменён.");
        overrides = supplied;
      }
    }
    const environments = resolveServiceEnvironment(plan, overrides);
    runtimeEnvironments = environments;
    const review = { services: Object.keys(plan.services), entryService, entryPort };
    if (options.managedKubernetes || options.kubernetes) {
      renderKubernetesPlan(plan, Object.fromEntries(review.services.map(name => [name, `validated/${name}`])), environments, {}, `agent-${id}`, entryService, entryPort);
    }
    await writeFile(path.join(directory, "application.json"), JSON.stringify({ ...review, snapshotHash: source.hash,
      components: Object.entries(plan.services).map(([name, service]) => ({ name, dependencies: service.dependsOn,
        build: service.build ?? null, image: service.image ?? null, environmentNames: Object.keys(environments[name] ?? {}) })) }, null, 2), { mode: 0o600 });
    if (options.approve && !await options.approve(review)) { job.status = "cancelled"; await saveJob(directory, job); return { jobId: id, status: job.status }; }
    let infrastructure: KubernetesPreparation | undefined;
    if (options.managedKubernetes && !options.buildOnly) {
      progress("Проверяем доступность ресурсов Kubernetes и актуальные тарифы");
      infrastructure = await prepareKubernetesDeployment(plan.volumes.length, review.services.length, options.monthlyBudgetRub, signal);
      await writeFile(path.join(directory, "kubernetes-estimate.json"), JSON.stringify({ monthly: infrastructure.monthly, planned: infrastructure.planned,
        assumptions: infrastructure.assumptions, digest: infrastructure.digest, owner: infrastructure.owner }, null, 2), { mode: 0o600 });
      job.projectId = infrastructure.config.projectId; job.registry = infrastructure.config.registry; job.planDigest = infrastructure.digest;
      job.monthlyInfrastructureKopecks = infrastructure.monthly.totalKopecks;
      if (infrastructure.owner.testHours && !options.resumeJobId) job.expiresAt = Date.now() + infrastructure.owner.testHours * 3600000;
      if (!options.approveInfrastructure || !await options.approveInfrastructure(infrastructure)) throw new Error("План платного Kubernetes не подтверждён.");
    }
    job.status = "building"; await saveJob(directory, job); await recordEvent(directory, "building-components");
    const images: Record<string, string> = {};
    const reusable = await reusableImages(source.hash, review.services);
    if (reusable) progress("Используем ранее собранные образы этого снимка проекта");
    const buildCache = new Map<string, string>();
    const users: Record<string, string> = {};
    const publicDockerConfig = path.join(directory, "public-docker");
    await mkdir(publicDockerConfig, { recursive: true, mode: 0o700 });
    await writeFile(path.join(publicDockerConfig, "config.json"), "{}", { mode: 0o600 });
    for (const [name, service] of Object.entries(plan.services)) {
      progress(`Подготавливаем сервис ${name}`);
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
    }
    const state = { jobId: id, ...review, volumes: plan.volumes, images: Object.values(images) };
    await writeFile(path.join(directory, "compose-state.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
    if (options.buildOnly) { job.status = "built"; await saveJob(directory, job); return { jobId: id, status: job.status, services: review.services }; }
    job.status = "starting"; job.createAttempted = true; await saveJob(directory, job);
    let url: string;
    if (options.managedKubernetes && infrastructure) {
      started = true;
      url = await startManagedKubernetes({ id, directory, plan, images, environments, users, entryService, entryPort, progress }, infrastructure, signal);
    } else if (options.kubernetes) {
      started = true;
      url = await startLocalKubernetes({ id, directory, plan, images, environments, users, entryService, entryPort, progress }, signal);
    } else {
      started = true;
      url = await startComposeRuntime({ id, directory, plan, images, environments, users, entryService, entryPort, signal, progress });
    }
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
    if (options.resumeJobId && !started && job.createAttempted) job.status = "cleanup-required";
    if (started) {
      if (!options.kubernetes && !options.managedKubernetes) await captureComposeFailure(id, directory, runtimeEnvironments).catch(() => {});
      try {
        if (options.managedKubernetes) await cleanupManagedKubernetes(id, progress);
        else if (options.kubernetes) await stopLocalKubernetes(id);
        else await cleanupLocalCompose(id);
        job.createAttempted = false; job.publishAttempted = false; job.deployed = false; delete job.url;
      } catch { job.status = "cleanup-required"; }
    }
    await saveJob(directory, job);
    if (error instanceof ComposePlanError) await options.onConfigurationError?.(job.error!, signal).catch(() => {});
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
  for (const kind of ["container", "network", ...(purgeData ? ["volume"] : [])]) {
    const args = kind === "container" ? ["ps", "-aq"] : [kind, "ls", "-q"];
    const ids = await runProcess("docker", [...args, "--filter", `label=deploy-agent.compose-job=${jobId}`]);
    for (const id of ids.split(/\s+/).filter(Boolean)) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(id)) throw new Error("Небезопасное имя ресурса Compose.");
      await runProcess("docker", [kind, "rm", ...(kind === "container" ? ["-f"] : []), id]);
    }
  }
  raw.deployed = false; delete raw.url; raw.status = "cancelled";
  await saveJob(directory, raw);
}
