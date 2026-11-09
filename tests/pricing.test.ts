import { expect, it } from "vitest";
import { assertCurrentCatalog, chargeKopecks, parseTariff, PRICE_SOURCES } from "../src/cloudru/pricing.js";
import { priceCatalog } from "./fixtures/price-catalog.js";
import { estimateDeployment } from "../src/deploy/cost.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { authorizeDeployment, DeploymentPolicySchema } from "../src/security/deployment-policy.js";

const config = { projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru", keyId: "id", keySecret: "unused" };
const policy = () => DeploymentPolicySchema.parse({ allowedProjectIds: [config.projectId], allowedRegistries: [config.registry] });

it("computes published rates with integer arithmetic, rounds conservatively, never assumes free tier", () => {
  expect(chargeKopecks("1891000000", 1n, 1n)).toBe(190);
  expect(chargeKopecks("1891000000", 744n, 1n)).toBe(140691);
  const quote = estimateDeployment(deploymentSettings(), priceCatalog(), 512 * 1024 * 1024);
  expect(quote.scenarios.continuous).toEqual({ activeInstanceHours: 744, cpuKopecks: 28139, memoryKopecks: 46760, registryStorageKopecks: 300, totalKopecks: 75199 });
  expect(quote.unpriced.length).toBeGreaterThan(0);
  expect(quote.oneTime.registryInitialPullKopecks).toBe(70);
  expect(estimateDeployment(deploymentSettings(), priceCatalog(), 0, Date.now(), { requests: 1, reservedKopecks: null, tariff: null }).oneTime.llmKopecks).toBeNull();
  expect(quote.scenarios.demo.activeInstanceHours).toBe(24);
  const warm = estimateDeployment(deploymentSettings({ keepWarm: true }), priceCatalog(), 0);
  expect(warm.scenarios.demo).toEqual(warm.scenarios.continuous);
});

it("rejects stale, future and zero prices instead of turning missing prices into free deployment", () => {
  const catalog = priceCatalog();
  expect(() => assertCurrentCatalog({ ...catalog, cpu: { ...catalog.cpu, nanoRubles: "0" } })).toThrow();
  expect(() => assertCurrentCatalog(catalog, Date.now() + 25 * 3600_000)).toThrow("актуальные");
  expect(() => assertCurrentCatalog({ ...catalog, cpu: { ...catalog.cpu, effectiveAt: "2099-01-01" } })).toThrow();
});

it("matches exact service rows, excluding Jobs/partner rates, and checks VAT and units", () => {
  const row = (name: string, unit: string, gross: string, net: string, vat: string) => '<div role="row">' + ["1.", name, unit, "час", gross, net, vat].map((value) => `<div role="cell">${value}</div>`).join("") + "</div>";
  const html = '<p>Версия 260918</p><p>Вступление в силу: 28 сентября 2026 г.</p><p>Цена с НДС</p>'
    + row("Бессерверные вычисления, использование vCPU за 1 vCPU x час от 25 шт.", "шт.", "1,891", "1,55", "0,341")
    + row("Бессерверные вычисления, использование RAM за 1 ГБ x час от 50 ГБ", "ГБ", "1,256966", "1,0303", "0,226666")
    + row("Бессерверные вычисления, использование vCPU за 1 vCPU x час (Jobs) от 5 шт.", "шт.", "0,01", "0,01", "0");
  const parsed = parseTariff(html, PRICE_SOURCES.containers, new Date().toISOString());
  expect(parsed.cpu?.nanoRubles).toBe("1891000000"); expect(parsed.cpu?.effectiveAt).toBe("2026-09-28");
  expect(() => parseTariff(html.replace("0,341", "0,340"), PRICE_SOURCES.containers, new Date().toISOString())).toThrow("НДС");
  expect(() => parseTariff(html.replace("от 25 шт.", "от 100 шт."), PRICE_SOURCES.containers, new Date().toISOString())).toThrow("Структура");
});

it("enforces owner budget/project/profile independently of model preferences or claims of free resources", () => {
  const settings = deploymentSettings(), catalog = priceCatalog(), quote = estimateDeployment(settings, catalog, 512 * 1024 * 1024);
  expect(authorizeDeployment(policy(), config, settings, quote, catalog)).toMatch(/^[a-f0-9]{64}$/);
  expect(() => DeploymentPolicySchema.parse({ ...policy(), free: true })).toThrow();
  expect(() => deploymentSettings({ budgetRub: 0 })).toThrow();
  expect(() => authorizeDeployment(policy(), { ...config, registry: "other.cr.cloud.ru" }, settings, quote, catalog)).toThrow("проект");
  expect(() => authorizeDeployment(policy(), config, deploymentSettings({ profile: "standard" }), estimateDeployment(deploymentSettings({ profile: "standard" }), catalog, 512 * 1024 * 1024), catalog)).toThrow("лимит");
  expect(() => authorizeDeployment({ ...policy(), allowedProfiles: ["standard"] }, config, settings, quote, catalog)).toThrow("профиль");
  const forged = structuredClone(quote); forged.scenarios.continuous.totalKopecks = 0;
  expect(() => authorizeDeployment(policy(), config, settings, forged, catalog)).toThrow("Смета");
});
