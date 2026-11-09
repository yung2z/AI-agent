import { createHash } from "node:crypto";
import { z } from "zod";
import { readLimitedBody } from "../security/boundaries.js";

export const PRICE_SOURCES = {
  containers: "https://cloud.ru/documents/tariffs/evolution/container-apps",
  registry: "https://cloud.ru/documents/tariffs/evolution/artifact-registry",
} as const;
const RateSchema = z.strictObject({ nanoRubles: z.string().regex(/^[1-9]\d{0,14}$/), unit: z.enum(["vCPU-hour", "GiB-hour", "GiB-transfer"]),
  source: z.enum([PRICE_SOURCES.containers, PRICE_SOURCES.registry]), version: z.string().regex(/^\d{6}$/),
  effectiveAt: z.iso.date(), checkedAt: z.iso.datetime(), sourceHash: z.string().regex(/^[a-f0-9]{64}$/) });
export const PriceCatalogSchema = z.strictObject({ currency: z.literal("RUB"), tax: z.literal("published-price-with-VAT-if-applicable"),
  cpu: RateSchema, memory: RateSchema, registryBasic: RateSchema, registryPremium: RateSchema, registryEgress: RateSchema });
export type PriceCatalog = z.infer<typeof PriceCatalogSchema>;

function numberNano(value: string): bigint {
  if (!/^\d+(?:,\d{1,9})?$/.test(value)) throw new Error("Недопустимая ставка тарифа.");
  const [whole, decimals = ""] = value.split(",");
  return BigInt(whole!) * 1_000_000_000n + BigInt(decimals.padEnd(9, "0"));
}
function plain(value: string): string { return value.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;|\u00a0/g, " ").replace(/\s+/g, " ").trim(); }

/** Fixed official sources only. HTML is parsed as data, never executed or sent to a model. */
export function parseTariff(html: string, source: typeof PRICE_SOURCES[keyof typeof PRICE_SOURCES], checkedAt: string) {
  const content = plain(html);
  const version = content.match(/Версия\s+(\d{6})\b/)?.[1];
  const date = content.match(/Вступление в силу:\s+(\d{1,2})\s+([а-я]+)\s+(\d{4})/);
  const months = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  const month = date ? months.indexOf(date[2]!) + 1 : 0;
  if (!version || !date || !month || !/Цена с НДС/.test(content)) throw new Error("Не удалось проверить редакцию официальных тарифов.");
  const effectiveAt = `${date[3]}-${String(month).padStart(2, "0")}-${date[1]!.padStart(2, "0")}`;
  const rows = html.split(/<div(?=[^>]*role="row")/).slice(1).map((row) =>
    [...row.matchAll(/<div(?=[^>]*role="cell")[^>]*>([\s\S]*?)<\/div>/g)].map((cell) => plain(cell[1]!)));
  const rate = (name: string, unit: "vCPU-hour" | "GiB-hour" | "GiB-transfer") => {
    const matches = rows.filter((row) => row[1] === name);
    if (matches.length !== 1) throw new Error("Структура тарифов изменилась: нужна проверка источника.");
    const row = matches[0]!;
    if (row[3] !== (unit === "GiB-transfer" ? "месяц" : "час") || row[2] !== (unit === "vCPU-hour" ? "шт." : "ГБ")) throw new Error("Единицы тарифа изменились.");
    const gross = numberNano(row[4]!), net = numberNano(row[5]!), vat = numberNano(row[6]!);
    if (gross !== net + vat || gross <= 0n) throw new Error("Не сходятся цена и НДС тарифа.");
    return RateSchema.parse({ nanoRubles: String(gross), unit, source, version, effectiveAt, checkedAt,
      sourceHash: createHash("sha256").update(html).digest("hex") });
  };
  return source === PRICE_SOURCES.containers ? {
    cpu: rate("Бессерверные вычисления, использование vCPU за 1 vCPU x час от 25 шт.", "vCPU-hour"),
    memory: rate("Бессерверные вычисления, использование RAM за 1 ГБ x час от 50 ГБ", "GiB-hour"),
  } : {
    registryBasic: rate("Реестр контейнеров Хранение данных", "GiB-hour"),
    registryPremium: rate("Хранилище контейнеров Премиумный реестр", "GiB-hour"),
    registryEgress: rate("Реестр контейнеров Исходящий трафик от 100 ГБ", "GiB-transfer"),
  };
}
export async function fetchPriceCatalog(signal: AbortSignal): Promise<PriceCatalog> {
  const checkedAt = new Date().toISOString();
  const fetchSource = async (source: typeof PRICE_SOURCES[keyof typeof PRICE_SOURCES]) => {
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    if (!response.ok) { await response.body?.cancel(); throw new Error("Официальные тарифы временно недоступны."); }
    return parseTariff(await readLimitedBody(response), source, checkedAt);
  };
  const [containers, registry] = await Promise.all([fetchSource(PRICE_SOURCES.containers), fetchSource(PRICE_SOURCES.registry)]);
  return PriceCatalogSchema.parse({ currency: "RUB", tax: "published-price-with-VAT-if-applicable", ...containers, ...registry });
}
export function assertCurrentCatalog(input: unknown, now = Date.now()): PriceCatalog {
  const catalog = PriceCatalogSchema.parse(input);
  for (const rate of [catalog.cpu, catalog.memory, catalog.registryBasic, catalog.registryPremium, catalog.registryEgress]) {
    const age = now - Date.parse(rate.checkedAt);
    if (age < -60_000 || age > 24 * 60 * 60_000 || Date.parse(rate.effectiveAt) > now) throw new Error("Для сметы нужны актуальные действующие тарифы.");
  }
  if (catalog.cpu.unit !== "vCPU-hour" || [catalog.memory, catalog.registryBasic, catalog.registryPremium].some((r) => r.unit !== "GiB-hour")) throw new Error("Несовместимые единицы тарифов.");
  if (catalog.registryEgress.unit !== "GiB-transfer") throw new Error("Несовместимая единица исходящего трафика.");
  return catalog;
}
export function priceScheduleKey(input: PriceCatalog): string {
  const catalog = assertCurrentCatalog(input);
  return createHash("sha256").update(JSON.stringify([catalog.currency, catalog.tax,
    ...[catalog.cpu, catalog.memory, catalog.registryBasic, catalog.registryPremium, catalog.registryEgress].map(({ nanoRubles, unit, source, version, effectiveAt }) => ({ nanoRubles, unit, source, version, effectiveAt }))])).digest("hex");
}

/** Integer arithmetic; round each charge upwards to kopecks. No free-tier assumptions. */
export function chargeKopecks(rateNano: string, numerator: bigint, denominator: bigint): number {
  if (numerator < 0n || denominator <= 0n) throw new Error("Недопустимый объём потребления.");
  const divisor = denominator * 10_000_000n;
  const result = (BigInt(rateNano) * numerator + divisor - 1n) / divisor;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Сумма превышает допустимый диапазон.");
  return Number(result);
}
