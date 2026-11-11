import { randomUUID, createHash } from "node:crypto";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { isIP } from "node:net";
import path from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { ManagedKubernetes, type ManagedCluster } from "../cloudru/kubernetes.js";
import { loadCloudruConfig, type CloudruConfig } from "../cloudru/config.js";
import { InfrastructureApi } from "../cloudru/infrastructure-api.js";
import { removeRegistryArtifact, publishDockerImage } from "../cloudru/registry.js";
import { inspectRuntimeIdentity, type RuntimeIdentity } from "../sandbox/runtime-identity.js";
import { runProcess } from "../sandbox/process.js";
import { trackProgress } from "../sandbox/progress.js";
import { JOBS_ROOT, JobSchema, loadJobs, saveJob, writeJournal } from "./jobs.js";
import { renderKubernetesPlan } from "./kubernetes-plan.js";
import type { LocalKubernetesInput } from "./kubernetes-local.js";
import { prepareKubernetesDeployment, sameKubernetesProject, type KubernetesPreparation } from "./kubernetes-cost.js";
import { isPublicAddress } from "./health.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { deploymentSettings } from "./settings.js";

const StateSchema = z.strictObject({ jobId: z.uuid(), projectId: z.uuid(), registry: z.string(),
  clusterOwnership: z.enum(["created", "existing"]).default("created"),
  workerPoolAttempted: z.boolean().default(false),
  apiNetwork: z.enum(["NETWORK_TYPE_PUBLIC", "NETWORK_TYPE_PRIVATE"]).optional(),
  apiTunnelPort: z.number().int().min(1025).max(65535).optional(),
  clusterAttempted: z.boolean(), clusterId: z.uuid().optional(), namespaceAttempted: z.boolean(),
  clusterVerified: z.boolean().default(false),
  creationOperationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  runtimeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  ownerDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  runtimeDigestVersion: z.literal(2).optional(),
  images: z.record(z.string(), z.string()).default({}),
  artifactIds: z.array(z.uuid()).max(120), expiresAt: z.number().optional(), hasPersistentData: z.boolean().default(true) });
type KubernetesState = z.infer<typeof StateSchema>;

export function kubernetesRuntimeDigest(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, current: unknown) => {
    if (!current || typeof current !== "object" || Array.isArray(current)) return current;
    const record = current as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  });
  return createHash("sha256").update(serialized).digest("hex");
}

async function protectFile(filename: string, signal: AbortSignal): Promise<void> {
  if (process.platform === "win32") await runProcess("icacls", [filename, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { signal });
  else await chmod(filename, 0o600);
}

/** Rebuild provider data as a fixed kubeconfig. Never execute commands from a received kubeconfig. */
export function trustedKubeConfig(raw: string, cluster: ManagedCluster, tokenFile: string,
  access: { apiNetwork?: "NETWORK_TYPE_PUBLIC" | "NETWORK_TYPE_PRIVATE" | undefined; apiTunnelPort?: number | undefined } = {}): unknown {
  const document = parseDocument(raw, { uniqueKeys: true });
  if (document.errors.length) throw new Error("Cloud.ru вернул некорректный kubeconfig.");
  const parsed = z.object({ clusters: z.array(z.object({ cluster: z.object({ server: z.string(), "certificate-authority-data": z.string().min(1).max(128000),
    "insecure-skip-tls-verify": z.literal(false).optional() }) })).length(1) }).parse(document.toJS({ maxAliasCount: 0 }));
  const connection = parsed.clusters[0]!.cluster;
  const url = new URL(connection.server);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    !cluster.networkConfiguration?.cpEndpoints.some(endpoint => endpoint.network === (access.apiNetwork ?? "NETWORK_TYPE_PUBLIC") && new URL(endpoint.address).href === url.href))
    throw new Error("Адрес kubeconfig не совпадает с подтверждённым адресом кластера.");
  if (access.apiTunnelPort !== undefined) {
    z.number().int().min(1025).max(65535).parse(access.apiTunnelPort);
    if (access.apiNetwork !== "NETWORK_TYPE_PRIVATE") throw new Error("Туннель разрешён только для частного API.");
    Object.assign(connection, { server: `https://127.0.0.1:${access.apiTunnelPort}`, "tls-server-name": url.hostname });
  }
  return { apiVersion: "v1", kind: "Config", clusters: [{ name: "owned", cluster: connection }],
    users: [{ name: "controller", user: { tokenFile } }], contexts: [{ name: "owned", context: { cluster: "owned", user: "controller" } }], "current-context": "owned" };
}

export async function openManagedKubernetesSession(config: CloudruConfig, api: ManagedKubernetes, cluster: ManagedCluster, directory: string, signal: AbortSignal, sensitiveValues: string[] = [],
  access: { apiNetwork?: "NETWORK_TYPE_PUBLIC" | "NETWORK_TYPE_PRIVATE" | undefined; apiTunnelPort?: number | undefined } = {}) {
  const suffix = randomUUID(), filename = path.join(directory, `kubeconfig-${suffix}`), tokenFile = path.join(directory, `kube-token-${suffix}`);
  const auth = new InfrastructureApi(config, "mk8s");
  try {
    await writeFile(tokenFile, await auth.accessToken(signal), { mode: 0o600, flag: "wx" });
    await protectFile(tokenFile, signal);
    await writeFile(filename, JSON.stringify(trustedKubeConfig(await api.kubeConfig(cluster, signal, access.apiNetwork), cluster, tokenFile, access)), { mode: 0o600, flag: "wx" });
    await protectFile(filename, signal);
  } catch (error) { await rm(filename, { force: true }); await rm(tokenFile, { force: true }); throw error; }
  return {
    async run(args: string[], stdin?: string, timeoutMs = 240000) {
      const token = await auth.accessToken(signal);
      await writeFile(tokenFile, token, { mode: 0o600 });
      let diagnostic = "";
      try {
        return await runProcess("kubectl", ["--kubeconfig", filename, "--request-timeout=30s", ...args],
          { signal, timeoutMs, maxBytes: 1024 * 1024, ...(stdin === undefined ? {} : { stdin }), label: "Развёртывание компонентов в Kubernetes",
            onStderrLine: line => { diagnostic = (diagnostic + "\n" + line).slice(-8000); } });
      } catch (error) {
        const secrets = [...sensitiveValues, config.keyId, config.keySecret, token];
        const settings = { ...deploymentSettings(), env: Object.fromEntries(secrets.map((value, index) => [`VALUE_${index}`, value])) };
        const message = redactDiagnosticLog(diagnostic || (error instanceof Error ? error.message : "Не удалось выполнить команду Kubernetes."), settings);
        await writeJournal(path.join(directory, "kubernetes-command-error.json"), { command: args.slice(0, 5), message });
        throw new Error(message, { cause: error });
      }
    },
    async close() { await rm(filename, { force: true }); await rm(tokenFile, { force: true }); },
  };
}

async function captureFailure(connection: Awaited<ReturnType<typeof openManagedKubernetesSession>>, input: LocalKubernetesInput): Promise<void> {
  const namespace = `agent-${input.id}`;
  const pods = z.object({ items: z.array(z.object({ metadata: z.object({ name: z.string().regex(/^[a-z0-9-]{1,253}$/) }),
    status: z.object({ phase: z.string().optional(), containerStatuses: z.array(z.object({ name: z.string(),
      state: z.object({ waiting: z.object({ reason: z.string().max(100) }).optional(), terminated: z.object({ reason: z.string().max(100).optional(), exitCode: z.number() }).optional() }) })).optional() }).optional() })) })
    .parse(JSON.parse(await connection.run(["--namespace", namespace, "get", "pods", "-o", "json"])));
  const privateValues = Object.fromEntries(Object.values(input.environments).flatMap((env, index) =>
    Object.values(env).map((value, number) => [`VALUE_${index}_${number}`, value])));
  const settings = { ...deploymentSettings(), env: privateValues };
  const reports = [];
  for (const pod of pods.items.slice(0, 24)) {
    let excerpt = "Журнал пока недоступен.";
    try { excerpt = await connection.run(["--namespace", namespace, "logs", pod.metadata.name, "--tail=40", "--all-containers=true"], undefined, 40000); } catch { /* Pending pods have no application log. */ }
    reports.push({ pod: pod.metadata.name, status: pod.status,
      logExcerpt: redactDiagnosticLog(excerpt, settings) });
  }
  await writeFile(path.join(input.directory, "kubernetes-failure.json"), JSON.stringify(reports, null, 2), { mode: 0o600 });
}

export async function startManagedKubernetes(input: LocalKubernetesInput, preparation: KubernetesPreparation, signal: AbortSignal): Promise<string> {
  const { id, directory, plan, progress } = input;
  const { config, owner, api } = preparation;
  z.uuid().parse(id);
  const filename = path.join(directory, "kubernetes-state.json");
  const previous = await readFile(filename, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (input.updating && !previous) throw new Error("Не сохранён журнал исходного Kubernetes-кластера.");
  const state: KubernetesState = StateSchema.parse(previous ? JSON.parse(previous) : { jobId: id, projectId: config.projectId, registry: config.registry, clusterAttempted: false,
    clusterOwnership: owner.existingClusterId ? "existing" : "created", clusterId: owner.existingClusterId,
    apiNetwork: owner.apiNetwork, apiTunnelPort: owner.apiTunnelPort,
    namespaceAttempted: false, clusterVerified: false, artifactIds: [], images: {}, hasPersistentData: plan.volumes.length > 0,
    ...(owner.testHours ? { expiresAt: Date.now() + preparation.planned.hours * 3600000 } : {}) });
  if (state.jobId !== id) throw new Error("Журнал продолжения принадлежит другому заданию.");
  if (state.clusterOwnership !== (owner.existingClusterId ? "existing" : "created") ||
    owner.existingClusterId && state.clusterId !== owner.existingClusterId)
    throw new Error("Способ подключения к кластеру изменился относительно исходного задания.");
  sameKubernetesProject(config, state.projectId, state.registry);
  const ownerDigest = createHash("sha256").update(JSON.stringify(owner)).digest("hex");
  if (state.ownerDigest && state.ownerDigest !== ownerDigest) throw new Error("Восстановите исходные настройки ресурсов Kubernetes перед продолжением или обновлением.");
  state.ownerDigest = ownerDigest;
  if (state.expiresAt && state.expiresAt <= Date.now()) throw new Error("Тестовое окно завершено. Выполните очистку кластера.");
  const runtimeDigest = kubernetesRuntimeDigest({ plan, environments: input.environments, images: input.images, owner });
  const verifiedLegacyResume = input.resuming && state.runtimeDigestVersion === undefined && Boolean(state.runtimeDigest);
  if (!input.updating && !verifiedLegacyResume && (state.runtimeDigest && state.runtimeDigest !== runtimeDigest || !state.runtimeDigest && state.namespaceAttempted))
    throw new Error("План или секреты изменились. Продолжение существующего приложения требует исходных настроек.");
  if (input.updating && state.runtimeDigest !== runtimeDigest) state.images = {};
  state.hasPersistentData ||= plan.volumes.length > 0;
  state.runtimeDigest = runtimeDigest;
  state.runtimeDigestVersion = 2;
  const saveState = () => writeJournal(filename, state);
  await saveState();
  if (owner.existingClusterId) {
    const existing = await api.existingCluster(owner.existingClusterId, signal);
    const probe = await openManagedKubernetesSession(config, api, existing, directory, signal, [], owner);
    try { await probe.run(["get", "--raw=/version"], undefined, 15000); }
    finally { await probe.close(); }
  }
  // Recheck current prices and availability after builds and user deliberation, before spending.
  const current = await prepareKubernetesDeployment(preparation.volumeCount ?? plan.volumes.length, preparation.serviceCount ?? Object.keys(plan.services).length, undefined, signal, preparation.budget);
  sameKubernetesProject(current.config, config.projectId, config.registry);
  if (current.digest !== preparation.digest && JSON.stringify(current.planned) !== JSON.stringify(preparation.planned))
    throw new Error("Стоимость Kubernetes изменилась. Запустите деплой снова, чтобы подтвердить новый план.");
  if (JSON.stringify(current.owner) !== JSON.stringify(owner)) throw new Error("Настройки Kubernetes изменились во время сборки.");
  const existing = owner.existingClusterId ? await api.existingCluster(owner.existingClusterId, signal) : await api.ownedCluster(id, signal);
  if (input.updating && !existing) throw new Error("Исходный кластер не найден. Обновление остановлено.");
  if (existing && state.clusterId && existing.id !== state.clusterId) throw new Error("Идентификатор существующего кластера отличается от журнала.");
  if (existing) { state.clusterId = existing.id; state.clusterAttempted = state.clusterOwnership === "created"; await saveState(); progress(owner.existingClusterId ? "Подключаем существующий кластер" : "Продолжаем запуск созданного кластера"); }
  else {
    if (state.clusterAttempted) throw new Error("Результат предыдущего создания ещё требует проверки. Повторное создание остановлено.");
    state.clusterAttempted = true; await saveState();
    progress("Создаём кластер Managed Kubernetes");
    try {
      const operation = await api.create(id, owner, signal);
      state.clusterId = operation.resourceId; state.creationOperationId = operation.id; await saveState();
    }
    catch (error) {
      if (error instanceof Error && /HTTP (400|401|403|422)\./.test(error.message)) { state.clusterAttempted = false; await saveState(); }
      throw error;
    }
  }
  const cluster = owner.existingClusterId ? existing! : await api.waitReady(id, signal, progress, state.creationOperationId);
  if (cluster.status !== "OBJECT_STATUS_RUNNING") throw new Error("Существующий кластер пока не готов к запуску приложения.");
  if (cluster.id !== state.clusterId) throw new Error("Идентификатор созданного кластера не совпадает с журналом.");
  state.clusterVerified = true; await saveState();
  progress("Создаём рабочие узлы");
  if (owner.existingClusterId) { state.workerPoolAttempted = true; await saveState(); }
  await api.createWorkers(cluster, owner, signal, owner.existingClusterId ? id : undefined);
  const connection = await openManagedKubernetesSession(config, api, cluster, directory, signal, Object.values(input.environments).flatMap(env => Object.values(env)), owner);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const nodes = JSON.parse(await connection.run(["get", "nodes", "-o", "json"]));
        if (nodes.items?.length >= owner.workerCount && nodes.items.every((node: { status?: { conditions?: { type: string; status: string }[] } }) =>
          node.status?.conditions?.some(condition => condition.type === "Ready" && condition.status === "True"))) break;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && /Unauthorized|Forbidden|x509|certificate/i.test(error.message)) throw error;
        if (attempt % 3 === 0) progress("API Kubernetes временно недоступен. Повторяем проверку готовности узлов");
      }
      if (attempt >= 180) throw new Error("Рабочие узлы Kubernetes не стали готовы за 30 минут.");
      if (attempt % 3 === 0) progress("Ожидаем готовности рабочих узлов");
      await delay(10000, undefined, { signal });
    }
    const identities: Record<string, RuntimeIdentity> = {};
    const images: Record<string, string> = {};
    const published = new Map<string, string>();
    for (const name of Object.keys(plan.services)) {
      const localImage = input.images[name]!;
      const size = Number(await runProcess("docker", ["image", "inspect", "--format", "{{.Size}}", localImage], { signal }));
      if (!Number.isSafeInteger(size) || size <= 0 || size > 1024 ** 3) throw new Error(`Образ ${name} превышает резерв сметы 1 ГБ.`);
      const identity = await inspectRuntimeIdentity(localImage, input.users[name]!, id, directory, name, signal);
      if (identity) identities[name] = identity;
      let digest = published.get(localImage) ?? state.images[name];
      if (!digest && previous) {
        const references: unknown = JSON.parse(await runProcess("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", localImage], { signal }));
        digest = Array.isArray(references) ? references.find((reference: unknown) => typeof reference === "string" &&
          state.artifactIds.some(artifactId => reference.startsWith(`${config.registry}/agent-${artifactId}@sha256:`))) : undefined;
      }
      if (digest && (!state.artifactIds.some(artifactId => digest!.startsWith(`${config.registry}/agent-${artifactId}@sha256:`)) || !/@sha256:[a-f0-9]{64}$/.test(digest)))
        throw new Error("Ссылка опубликованного образа не принадлежит заданию.");
      if (!digest) {
        const artifactId = randomUUID();
        if (state.artifactIds.length >= 120) throw new Error("Достигнут лимит сохранённых образов приложения. Освободите старые версии перед обновлением.");
        state.artifactIds.push(artifactId); await saveState();
        progress(`Публикуем образ компонента ${name}`);
        digest = await trackProgress(`Публикуем ${name}`, () => publishDockerImage(localImage, `${config.registry}/agent-${artifactId}:snapshot`, config, directory, signal),
          ({ elapsedSeconds }) => progress(`Загружаем ${name} в реестр · ${elapsedSeconds} с`));
        published.set(localImage, digest);
      }
      images[name] = digest;
      published.set(localImage, digest); state.images[name] = digest; await saveState();
    }
    let storageClassName: string | undefined;
    if (plan.volumes.length) {
      const storage = z.object({ items: z.array(z.object({ metadata: z.object({ name: z.string(), annotations: z.record(z.string(), z.string()).optional() }),
        provisioner: z.string(), reclaimPolicy: z.string().optional() })) }).parse(JSON.parse(await connection.run(["get", "storageclass", "-o", "json"])));
      const chosen = storage.items.find(item => item.reclaimPolicy === "Delete" && /csi/i.test(item.provisioner) &&
        item.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true");
      if (!chosen) throw new Error("Нужен стандартный CSI StorageClass с удалением тестовых дисков вместе с томами.");
      storageClassName = chosen.metadata.name;
    }
    const namespace = `agent-${id}`;
    const manifest = renderKubernetesPlan(plan, images, input.environments, input.users, namespace, input.entryService, input.entryPort,
      { publicServiceType: "LoadBalancer", volumeGiB: owner.volumeGiB, ...(storageClassName ? { storageClassName } : {}), identities,
        revisionId: input.revisionId ?? id });
    await writeFile(path.join(directory, "kubernetes.json"), JSON.stringify({ apiVersion: "v1", kind: "List", items: manifest.resources }, null, 2), { mode: 0o600 });
    state.namespaceAttempted = true; await saveState();
    const shared = manifest.resources.filter(resource => (resource as { kind: string }).kind !== "Deployment");
    progress("Настраиваем сеть, секреты и постоянные диски приложения");
    await connection.run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: shared }));
    if (manifest.secrets.length) await connection.run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: manifest.secrets }));
    for (const name of manifest.serviceOrder) {
      const deployment = manifest.resources.find(resource => {
        const item = resource as { kind: string; metadata: { name: string } };
        return item.kind === "Deployment" && item.metadata.name === name;
      });
      progress(`Запускаем компонент ${name}`);
      await connection.run(["apply", "-f", "-"], JSON.stringify(deployment));
      await trackProgress(`Ожидаем ${name}`, () => connection.run(["--namespace", namespace, "rollout", "status", `deployment/${name}`, "--timeout=600s"], undefined, 630000),
        ({ elapsedSeconds }) => progress(`Ожидаем готовности ${name} · ${elapsedSeconds} с`));
    }
    progress("Ожидаем публичный адрес сайта");
    for (let attempt = 0; attempt < 90; attempt++) {
      const service = JSON.parse(await connection.run(["--namespace", namespace, "get", "service", `${input.entryService}-public`, "-o", "json"]));
      const address = service.status?.loadBalancer?.ingress?.[0]?.ip;
      if (typeof address === "string" && isIP(address) === 4 && isPublicAddress(address)) return `http://${address}`;
      if (attempt % 3 === 0) progress("Балансировщик подготавливает публичный адрес");
      await delay(10000, undefined, { signal });
    }
    throw new Error("Балансировщик ещё не выдал публичный адрес.");
  } catch (error) {
    await captureFailure(connection, input).catch(() => {});
    throw new Error(`Компоненты приложения не завершили запуск. ${error instanceof Error ? error.message : "Проверьте диагностику."} История задания доступна командой npm run dev -- history ${id}.`, { cause: error });
  } finally { await connection.close(); }
}

export async function cleanupManagedKubernetes(jobId: string, progress: (message: string) => void = () => {}, purgeData = false): Promise<void> {
  z.uuid().parse(jobId);
  const directory = path.join(JOBS_ROOT, jobId);
  const job = JobSchema.parse(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")));
  if (job.id !== jobId || job.deploymentTarget !== "managed-kubernetes") throw new Error("Задание другого типа.");
  if (job.deploymentId && job.deploymentId !== jobId) return cleanupManagedKubernetes(job.deploymentId, progress, purgeData);
  let state: KubernetesState;
  try { state = StateSchema.parse(JSON.parse(await readFile(path.join(directory, "kubernetes-state.json"), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || job.createAttempted || job.publishAttempted || job.deployed) throw error;
    job.status = "cancelled"; await saveJob(directory, job); return;
  }
  const config = loadCloudruConfig();
  if (state.jobId !== jobId) throw new Error("Журнал Kubernetes принадлежит другому заданию.");
  sameKubernetesProject(config, state.projectId, state.registry);
  const signal = AbortSignal.timeout(25 * 60000), api = new ManagedKubernetes(config);
  const saveState = () => writeJournal(path.join(directory, "kubernetes-state.json"), state);
  try {
    const cluster = state.clusterOwnership === "existing"
      ? await api.existingCluster(z.uuid().parse(state.clusterId), signal) : await api.ownedCluster(jobId, signal);
    if (cluster && state.clusterId && cluster.id !== state.clusterId) throw new Error("Идентификатор кластера не совпадает с журналом очистки.");
    if (!cluster && state.clusterAttempted && !state.clusterVerified && (!state.creationOperationId || !await api.operationFinished(state.creationOperationId, signal)))
      throw new Error("Результат создания кластера пока неизвестен. Повторите deploy-cleanup после проверки операции в Cloud.ru.");
    if (cluster && state.namespaceAttempted) {
      if (state.hasPersistentData && !state.expiresAt && !purgeData) throw new Error(`Для удаления постоянных данных укажите deploy-cleanup ${jobId} --purge-data. Тестовое окно владельца разрешает удаление тестовых данных автоматически.`);
      const connection = await openManagedKubernetesSession(config, api, cluster, directory, signal, [], state);
      try {
        progress("Удаляем приложение и ожидаем освобождения дисков и балансировщика");
        await connection.run(["delete", "namespace", `agent-${jobId}`, "--ignore-not-found", "--wait=true", "--timeout=600s"], undefined, 630000);
        for (let attempt = 0; ; attempt++) {
          const volumes = JSON.parse(await connection.run(["get", "pv", "-o", "json"]));
          if (!volumes.items?.some((volume: { spec?: { claimRef?: { namespace: string } } }) => volume.spec?.claimRef?.namespace === `agent-${jobId}`)) break;
          if (attempt >= 60) throw new Error("Облачные тома приложения ещё не освобождены.");
          if (attempt % 6 === 0) progress("Ожидаем удаления постоянных дисков приложения");
          await delay(3000, undefined, { signal });
        }
        state.namespaceAttempted = false; await saveState();
      } finally { await connection.close(); }
    }
    if (cluster && state.clusterOwnership === "existing" && state.workerPoolAttempted) {
      progress("Удаляем рабочие узлы этого задания");
      await api.removeWorkers(cluster, jobId, signal);
      state.workerPoolAttempted = false; await saveState();
    }
    if (cluster && state.clusterOwnership === "created") await api.remove(jobId, signal, progress, state.clusterId ?? cluster.id);
    state.clusterAttempted = false; await saveState();
    for (const artifactId of [...state.artifactIds]) {
      await removeRegistryArtifact(config, artifactId);
      state.artifactIds = state.artifactIds.filter(value => value !== artifactId); await saveState();
    }
    job.status = "cancelled"; job.deployed = false; job.createAttempted = false; job.publishAttempted = false; delete job.url;
    await saveJob(directory, job);
    for (const version of await loadJobs()) {
      if (version.job.deploymentId !== jobId) continue;
      version.job.status = "cancelled";
      version.job.deployed = false;
      version.job.createAttempted = false;
      version.job.publishAttempted = false;
      delete version.job.url;
      await saveJob(version.directory, version.job);
    }
  } catch (error) { job.status = "cleanup-required"; await saveJob(directory, job); throw error; }
}

export async function expiredManagedKubernetesTest(jobId: string, now = Date.now()): Promise<boolean> {
  z.uuid().parse(jobId);
  let text: string;
  try { text = await readFile(path.join(JOBS_ROOT, jobId, "kubernetes-state.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  const state = StateSchema.parse(JSON.parse(text));
  if (state.jobId !== jobId) throw new Error("Журнал Kubernetes принадлежит другому заданию.");
  return state.expiresAt !== undefined && state.expiresAt <= now;
}

export async function managedKubernetesStatus(jobId: string) {
  z.uuid().parse(jobId);
  const directory = path.join(JOBS_ROOT, jobId);
  const job = JobSchema.parse(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")));
  if (job.id !== jobId || job.deploymentTarget !== "managed-kubernetes") throw new Error("Задание другого типа.");
  if (job.deploymentId && job.deploymentId !== jobId) return managedKubernetesStatus(job.deploymentId);
  const state = StateSchema.parse(JSON.parse(await readFile(path.join(directory, "kubernetes-state.json"), "utf8")));
  if (job.id !== jobId || state.jobId !== jobId || job.deploymentTarget !== "managed-kubernetes") throw new Error("Задание другого типа.");
  const config = loadCloudruConfig();
  sameKubernetesProject(config, state.projectId, state.registry);
  const signal = AbortSignal.timeout(90000), api = new ManagedKubernetes(config);
  const cluster = state.clusterOwnership === "existing"
    ? await api.existingCluster(z.uuid().parse(state.clusterId), signal) : await api.ownedCluster(jobId, signal);
  if (!cluster) return { jobId, status: "deleted" };
  if (state.clusterId && cluster.id !== state.clusterId) throw new Error("Кластер не совпадает с журналом задания.");
  if (cluster.status !== "OBJECT_STATUS_RUNNING") return { jobId, clusterId: cluster.id, status: cluster.status };
  if (!state.namespaceAttempted) return { jobId, clusterId: cluster.id, status: cluster.status,
    phase: state.clusterVerified ? "preparing-application" : "cluster-ready" };
  const connection = await openManagedKubernetesSession(config, api, cluster, directory, signal, [], state);
  try {
    const nodes = JSON.parse(await connection.run(["get", "nodes", "-o", "json"]));
    const pods = JSON.parse(await connection.run(["--namespace", `agent-${jobId}`, "get", "pods", "-o", "json"]));
    return { jobId, clusterId: cluster.id, status: cluster.status,
      nodes: nodes.items.map((node: { metadata: { name: string }; status: { conditions?: { type: string; status: string; reason?: string }[] } }) => {
        const condition = node.status.conditions?.find(item => item.type === "Ready");
        return { name: node.metadata.name, ready: condition?.status === "True", reason: condition?.reason };
      }), pods: pods.items.map((pod: { metadata: { name: string }; status: { phase: string; containerStatuses?: { restartCount: number }[] } }) =>
      ({ name: pod.metadata.name, phase: pod.status.phase, restarts: pod.status.containerStatuses?.reduce((sum, container) => sum + container.restartCount, 0) ?? 0 })) };
  } finally { await connection.close(); }
}
