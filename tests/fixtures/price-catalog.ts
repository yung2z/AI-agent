import { PriceCatalogSchema, PRICE_SOURCES } from "../../src/cloudru/pricing.js";
export function priceCatalog() {
  const rate = (nanoRubles: string, unit: string, source: string) => ({ nanoRubles, unit, source, version: "260918", effectiveAt: "2026-09-28", checkedAt: new Date().toISOString(), sourceHash: "a".repeat(64) });
  return PriceCatalogSchema.parse({ currency: "RUB", tax: "published-price-with-VAT-if-applicable",
    cpu: rate("1891000000", "vCPU-hour", PRICE_SOURCES.containers), memory: rate("1256966000", "GiB-hour", PRICE_SOURCES.containers),
    registryBasic: rate("2680710", "GiB-hour", PRICE_SOURCES.registry), registryPremium: rate("8042120", "GiB-hour", PRICE_SOURCES.registry), registryEgress: rate("1399950000", "GiB-transfer", PRICE_SOURCES.registry) });
}
