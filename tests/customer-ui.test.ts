import { afterEach, expect, it, vi } from "vitest";
import { printDeploymentReview } from "../src/ui/deployment-plan.js";
import { rubles, table } from "../src/ui/table.js";
import { estimateDeployment } from "../src/deploy/cost.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { priceCatalog } from "./fixtures/price-catalog.js";
import { monthlyBudget, assertUserBudget } from "../src/deploy/user-budget.js";
import { projectIdentity } from "../src/deploy/project-history.js";
afterEach(() => vi.restoreAllMocks());
it("formats rubles and readable cost scenarios without exposing internal LLM accounting", () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const estimate = estimateDeployment(deploymentSettings(), priceCatalog(), 512 * 1024 * 1024);
  printDeploymentReview({ jobId: "job", projectId: "private-project-id", registry: "registry", image: "internal-image", service: "internal-service", resources: { cpu: "0.2", memory: "512Mi", minInstances: 0, maxInstances: 1 }, snapshotHash: "hash", sourceIdentity: "source", port: 8080, environmentNames: [], buildEnvironmentNames: [], estimate, planDigest: "digest", monthlyBudgetRub: 1000 });
  const text = output.mock.calls.flat().join("\n");
  expect(text).toContain("Круглосуточно"); expect(text).toContain("Ваш бюджет"); expect(text).toContain("НДС");
  expect(text).not.toMatch(/LLM|Freemium|private-project-id|internal-image|8080/);
  expect(rubles(123456)).toMatch(/1\s234,56\s₽/);
  expect(table(["A"], [["\x1b[2Jevil\n"]])).not.toContain("\x1b");
});
it("refuses invalid user budgets and does not treat a zero budget as free deployment", () => {
  for (const value of [0, -1, "free", "Infinity", 1.5]) expect(() => monthlyBudget(value)).toThrow();
  expect(monthlyBudget("1000")).toBe(1000);
  expect(() => assertUserBudget(estimateDeployment(deploymentSettings(), priceCatalog(), 512 * 1024 * 1024), 1)).toThrow();
});
it("groups different commits by repository but keeps different projects separate", () => {
  expect(projectIdentity("https://github.com/org/app").projectKey).toBe(projectIdentity("https://github.com/org/app.git").projectKey);
  expect(projectIdentity("https://github.com/org/app").projectKey).not.toBe(projectIdentity("https://github.com/org/other").projectKey);
});
