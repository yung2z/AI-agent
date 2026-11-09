import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import type { CloudruConfig } from "./config.js";
import { InfrastructureApi } from "./infrastructure-api.js";

export const KubernetesConfigSchema = z.strictObject({
  projectId: z.uuid(), clusterServiceAccountId: z.uuid(), subnetId: z.uuid(), zoneId: z.uuid(),
  controlPlaneFlavorId: z.uuid(), workerFlavorId: z.uuid(),
  version: z.string().regex(/^v1\.\d{2}\.\d{1,3}$/),
  workerCount: z.number().int().min(1).max(3).default(1),
  workerDiskGiB: z.number().int().min(30).max(100).default(40),
  volumeGiB: z.number().int().min(10).max(100).default(10),
  testHours: z.number().int().min(1).max(4).optional(),
  testBudgetRub: z.number().int().min(1).max(1500).default(1500),
});
export type KubernetesConfig = z.infer<typeof KubernetesConfigSchema>;
const flavorSchema = z.object({ flavorId: z.uuid(), cpu: z.number().int().positive(), ram: z.number().int().positive(),
  oversubscription: z.enum(["1:1", "1:3", "1:10"]), gpu: z.literal(0), infraType: z.literal("general"),
  purpose: z.enum(["FLAVOR_PURPOSE_CONTROLPLANE", "FLAVOR_PURPOSE_DATAPLANE"]),
  availabilityZones: z.array(z.object({ zoneId: z.uuid(), flavorZoneState: z.string() })) });
export type KubernetesFlavor = z.infer<typeof flavorSchema>;
const clusterSchema = z.object({ id: z.uuid(), name: z.string(), projectId: z.uuid(), status: z.string(),
  networkConfiguration: z.object({ cpEndpoints: z.array(z.object({ network: z.string(), address: z.string() })).default([]) }).optional() });
export type ManagedCluster = z.infer<typeof clusterSchema>;

/** Fixed v3 provider API. Every mutation is scoped to a unique journaled job name. */
export class ManagedKubernetes {
  private readonly api: InfrastructureApi;
  constructor(private readonly config: CloudruConfig, private readonly request: typeof fetch = fetch) {
    this.api = new InfrastructureApi(config, "mk8s", request);
  }
  async preflight(input: KubernetesConfig, signal: AbortSignal) {
    const owner = KubernetesConfigSchema.parse(input);
    if (owner.projectId !== this.config.projectId) throw new Error("Проект Kubernetes не совпадает с проектом агента.");
    const catalog = z.object({ flavors: z.array(z.unknown()), channels: z.array(z.object({ channel: z.string(), availableVersions: z.array(z.string()) })) })
      .parse(await this.api.call("GET", `/v3/productConfiguration?projectId=${owner.projectId}`, signal));
    const select = (id: string, purpose: KubernetesFlavor["purpose"]) => {
      const candidate = catalog.flavors.find(value => {
        const parsed = flavorSchema.safeParse(value);
        return parsed.success && parsed.data.flavorId === id && parsed.data.purpose === purpose;
      });
      const flavor = flavorSchema.parse(candidate);
      if (!flavor.availabilityZones.some(zone => zone.zoneId === owner.zoneId && zone.flavorZoneState === "FLAVOR_ZONE_STATE_AVAILABLE"))
        throw new Error("Выбранная конфигурация Kubernetes недоступна в зоне.");
      return flavor;
    };
    if (!catalog.channels.some(channel => channel.channel === "RELEASE_CHANNEL_STABLE" && channel.availableVersions.includes(owner.version)))
      throw new Error("Выбранная версия Kubernetes отсутствует в стабильном канале.");
    const subnet = z.object({ id: z.uuid(), project: z.object({ id: z.uuid() }), availability_zone: z.object({ id: z.uuid() }) })
      .parse(await new InfrastructureApi(this.config, "compute", this.request).call("GET", `/api/v1/subnets/${owner.subnetId}`, signal));
    if (subnet.id !== owner.subnetId || subnet.project.id !== owner.projectId || subnet.availability_zone.id !== owner.zoneId)
      throw new Error("Подсеть Kubernetes не принадлежит выбранным проекту и зоне.");
    return { master: select(owner.controlPlaneFlavorId, "FLAVOR_PURPOSE_CONTROLPLANE"), worker: select(owner.workerFlavorId, "FLAVOR_PURPOSE_DATAPLANE") };
  }
  async clusters(signal: AbortSignal): Promise<ManagedCluster[]> {
    const result: ManagedCluster[] = [];
    let token = "";
    const seen = new Set<string>();
    do {
      const query = new URLSearchParams({ projectId: this.config.projectId, pageSize: "100" });
      if (token) query.set("pageToken", token);
      const page = z.object({ clusters: z.array(clusterSchema).default([]), nextPageToken: z.string().default("") })
        .parse(await this.api.call("GET", `/v3/clusters?${query}`, signal));
      result.push(...page.clusters);
      token = page.nextPageToken;
      if (token && seen.has(token)) throw new Error("API повторяет страницу кластеров.");
      seen.add(token);
      if (result.length > 10000) throw new Error("Слишком много кластеров для безопасной проверки владения.");
    } while (token);
    return result;
  }
  async ownedCluster(jobId: string, signal: AbortSignal): Promise<ManagedCluster | undefined> {
    z.uuid().parse(jobId);
    const matches = (await this.clusters(signal)).filter(cluster => cluster.name === `agent-${jobId}` && cluster.projectId === this.config.projectId);
    if (matches.length > 1) throw new Error("Найдено несколько кластеров с именем задания. Нужна проверка владельца.");
    return matches[0];
  }
  async create(jobId: string, owner: KubernetesConfig, signal: AbortSignal): Promise<{ resourceId: string; id?: string }> {
    z.uuid().parse(jobId);
    owner = KubernetesConfigSchema.parse(owner);
    if (owner.projectId !== this.config.projectId) throw new Error("Проект кластера не совпадает с проектом агента.");
    const payload = {
      name: `agent-${jobId}`, projectId: this.config.projectId,
      controlPlaneConfiguration: { zones: [owner.zoneId], version: owner.version, sizingConfiguration: { masterCount: 1, flavorId: owner.controlPlaneFlavorId } },
      networkConfiguration: { privateVipSubnetId: owner.subnetId, kubeApiInternet: true, magicRouterAnnouncement: false,
        networkPlugin: { calico: { enabled: true } } },
      releaseChannel: "RELEASE_CHANNEL_STABLE",
      identityConfiguration: { clusterSaId: owner.clusterServiceAccountId },
      bootstrapManagedAddons: { persistentDiskCsiDriver: { enabled: true }, coredns: { enabled: true }, kubeProxy: { enabled: true } },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const operation = await this.api.call("POST", "/v3/clusters", signal, payload);
        return z.object({ resourceId: z.uuid(), id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).parse(operation);
      } catch (error) {
        // Cloud.ru requires unique cluster names. Reconcile by the same journaled name
        // before retrying an explicit transient server failure with the identical payload.
        const existing = await this.ownedCluster(jobId, signal);
        if (existing && existing.status !== "OBJECT_STATUS_DELETED") return { resourceId: existing.id };
        if (attempt || !(error instanceof Error) || !/HTTP 50[0234]\./.test(error.message)) throw error;
        await delay(2000, undefined, { signal });
      }
    }
    throw new Error("Результат создания кластера требует проверки.");
  }
  async operationFinished(id: string, signal: AbortSignal): Promise<boolean> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Некорректный идентификатор операции Kubernetes.");
    const operation = z.object({ done: z.boolean().default(false) }).parse(await this.api.call("GET", `/v3/operations/${id}`, signal));
    return operation.done;
  }
  async waitReady(jobId: string, signal: AbortSignal, progress: (message: string) => void, operationId?: string): Promise<ManagedCluster> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const cluster = await this.ownedCluster(jobId, signal);
      if (cluster?.status === "OBJECT_STATUS_RUNNING") return cluster;
      if (cluster && ["OBJECT_STATUS_ERROR", "OBJECT_STATUS_DELETED"].includes(cluster.status)) {
        let code: number | undefined;
        if (operationId && /^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) {
          try {
            const operation = z.object({ error: z.object({ code: z.number().int() }).optional() })
              .parse(await this.api.call("GET", `/v3/operations/${operationId}`, signal));
            code = operation.error?.code;
          } catch { signal.throwIfAborted(); }
        }
        const reference = operationId ? ` Операция ${operationId}${code === undefined ? "" : `, код ${code}`}.` : "";
        throw new Error(`Cloud.ru не смог запустить кластер.${reference} Сохраните номер операции для поддержки Cloud.ru. Диагностика доступна в истории задания и консоли.`);
      }
      if (attempt % 3 === 0) progress("Ожидаем готовности облачного кластера");
      await delay(10000, undefined, { signal });
    }
    throw new Error("Кластер не стал готов за 20 минут.");
  }
  async createWorkers(cluster: ManagedCluster, owner: KubernetesConfig, signal: AbortSignal): Promise<void> {
    const result = z.object({ nodePools: z.array(z.object({ name: z.string(), clusterId: z.uuid(), status: z.string(),
      scalePolicy: z.object({ fixedScale: z.object({ count: z.number() }).optional() }),
      machineConfiguration: z.object({ flavor: z.object({ flavorId: z.uuid() }), disk: z.object({ typeName: z.string(), size: z.number() }) }),
      networkConfiguration: z.object({ nodesSubnetId: z.uuid() }) })).default([]), nextPageToken: z.string().default("") })
      .parse(await this.api.call("GET", `/v3/nodePools?clusterId=${cluster.id}&pageSize=100`, signal));
    if (result.nextPageToken) throw new Error("Нужно проверить все группы узлов перед продолжением задания.");
    const pools = result.nodePools.filter(pool => pool.status !== "OBJECT_STATUS_DELETED");
    if (pools.length) {
      const pool = pools[0]!;
      if (pools.length !== 1 || pool.name !== "application" || pool.clusterId !== cluster.id || pool.machineConfiguration.flavor.flavorId !== owner.workerFlavorId ||
        pool.machineConfiguration.disk.size !== owner.workerDiskGiB || pool.machineConfiguration.disk.typeName !== "SSD" ||
        pool.scalePolicy.fixedScale?.count !== owner.workerCount || pool.networkConfiguration.nodesSubnetId !== owner.subnetId)
        throw new Error("Существующая группа узлов отличается от согласованного плана.");
      return;
    }
    await this.api.call("POST", "/v3/nodePools", signal, {
      clusterId: cluster.id, name: "application", scalePolicy: { fixedScale: { count: owner.workerCount } },
      machineConfiguration: { flavorId: owner.workerFlavorId, disk: { typeName: "SSD", size: owner.workerDiskGiB } },
      networkConfiguration: { nodesSubnetId: owner.subnetId },
      updateConfiguration: { strategy: "NODE_POOL_UPDATE_STRATEGY_ROLLING_UPDATE" },
    });
  }
  async kubeConfig(cluster: ManagedCluster, signal: AbortSignal): Promise<string> {
    const result = z.object({ config: z.string().max(256000) }).parse(await this.api.call("POST", `/v3/clusters/${cluster.id}:getKubeConfig`, signal,
      { clusterId: cluster.id, network: "NETWORK_TYPE_PUBLIC" }));
    return Buffer.from(result.config, "base64").toString("utf8");
  }
  async remove(jobId: string, signal: AbortSignal, progress: (message: string) => void = () => {}, expectedId?: string): Promise<void> {
    const cluster = await this.ownedCluster(jobId, signal);
    if (!cluster || cluster.status === "OBJECT_STATUS_DELETED") return;
    if (expectedId && cluster.id !== expectedId) throw new Error("Идентификатор удаляемого кластера не совпадает с журналом.");
    if (cluster.status !== "OBJECT_STATUS_DELETING") await this.api.call("DELETE", `/v3/clusters/${cluster.id}`, signal, undefined, true);
    for (let attempt = 0; attempt < 120; attempt++) {
      const found = await this.ownedCluster(jobId, signal);
      if (found && found.id !== cluster.id) throw new Error("Вместо удаляемого кластера найден другой ресурс с тем же именем.");
      if (!found || found.status === "OBJECT_STATUS_DELETED") return;
      if (attempt % 3 === 0) progress("Ожидаем удаления тестового кластера");
      await delay(10000, undefined, { signal });
    }
    throw new Error("Удаление кластера ещё не подтверждено. Повторите deploy-cleanup.");
  }
}
