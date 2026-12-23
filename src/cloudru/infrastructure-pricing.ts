import { createHash } from "node:crypto";
import { z } from "zod";
import { readLimitedBody } from "../security/boundaries.js";
import { chargeKopecks } from "./pricing.js";

export const INFRASTRUCTURE_PRICE_SOURCES = {
  compute: "https://cloud.ru/documents/tariffs/evolution/evolution-compute",
  postgres: "https://cloud.ru/documents/tariffs/evolution/managed-postgresql",
  kubernetes: "https://cloud.ru/documents/tariffs/evolution/managed-kubernetes",
  loadBalancer: "https://cloud.ru/documents/tariffs/evolution/load-balancer",
  objectStorage: "https://cloud.ru/documents/tariffs/evolution/object-storage",
} as const;
type Source = typeof INFRASTRUCTURE_PRICE_SOURCES[keyof typeof INFRASTRUCTURE_PRICE_SOURCES];
const Rate = z.strictObject({ name: z.string().min(1), nanoRubles: z.string().regex(/^\d{1,15}$/),
  unit: z.string(), period: z.string() });
const Catalog = z.strictObject({ source: z.enum(Object.values(INFRASTRUCTURE_PRICE_SOURCES)),
  version: z.string().regex(/^\d{6}$/), effectiveAt: z.iso.date(), checkedAt: z.iso.datetime(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/), rates: z.array(Rate).min(1).max(500) });
export type InfrastructureTariff = z.infer<typeof Catalog>;
function plain(value: string) { return value.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;|\u00a0/g, " ").replace(/\s+/g, " ").trim(); }
function nano(value: string) {
  value = value.replace(".", ",");
  if (!/^\d+(?:,\d{1,9})?$/.test(value)) throw new Error("Недопустимая цена инфраструктуры.");
  const [whole, fraction = ""] = value.split(",");
  return BigInt(whole!) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
}
/** Read static markup and serialized table data. Never evaluate page JavaScript. */
export function parseInfrastructureTariff(html: string, source: Source, checkedAt: string): InfrastructureTariff {
  const content = plain(html), version = content.match(/Версия\s+(\d{6})\b/)?.[1];
  const date = content.match(/Вступление в силу:\s+(\d{1,2})\s+([а-я]+)\s+(\d{4})/);
  const months = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  const month = date ? months.indexOf(date[2]!) + 1 : 0;
  if (!version || !date || !month || !/Цена с НДС/.test(content)) throw new Error("Редакция тарифа не подтверждена.");
  const rows = html.split(/<div(?=[^>]*role="row")/).slice(1).map(row =>
    [...row.matchAll(/<div(?=[^>]*role="cell")[^>]*>([\s\S]*?)<\/div>/g)].map(cell => plain(cell[1]!)));
  // Next serializes all pages of the pricing table, including rows not visible on page one.
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g)) {
    let data: string;
    try { data = JSON.parse(match[1]!) as string; } catch { continue; }
    for (const object of data.matchAll(/\{"0":"[^{}]*?"id":"\d+"\}/g)) {
      try {
        const row = JSON.parse(object[0]) as Record<string, unknown>;
        const cells = Object.keys(row).filter(key => /^\d+$/.test(key)).map(key => row[key]);
        if (cells.every(v => typeof v === "string")) rows.push(cells.map(plain));
      } catch { /* Unrelated serialized data is not a tariff row. */ }
    }
  }
  const rates = new Map<string, z.infer<typeof Rate>>();
  for (let row of rows) {
    // Compact tables combine the unit and billing period and omit the row number.
    if (row.length === 5 && content.includes("Единица / Период тарификации")) {
      const parts = row[1]!.split(/\s+\/\s+/);
      if (parts.length !== 2) continue;
      const name = row[0]!.replace(/^Объектное хранилище Стандартное операции GET от 1000 тыс\. шт$/, "Объектное хранилище Стандартное операции GET от 1 млн. шт");
      row = ["1.", name, ...parts, ...row.slice(2)];
    }
    if (row.length !== 7 || !/^\d+\.$/.test(row[0]!)) continue;
    const gross = nano(row[4]!), net = nano(row[5]!), vat = nano(row[6]!);
    if (gross !== net + vat) throw new Error("Не сходятся цена и НДС инфраструктуры.");
    const rate = { name: row[1]!, nanoRubles: String(gross), unit: row[2]!, period: row[3]! };
    if (rates.has(rate.name) && JSON.stringify(rates.get(rate.name)) !== JSON.stringify(rate)) throw new Error("Неоднозначный тариф инфраструктуры.");
    rates.set(rate.name, rate);
  }
  if (!rates.size) throw new Error("Не удалось прочитать ставки Cloud.ru. Публикация остановлена до проверки тарифа.");
  return Catalog.parse({ source, version, effectiveAt: `${date[3]}-${String(month).padStart(2,"0")}-${date[1]!.padStart(2,"0")}`,
    checkedAt, sourceHash: createHash("sha256").update(html).digest("hex"), rates: [...rates.values()] });
}
export function assertInfrastructureTariff(input: unknown, now = Date.now()): InfrastructureTariff {
  const catalog = Catalog.parse(input), age = now - Date.parse(catalog.checkedAt);
  if (age < -60_000 || age > 86_400_000 || Date.parse(catalog.effectiveAt) > now) throw new Error("Нужны актуальные действующие тарифы инфраструктуры.");
  if (new Set(catalog.rates.map(r => r.name)).size !== catalog.rates.length) throw new Error("Неоднозначные ставки.");
  return catalog;
}
export async function fetchInfrastructureTariff(source: Source, signal: AbortSignal): Promise<InfrastructureTariff> {
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    if (!response.ok) { await response.body?.cancel(); throw new Error("Тарифы инфраструктуры недоступны."); }
    return assertInfrastructureTariff(parseInfrastructureTariff(await readLimitedBody(response), source, new Date().toISOString()));
}
export async function fetchInfrastructureTariffs(signal: AbortSignal) {
  const [compute, postgres] = await Promise.all([fetchInfrastructureTariff(INFRASTRUCTURE_PRICE_SOURCES.compute, signal), fetchInfrastructureTariff(INFRASTRUCTURE_PRICE_SOURCES.postgres, signal)]);
  return { compute, postgres };
}
export function infrastructureLineCost(catalogInput: InfrastructureTariff, name: string, unit: "шт." | "ГБ", quantity: number, hours: number): number {
  const catalog = assertInfrastructureTariff(catalogInput);
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(hours) || hours <= 0) throw new Error("Недопустимый объём инфраструктуры.");
  const rate = catalog.rates.find(r => r.name === name);
  if (!rate || rate.unit !== unit || rate.period !== "час") throw new Error(`Не подтверждён часовой тариф: ${name}`);
  return chargeKopecks(rate.nanoRubles, BigInt(quantity) * BigInt(hours), 1n);
}
