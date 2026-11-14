import { expect, it } from "vitest";
import { estimateDeployment } from "../src/deploy/cost.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { assertUserBudget } from "../src/deploy/user-budget.js";
import { priceCatalog } from "./fixtures/price-catalog.js";
import { authorizeDeployment, DeploymentPolicySchema } from "../src/security/deployment-policy.js";

it("quotes fourteen and seventeen days and charges the initial image pull only once", () => {
  const quote = (days: number) => estimateDeployment(deploymentSettings({ budget: { amountRub: 1000, periodHours: days * 24 } }), priceCatalog(), 512 * 1024 * 1024);
  const fourteen = quote(14), seventeen = quote(17);
  expect(fourteen.scenarios.continuous.activeInstanceHours).toBe(336);
  expect(seventeen.scenarios.continuous.activeInstanceHours).toBe(408);
  expect(seventeen.scenarios.continuous.totalKopecks).toBeGreaterThan(fourteen.scenarios.continuous.totalKopecks);
  expect(seventeen.oneTime.registryInitialPullKopecks).toBe(fourteen.oneTime.registryInitialPullKopecks);
  expect(seventeen.monthlyContinuous).toEqual(fourteen.monthlyContinuous);
  expect(() => assertUserBudget(seventeen)).not.toThrow();
  const tooSmall = estimateDeployment(deploymentSettings({ budget: { amountRub: 1, periodHours: 408 } }), priceCatalog(), 512 * 1024 * 1024);
  expect(() => assertUserBudget(tooSmall)).toThrow(/17 дней/);
});

it("keeps the owner's monthly ceiling even for a user asking for a short deployment", () => {
  const settings = deploymentSettings({ profile: "standard", budget: { amountRub: 1_000_000, periodHours: 1 } });
  const catalog = priceCatalog(), quote = estimateDeployment(settings, catalog, 512 * 1024 * 1024);
  const config = { projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru", keyId: "id", keySecret: "unused" };
  const policy = DeploymentPolicySchema.parse({ allowedProjectIds: [config.projectId], allowedRegistries: [config.registry], maxMonthlyInfrastructureRub: 100 });
  expect(quote.scenarios.continuous.totalKopecks).toBeLessThan(10000);
  expect(() => authorizeDeployment(policy, config, settings, quote, catalog)).toThrow(/месячный лимит/);
});
