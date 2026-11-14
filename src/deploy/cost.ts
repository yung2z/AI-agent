import { assertCurrentCatalog, chargeKopecks, type PriceCatalog } from "../cloudru/pricing.js";
import { RESOURCE_PROFILES, deploymentSettings, type DeploymentSettings } from "./settings.js";
import type { LlmTariff } from "../llm/pricing.js";
export interface LlmCostSummary { requests: number; reservedKopecks: number | null; tariff: LlmTariff | null }

export function estimateDeployment(input: DeploymentSettings, catalogInput: PriceCatalog, imageBytes: number, now = Date.now(), llmUsage: LlmCostSummary = { requests: 0, reservedKopecks: 0, tariff: null }) {
  const settings = deploymentSettings(input), catalog = assertCurrentCatalog(catalogInput, now);
  const periodHours = settings.budget?.periodHours ?? 744;
  if (!Number.isSafeInteger(imageBytes) || imageBytes < 0 || imageBytes > 512 * 1024 * 1024) throw new Error("Недопустимый размер образа для сметы.");
  const llmRequests = llmUsage.requests;
  if (!Number.isSafeInteger(llmRequests) || llmRequests < 0 || llmRequests > 6) throw new Error("Недопустимый счётчик обращений к модели.");
  if (llmUsage.reservedKopecks !== null && (!Number.isSafeInteger(llmUsage.reservedKopecks) || llmUsage.reservedKopecks < 0 || llmUsage.reservedKopecks > 1_000_000)) throw new Error("Недопустимая стоимость LLM.");
  const resources = RESOURCE_PROFILES[settings.profile];
  const cpuMilli = BigInt(Math.round(Number(resources.cpu) * 1000));
  const memoryMiB = BigInt(settings.profile === "small" ? 512 : 2048);
  const scenario = (hours: number, storageHours = periodHours) => {
    const cpu = chargeKopecks(catalog.cpu.nanoRubles, cpuMilli * BigInt(hours), 1000n);
    const memory = chargeKopecks(catalog.memory.nanoRubles, memoryMiB * BigInt(hours), 1024n);
    // Use premium price as a conservative bound until registry tier is queried explicitly.
    const storage = chargeKopecks(catalog.registryPremium.nanoRubles, BigInt(imageBytes) * BigInt(storageHours), 1024n ** 3n);
    return { activeInstanceHours: hours, cpuKopecks: cpu, memoryKopecks: memory, registryStorageKopecks: storage,
      totalKopecks: cpu + memory + storage };
  };
  return { currency: "RUB" as const, scope: "cpu-memory-registry-storage" as const, complete: false as const, imageBytes, llmUsage,
    periodHours, ...(settings.budget ? { budget: settings.budget } : {}), monthlyContinuous: scenario(744, 744),
    oneTime: { cloudBuildKopecks: 0, cloudBuildReason: "Сборка локальная; сборочная VM в Cloud.ru не создаётся.",
      registryInitialPullKopecks: chargeKopecks(catalog.registryEgress.nanoRubles, BigInt(imageBytes), 1024n ** 3n),
      llmKopecks: llmUsage.reservedKopecks, llmStatus: llmRequests === 0 ? "not-used" : llmUsage.tariff?.mode ?? "price-not-confirmed" },
    calculatedAt: new Date(now).toISOString(), catalog,
    scenarios: { demo: scenario(settings.keepWarm ? periodHours : Math.min(24, periodHours)), regular: scenario(settings.keepWarm ? periodHours : Math.min(240, periodHours)), continuous: scenario(periodHours) },
    assumptions: [`Один экземпляр, расчётный период ${periodHours} ч. Часы работы — сценарии, а не прогноз по RPS.`,
      "Срок используется для сметы. Оплата продолжается, пока облачные ресурсы активны.",
      "Free tier, бонусы и индивидуальные скидки не вычитаются: доступный остаток не подтверждён.",
      "Хранение образа оценено по премиальному тарифу; размер — верхняя граница Docker-архива.",
      "Сборка выполняется локально: вычислительные ресурсы Cloud.ru для сборки не создаются."],
    unpriced: ["Дополнительные скачивания образа: ставка исходящего трафика известна, но их количество и кеширование платформы не определены.",
      ...(llmUsage.reservedKopecks === null ? ["Цена LLM не подтверждена; денежный запрос не должен допускаться политикой."] : []),
      "Внешние БД, хранилища и прочие сервисы не создаются этим планом и не включены в расчёт."],
  };
}
export type DeploymentEstimate = ReturnType<typeof estimateDeployment>;
