import { expect, it, vi } from "vitest";
import { applyIntent, intentIssue, IntentProposalSchema, negotiateDeployment, normalizeIntentProposal, type DeploymentIntentEvidence } from "../src/deploy/deployment-intent.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { planningInput } from "./fixtures/planning-input.js";

const evidence: DeploymentIntentEvidence = {
  analysis: { ...JSON.parse(planningInput).analysis, isStaticFrontend: true, limitations: [] },
  compose: false, dependencies: { postgres: { level: "none", sources: [] }, multiService: { explicit: false, sources: [] } },
  notes: [], files: [], availableTargets: ["s3", "container-apps", "vm"],
};
const budget = { amountRub: 500, periodHours: 336 };
function proposal(changes = {}) {
  return IntentProposalSchema.parse({ explanation: "Предлагаю разместить статический сайт в S3.", question: null,
    target: "s3", kind: "frontend", budget, port: 8080, healthPath: "/", staticDirectory: "dist",
    keepWarm: false, purpose: "test", expectedRps: null, database: "none", botMode: null, ...changes });
}

it("offers a recommendation for empty input and accepts it without another budget question", async () => {
  const propose = vi.fn().mockResolvedValue(proposal());
  const ask = vi.fn().mockResolvedValue("");
  const result = await negotiateDeployment(evidence, "", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(propose.mock.calls[0]![1]).toEqual([]);
  expect(result).toMatchObject({ target: "s3", settings: { kind: "frontend", staticHosting: "s3", budget } });
  expect(ask).toHaveBeenCalledOnce();
});

it("retains the discussion, clarifies spending and then applies a change to VM and a custom port", async () => {
  const propose = vi.fn().mockResolvedValueOnce(proposal({ budget: null, question: "Какой бюджет на две недели?" }))
    .mockResolvedValueOnce(proposal()).mockResolvedValueOnce(proposal({ target: "vm", port: 9090, explanation: "Отдельная VM с контейнером сайта." }));
  const ask = vi.fn().mockResolvedValueOnce("Пятьсот рублей")
    .mockResolvedValueOnce("Тогда на виртуалке, порт 9090").mockResolvedValueOnce("");
  const result = await negotiateDeployment(evidence, "Хочу сайт на две недели", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(propose.mock.calls[1]![1]).toContain("Вопрос агента: Какой бюджет на две недели?");
  expect(propose.mock.calls[2]![2].budget).toEqual(budget);
  expect(result).toMatchObject({ target: "vm", settings: { compute: "vm", staticHosting: "container", port: 9090, budget } });
});

it("asks for a compatible deployment when S3 is requested for a server", async () => {
  const server = { ...evidence, analysis: { ...evidence.analysis!, isStaticFrontend: false }, availableTargets: ["container-apps", "vm"] as const };
  const propose = vi.fn().mockResolvedValueOnce(proposal())
    .mockResolvedValueOnce(proposal({ target: "container-apps", kind: "backend" }));
  const ask = vi.fn().mockResolvedValueOnce("Тогда контейнер").mockResolvedValueOnce("");
  const result = await negotiateDeployment({ ...server, availableTargets: [...server.availableTargets] }, "На S3", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(result.target).toBe("container-apps");
  expect(ask.mock.calls[0]![0]).toContain("доступное размещение");
});

it("supports Compose on Kubernetes and explains the current Compose-on-VM limitation", () => {
  const compose = { ...evidence, compose: true, availableTargets: ["vm", "managed-kubernetes"] as const };
  expect(intentIssue(proposal({ target: "vm" }), { ...compose, availableTargets: [...compose.availableTargets] })).toContain("Compose на VM");
  expect(intentIssue(proposal({ target: "managed-kubernetes", kind: "backend" }), { ...compose, availableTargets: [...compose.availableTargets] })).toBeUndefined();
});

it("keeps private runtime values out of the conversation and prevents acceptance of an incomplete plan", async () => {
  const propose = vi.fn().mockResolvedValueOnce(proposal({ budget: null })).mockResolvedValueOnce(proposal());
  const ask = vi.fn().mockResolvedValueOnce("500 рублей на две недели").mockResolvedValueOnce("");
  await negotiateDeployment(evidence, "", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toContain("бюджет");
  await expect(negotiateDeployment(evidence, "BOT_TOKEN=123456:abcdefghijklmnopqrstuv", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000))).rejects.toThrow("Секрет");
});

it("maps explicit database selection and defaults old settings to container placement", () => {
  expect(deploymentSettings({}).compute).toBe("container");
  const settings = applyIntent(proposal({ target: "vm", kind: "backend", database: "existing" }), deploymentSettings());
  expect(settings.database).toEqual({ mode: "existing", connectionVariable: "DATABASE_URL" });
  expect(settings.compute).toBe("vm");
  expect(() => deploymentSettings({ compute: "vm", staticHosting: "s3" })).toThrow();
});

it("honors cancellation before making a model request", async () => {
  const controller = new AbortController(); controller.abort();
  const propose = vi.fn();
  await expect(negotiateDeployment(evidence, "", deploymentSettings(), { propose, ask: vi.fn(), present: vi.fn() }, controller.signal)).rejects.toThrow();
  expect(propose).not.toHaveBeenCalled();
});

it("computes seventeen days locally instead of trusting model duration arithmetic", () => {
  expect(normalizeIntentProposal({ ...proposal(), budget: { amountRub: 2000, period: { unit: "day", count: 17 } } }).budget)
    .toEqual({ amountRub: 2000, periodHours: 408 });
  expect(normalizeIntentProposal({ ...proposal(), budget: { amountRub: 500, period: { unit: "week", count: 2 } } }).budget?.periodHours).toBe(336);
});

it("accepts a complete recommendation with Enter even if the model asks for confirmation", async () => {
  const propose = vi.fn().mockResolvedValue(proposal({ question: "Выбрать S3?" }));
  const ask = vi.fn().mockResolvedValue("");
  const result = await negotiateDeployment(evidence, "", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(result.settings.staticHosting).toBe("s3");
  expect(result.settings.budget).toEqual(budget);
  expect(propose).toHaveBeenCalledOnce();
});
