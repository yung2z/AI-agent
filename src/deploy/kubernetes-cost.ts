import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { KubernetesConfigSchema, type KubernetesConfig, type KubernetesFlavor, ManagedKubernetes } from "../cloudru/kubernetes.js";
import { fetchInfrastructureTariff, infrastructureLineCost, INFRASTRUCTURE_PRICE_SOURCES as sources } from "../cloudru/infrastructure-pricing.js";
import { fetchPriceCatalog, chargeKopecks } from "../cloudru/pricing.js";
import { loadCloudruConfig, type CloudruConfig } from "../cloudru/config.js";
import { loadDeploymentPolicy } from "../security/deployment-policy.js";

export async function loadKubernetesConfig(): Promise<KubernetesConfig> {
  const filename = process.env.CLOUDRU_KUBERNETES_FILE;
  if (!filename) throw new Error("Для микросервисов в облаке задайте CLOUDRU_KUBERNETES_FILE с конфигурацией кластера и ID его сервисного аккаунта.");
  if ((await stat(filename)).size > 32768) throw new Error("Конфигурация Kubernetes превышает 32 КиБ.");
  return KubernetesConfigSchema.parse(JSON.parse(await readFile(filename, "utf8")));
}

function machineRate(flavor: KubernetesFlavor, master: boolean): string {
  const guarantee = { "1:1": "100", "1:3": "30", "1:10": "10" }[flavor.oversubscription];
  if (master) return `Зональный мастер Мастер-узел ${flavor.cpu} vCPU/${flavor.ram} GB RAM с гарантированной долей vCPU ${guarantee}%`;
  const prefix = guarantee === "100" ? "Managed Kubernetes ВМ" : `Managed Kubernetes ВМ с гарантированной долей vCPU ${guarantee}%`;
  return `${prefix} ${flavor.cpu}vCPU/${flavor.ram}GB RAM`;
}

/** Prices and capacity come from provider data. Repository text and model advice never authorize spending. */
export async function prepareKubernetesDeployment(volumes: number, services: number, budget: number | undefined, signal: AbortSignal) {
  const config = loadCloudruConfig();
  const owner = await loadKubernetesConfig();
  const policy = await loadDeploymentPolicy(config);
  if (!policy.allowedProjectIds.includes(config.projectId) || !policy.allowedRegistries.includes(config.registry))
    throw new Error("Политика владельца запрещает проект или реестр Kubernetes.");
  const api = new ManagedKubernetes(config);
  const [flavors, tariff, loadBalancer, registry] = await Promise.all([
    api.preflight(owner, signal), fetchInfrastructureTariff(sources.kubernetes, signal),
    fetchInfrastructureTariff(sources.loadBalancer, signal), fetchPriceCatalog(signal),
  ]);
  const estimate = (hours: number) => {
    const lines = [
      { name: "Управление кластером", kopecks: infrastructureLineCost(tariff, machineRate(flavors.master, true), "шт.", 1, hours) },
      { name: "Рабочие узлы", kopecks: infrastructureLineCost(tariff, machineRate(flavors.worker, false), "шт.", owner.workerCount, hours) },
      { name: "Диски узлов и данных", kopecks: infrastructureLineCost(tariff, "Вычислительные ресурсы Evolution Виртуальный жесткий диск SSD SSD-NVMe", "ГБ",
        owner.workerDiskGiB * owner.workerCount + owner.volumeGiB * volumes + 10, hours) },
      { name: "Публичный адрес API", kopecks: infrastructureLineCost(tariff, "Доступ в сеть Привязка публичного IP адреса (MK8S) Привязка публичного IP адреса", "шт.", 1, hours) },
      { name: "Балансировщик с резервом 4 единицы", kopecks: infrastructureLineCost(loadBalancer, "Ресурсная единица балансировщика L4", "шт.", 4, hours) },
      { name: "Публичный адрес сайта", kopecks: infrastructureLineCost(loadBalancer, "Аренда публичного IP-адреса для балансировщика", "шт.", 1, hours) },
      { name: "Хранение образов с резервом", kopecks: chargeKopecks(registry.registryBasic.nanoRubles, BigInt(services * hours), 1n) },
      { name: "Загрузка образов узлами с резервом", kopecks: chargeKopecks(registry.registryEgress.nanoRubles, BigInt(services * owner.workerCount), 1n) },
      { name: "Тестовый трафик с резервом 1 ГБ", kopecks:
        infrastructureLineCost(loadBalancer, "Обработка балансировщиком L4 входящего трафика", "ГБ", 1, hours) +
        infrastructureLineCost(loadBalancer, "Обработка балансировщиком L4 исходящего трафика", "ГБ", 1, hours) },
    ];
    return { hours, lines, totalKopecks: lines.reduce((sum, line) => sum + line.kopecks, 0) };
  };
  const monthly = estimate(730), planned = owner.testHours ? estimate(owner.testHours) : monthly;
  const limitRub = owner.testHours ? owner.testBudgetRub : Math.min(policy.maxMonthlyInfrastructureRub, budget ?? policy.maxMonthlyInfrastructureRub);
  if (planned.totalKopecks > limitRub * 100) throw new Error(`План Kubernetes стоит примерно ${(planned.totalKopecks / 100).toFixed(2)} ₽ за ${planned.hours} ч и превышает бюджет ${limitRub} ₽.`);
  const digest = createHash("sha256").update(JSON.stringify({ owner, project: config.projectId, registry: config.registry, tariff, loadBalancer, registryPrices: registry, planned })).digest("hex");
  return { config, owner, api, monthly, planned, digest, checkedAt: Date.now(),
    assumptions: ["Один зональный мастер. Отказоустойчивость нескольких зон требует другого плана.",
      "Смета резервирует 4 единицы балансировщика и по 1 ГБ входящего и исходящего трафика в час. Фактическое потребление зависит от нагрузки.",
      "Образы оценены до 1 ГБ на компонент. Остаток бонусов и бесплатные квоты из цены не вычитаются."] };
}
export type KubernetesPreparation = Awaited<ReturnType<typeof prepareKubernetesDeployment>>;

export function sameKubernetesProject(config: CloudruConfig, projectId: string, registry: string): void {
  if (config.projectId !== projectId || config.registry !== registry) throw new Error("Для очистки нужны исходные проект и реестр Kubernetes.");
}
