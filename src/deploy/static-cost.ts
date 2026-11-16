import { chargeKopecks } from "../cloudru/pricing.js";
import { assertInfrastructureTariff, type InfrastructureTariff } from "../cloudru/infrastructure-pricing.js";

export function estimateStaticSite(input: InfrastructureTariff, bytes: number, files: number, trafficGb: number, requests: number, storageClass: "SINGLE" | "STANDARD" = "SINGLE", previousBytes = bytes, periodHours = 744) {
  const catalog = assertInfrastructureTariff(input);
  if (!Number.isSafeInteger(periodHours) || periodHours < 1 || periodHours > 8784) throw new Error("Недопустимый срок сметы S3.");
  for (const amount of [bytes, files, requests]) {
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Недопустимый объём статического сайта.");
  }
  if (!Number.isFinite(trafficGb) || trafficGb < 0.001 || trafficGb > 100000) throw new Error("Недопустимая оценка трафика S3.");
  if (!Number.isSafeInteger(previousBytes) || previousBytes < 0) throw new Error("Недопустимый размер предыдущего сайта.");
  const cost = (name: string, unit: string, quantity: bigint, denominator: bigint) => {
    const rate = catalog.rates.find(item => item.name === name);
    if (!rate || rate.unit !== unit || rate.period !== "месяц") throw new Error("Не подтверждён тариф S3. Обновите смету.");
    return chargeKopecks(rate.nanoRubles, quantity, denominator);
  };
  const monthly = [
    { name: storageClass === "SINGLE" ? "Хранение в одной зоне" : "Хранение Standard", kopecks: cost(storageClass === "SINGLE" ? "Объектное хранилище S3 Однозонное" : "Объектное хранилище Стандартное от 15 ГБ", "ГБ", BigInt(bytes + previousBytes), 1024n ** 3n) },
    { name: "Исходящий трафик", kopecks: cost("Объектное хранилище Исходящий трафик от 10000 ГБ", "ГБ", BigInt(Math.ceil(trafficGb * 1000000)), 1000000n) },
    { name: "Запросы файлов", kopecks: cost(storageClass === "SINGLE" ? "Объектное хранилище S3 Однозонное Операции GET" : "Объектное хранилище Стандартное операции GET от 1 млн. шт", "тыс. шт", BigInt(requests), 1000n) },
  ];
  const uploadKopecks = cost(storageClass === "SINGLE" ? "Объектное хранилище S3 Однозонное Операции PUT" : "Объектное хранилище Стандартное операции PUT от 100 тыс. шт", "тыс. шт", BigInt(files + 10), 1000n);
  const period = monthly.map(line => ({ ...line, kopecks: Math.ceil(line.kopecks * periodHours / 744) }));
  return { source: catalog.source, version: catalog.version, checkedAt: catalog.checkedAt, sourceHash: catalog.sourceHash,
    bytes, previousBytes, files, trafficGb, requests, storageClass, monthly, monthlyKopecks: monthly.reduce((sum, line) => sum + line.kopecks, 0), uploadKopecks,
    periodHours, period, periodKopecks: period.reduce((sum, line) => sum + line.kopecks, 0),
    assumptions: ["Оценка по платным ставкам без вычета бесплатных объёмов и бонусов.",
      `Для хранения зарезервированы две версии сайта. В расчёте приняты ${trafficGb} ГБ трафика и ${requests} GET-запросов в месяц; фактическое использование может измениться.`] };
}
export type StaticEstimate = ReturnType<typeof estimateStaticSite>;
