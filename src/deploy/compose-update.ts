import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireDeployLock, JOBS_ROOT, loadJobs, saveJob, writeJournal } from "./jobs.js";
import { deployLocalCompose, startComposeRuntime, type ComposeLocalOptions } from "./compose-local.js";
import { loadComposeSnapshot, type ComposeSnapshot } from "./compose-snapshot.js";
import { startLocalKubernetes } from "./kubernetes-local.js";
import { startManagedKubernetes, openManagedKubernetesSession } from "./kubernetes-cloud.js";
import { ManagedKubernetes } from "../cloudru/kubernetes.js";
import { renderKubernetesPlan } from "./kubernetes-plan.js";
import { runProcess } from "../sandbox/process.js";
import { prepareKubernetesDeployment, type KubernetesPreparation } from "./kubernetes-cost.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import type { DeploymentJob } from "./jobs.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { deploymentSettings } from "./settings.js";

async function checkUrl(url: string, healthPath: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; attempt < 45; attempt++) {
    try {
      const response = await fetch(url + healthPath, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 400) return;
    } catch { signal.throwIfAborted(); }
    await delay(1000, undefined, { signal });
  }
  throw new Error("Обновлённое приложение не прошло HTTP-проверку.");
}

async function applySnapshot(snapshot: ComposeSnapshot, runtime: { id: string; directory: string; url: string },
  signal: AbortSignal, progress: (message: string) => void, preparation?: KubernetesPreparation, revisionId?: string): Promise<string> {
  const input = { id: runtime.id, directory: runtime.directory, plan: snapshot.plan, images: snapshot.images,
    environments: snapshot.environments, users: snapshot.users, entryService: snapshot.entryService, entryPort: snapshot.entryPort, progress,
    ...(revisionId ? { revisionId } : {}) };
  if (snapshot.target === "local-compose") {
    return startComposeRuntime({ ...input, signal, publicPort: Number(new URL(runtime.url).port) });
  }
  if (snapshot.target === "local-kubernetes") return startLocalKubernetes({ ...input, updating: true }, signal);
  if (!preparation) throw new Error("Для обновления Kubernetes нужна подтверждённая смета.");
  return startManagedKubernetes({ ...input, updating: true }, preparation, signal);
}

/** Restore the private configuration after an interrupted multi-service update. Caller holds the deployment lock. */
export async function restoreComposeUpdate(current: { directory: string; job: DeploymentJob },
  previous: { directory: string; job: DeploymentJob }, signal: AbortSignal): Promise<void> {
  const snapshot = await loadComposeSnapshot(previous.directory);
  const next = await loadComposeSnapshot(current.directory);
  const rootId = current.job.deploymentId;
  if (!snapshot || !next || !rootId || !previous.job.url) throw new Error("Не сохранена конфигурация предыдущей версии приложения.");
  const runtime = { id: rootId, directory: path.join(JOBS_ROOT, rootId), url: previous.job.url };
  let preparation: KubernetesPreparation | undefined;
  if (snapshot.target === "managed-kubernetes") {
    const config = loadCloudruConfig();
    if (config.projectId !== previous.job.projectId || config.registry !== previous.job.registry) throw new Error("Восстановите исходные проект и реестр Kubernetes.");
    const checkpoint = JSON.parse(await readFile(path.join(current.directory, "kubernetes-checkpoint.json"), "utf8"));
    const state = JSON.parse(await readFile(path.join(runtime.directory, "kubernetes-state.json"), "utf8"));
    checkpoint.artifactIds = [...new Set([...checkpoint.artifactIds, ...state.artifactIds])];
    await writeJournal(path.join(runtime.directory, "kubernetes-state.json"), checkpoint);
    preparation = await prepareKubernetesDeployment(snapshot.plan.volumes.length,
      Math.max(Object.keys(snapshot.plan.services).length * 2, checkpoint.artifactIds.length), previous.job.monthlyBudgetRub, signal, previous.job.budget);
  }
  await applySnapshot(snapshot, runtime, signal, console.error, preparation, previous.job.id);
  await checkUrl(runtime.url, snapshot.healthPath, signal);
  await pruneRemovedServices(next, snapshot, runtime, signal);
  await writeJournal(path.join(current.directory, "update-state.json"), { previousJobId: previous.job.id, rootId, status: "restored" });
}

async function pruneRemovedServices(previous: ComposeSnapshot, next: ComposeSnapshot, runtime: { id: string; directory: string }, signal: AbortSignal): Promise<void> {
  if (next.target === "local-compose") return;
  const namespace = `agent-${runtime.id}`;
  const objects = (snapshot: ComposeSnapshot) => {
    const rendered = renderKubernetesPlan(snapshot.plan, snapshot.images, snapshot.environments,
      snapshot.users, namespace, snapshot.entryService, snapshot.entryPort);
    return [...rendered.resources, ...rendered.secrets] as { kind: string; metadata: { name: string } }[];
  };
  const current = new Set(objects(next).map(item => `${item.kind}/${item.metadata.name}`));
  const removed = objects(previous).filter(item => ["Deployment", "Service", "ConfigMap", "Secret", "ServiceAccount"].includes(item.kind) && !current.has(`${item.kind}/${item.metadata.name}`));
  if (!removed.length) return;
  const config = next.target === "managed-kubernetes" ? loadCloudruConfig() : undefined;
  const api = config ? new ManagedKubernetes(config) : undefined;
  const state = api ? JSON.parse(await readFile(path.join(runtime.directory, "kubernetes-state.json"), "utf8")) : undefined;
  const cluster = api ? state?.clusterOwnership === "existing" ? await api.existingCluster(state.clusterId, signal) : await api.ownedCluster(runtime.id, signal) : undefined;
  if (config && !cluster) throw new Error("Не найден исходный кластер при обновлении сервисов.");
  const session = config && cluster ? await openManagedKubernetesSession(config, api!, cluster, runtime.directory, signal,
    Object.values(next.environments).flatMap(values => Object.values(values)), state) : undefined;
  try {
    for (const item of removed) {
      const args = ["--namespace", namespace, "delete", item.kind.toLowerCase(), item.metadata.name, "--ignore-not-found=true", "--timeout=120s"];
      if (session) await session.run(args);
      else await runProcess("kubectl", ["--kubeconfig", path.join(runtime.directory, "kubeconfig"), ...args], { signal, timeoutMs: 150000, label: "Удаление заменённого сервиса" });
    }
  } finally { await session?.close(); }
}

export async function updateComposeApplication(previous: { directory: string; job: DeploymentJob }, snapshot: ComposeSnapshot,
  options: ComposeLocalOptions & { approveUpdate: (review: { services: string[]; removedServices: string[]; url: string }) => Promise<boolean> }) {
  const rootId = previous.job.deploymentId ?? previous.job.id;
  if (!previous.job.url) throw new Error("В истории отсутствует адрес приложения.");
  const progress = options.onProgress ?? (() => {});
  progress("Собираем новую версию, текущее приложение продолжает работать");
  const built = await deployLocalCompose(snapshot.source, { ...options, buildOnly: true,
    ...(snapshot.composeFile ? { composeFile: snapshot.composeFile } : {}),
    service: options.service ?? snapshot.entryService, healthPath: options.healthPath ?? snapshot.healthPath,
    runtimeEnvironment: snapshot.overrides,
    kubernetes: snapshot.target === "local-kubernetes", managedKubernetes: snapshot.target === "managed-kubernetes",
  });
  if (built.status !== "built") return built;
  const directory = path.join(JOBS_ROOT, built.jobId);
  const next = await loadComposeSnapshot(directory);
  if (!next) throw new Error("Не сохранён план новой версии.");
  const release = await acquireDeployLock();
  const signal = AbortSignal.timeout(30 * 60000);
  const job = (await loadJobs()).find(item => item.job.id === built.jobId)!.job;
  const runtime = { id: rootId, directory: path.join(JOBS_ROOT, rootId), url: previous.job.url };
  let applied = false;
  let preparation: KubernetesPreparation | undefined;
  let checkpoint: unknown;
  try {
    const current = (await loadJobs()).filter(item => (item.job.deploymentId ?? item.job.id) === rootId && item.job.deployed)
      .sort((a, b) => b.job.createdAt - a.job.createdAt)[0];
    if (current?.job.id !== previous.job.id) throw new Error("Пока шла сборка, приложение уже обновили. Повторите обновление по текущей версии.");
    job.previousJobId = previous.job.id; job.deploymentId = rootId;
    if (previous.job.projectId) job.projectId = previous.job.projectId;
    if (previous.job.registry) job.registry = previous.job.registry;
    const services = Object.keys(next.plan.services);
    if (next.target !== "local-compose" && next.entryService !== snapshot.entryService) throw new Error("Смена публичного входного сервиса Kubernetes требует отдельного плана миграции.");
    const removedServices = Object.keys(snapshot.plan.services).filter(name => !services.includes(name));
    if (next.target !== "local-compose" && (removedServices.length || services.length !== Object.keys(snapshot.plan.services).length)) {
      throw new Error("Изменение состава компонентов Kubernetes требует отдельного плана миграции. Для нового состава создайте отдельный деплой.");
    }
    for (const [name, service] of Object.entries(next.plan.services)) {
      const old = snapshot.plan.services[name];
      if (old?.volumes.length && !service.build && snapshot.images[name] !== next.images[name]) {
        throw new Error(`Сервис ${name} хранит данные, а его внешний образ изменился. Для него нужен отдельный план миграции. Текущее приложение продолжает работать.`);
      }
    }
    const runtimeState = JSON.parse(await readFile(path.join(runtime.directory, "compose-state.json"), "utf8"));
    const volumes = [...new Set<string>([...(runtimeState.volumes ?? snapshot.plan.volumes), ...next.plan.volumes])];
    if (volumes.length > 24) throw new Error("У приложения накопилось больше 24 томов. Проверьте сохранённые данные перед следующим обновлением.");
    if (!await options.approveUpdate({ services, removedServices, url: runtime.url })) {
      job.status = "cancelled"; await saveJob(directory, job); return { ...built, status: "cancelled" };
    }
    if (next.target === "managed-kubernetes") {
      const config = loadCloudruConfig();
      if (config.projectId !== previous.job.projectId || config.registry !== previous.job.registry) throw new Error("Восстановите исходные проект и реестр Kubernetes.");
      checkpoint = JSON.parse(await readFile(path.join(runtime.directory, "kubernetes-state.json"), "utf8"));
      const retained = (checkpoint as { artifactIds?: unknown[] }).artifactIds?.length ?? 0;
      preparation = await prepareKubernetesDeployment(volumes.length,
        Math.max(services.length * 2, retained + services.length), options.monthlyBudgetRub ?? previous.job.monthlyBudgetRub, signal, options.budget ?? previous.job.budget);
      if (!options.approveInfrastructure || !await options.approveInfrastructure(preparation)) throw new Error("Смета обновления Kubernetes не подтверждена.");
      await writeJournal(path.join(directory, "kubernetes-checkpoint.json"), checkpoint);
    }
    await writeJournal(path.join(directory, "update-state.json"), { previousJobId: previous.job.id, rootId, status: "applying" });
    // Retain ownership of newly introduced volumes even if startup fails halfway.
    await writeJournal(path.join(runtime.directory, "compose-state.json"), { ...runtimeState, volumes });
    job.status = "starting"; await saveJob(directory, job);
    applied = true;
    const url = await applySnapshot(next, runtime, signal, progress, preparation, job.id);
    if (url !== runtime.url) throw new Error("Адрес приложения изменился. Восстанавливаем предыдущую конфигурацию.");
    await checkUrl(url, next.healthPath, signal);
    await pruneRemovedServices(snapshot, next, runtime, signal);
    await writeJournal(path.join(runtime.directory, "compose-state.json"), { jobId: rootId, services,
      entryService: next.entryService, entryPort: next.entryPort, volumes, images: Object.values(next.images) });
    job.status = "completed"; job.deployed = true; job.createAttempted = true; job.url = url;
    await saveJob(directory, job);
    previous.job.deployed = false; previous.job.replacedBy = job.id; await saveJob(previous.directory, previous.job);
    await writeJournal(path.join(directory, "update-state.json"), { previousJobId: previous.job.id, rootId, status: "completed" });
    return { jobId: job.id, status: "completed", url, services };
  } catch (error) {
    const diagnosticSettings = deploymentSettings();
    const secretValues = [...Object.values(next.environments), ...Object.values(snapshot.environments)]
      .flatMap(environment => Object.values(environment));
    diagnosticSettings.env = Object.fromEntries(secretValues.map((value, index) => [`VALUE_${index}`, value]));
    const failure = redactDiagnosticLog(error instanceof Error ? error.message : "Ошибка обновления", diagnosticSettings);
    await writeJournal(path.join(directory, "update-failure.json"), { error: failure }).catch(() => {});
    job.status = "failed";
    job.deployed = false;
    job.createAttempted = false;
    job.error = "Не удалось обновить приложение. Предыдущая конфигурация сохранена.";
    if (applied) {
      try {
        const recovery = AbortSignal.timeout(10 * 60000);
        if (checkpoint) {
          const state = JSON.parse(await readFile(path.join(runtime.directory, "kubernetes-state.json"), "utf8"));
          const previousState = checkpoint as { artifactIds: string[] };
          previousState.artifactIds = [...new Set([...previousState.artifactIds, ...state.artifactIds])];
          await writeJournal(path.join(runtime.directory, "kubernetes-state.json"), previousState);
        }
        await applySnapshot(snapshot, runtime, recovery, progress, preparation, previous.job.id);
        await checkUrl(runtime.url, snapshot.healthPath, recovery);
        await pruneRemovedServices(next, snapshot, runtime, recovery);
        previous.job.status = "completed";
        previous.job.deployed = true;
        delete previous.job.replacedBy;
        await saveJob(previous.directory, previous.job);
        await writeJournal(path.join(directory, "update-state.json"), { previousJobId: previous.job.id, rootId, status: "restored" });
      } catch (recoveryError) {
        const recoveryFailure = redactDiagnosticLog(recoveryError instanceof Error ? recoveryError.message : "Ошибка восстановления", diagnosticSettings);
        await writeJournal(path.join(directory, "update-failure.json"), { error: failure, recoveryError: recoveryFailure }).catch(() => {});
        job.status = "cleanup-required";
        job.error = `Обновление прервано. Выполните update-recover ${job.id}.`;
      }
    }
    await saveJob(directory, job);
    if (job.status === "cleanup-required") throw new Error(job.error);
    throw new Error(`Задание ${job.id}. ${failure} Предыдущая конфигурация сохранена.`, { cause: error });
  } finally { await release(); }
}
