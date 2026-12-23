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

it("discusses alternatives during a budget question and preserves partial requirements", async () => {
  const propose = vi.fn()
    .mockResolvedValueOnce(proposal({ budget: null, budgetDraft: { amountRub: 500, periodHours: null } }))
    .mockResolvedValueOnce(proposal({ target: "container-apps", budget: null,
      answer: "Можно разместить сайт в Container Apps через веб-сервер.", explanation: "Статика через Container Apps." }))
    .mockResolvedValueOnce(proposal({ target: null, budget, explanation: "Статика через Container Apps." }))
    .mockResolvedValueOnce(proposal({ target: null, budget: null, answer: "S3 хранит файлы, контейнер запускает веб-сервер.", explanation: "Статика через Container Apps." }));
  const ask = vi.fn().mockResolvedValueOnce("Не хочу S3, можно как-то иначе?")
    .mockResolvedValueOnce("на две недели").mockResolvedValueOnce("А чем это отличается от S3?").mockResolvedValueOnce("");
  const present = vi.fn();
  const result = await negotiateDeployment(evidence, "до 500 рублей", deploymentSettings(), { propose, ask, present }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toBe("На какой срок выделены 500 ₽?");
  expect(ask.mock.calls[1]![0]).toBe("На какой срок выделены 500 ₽?");
  expect(present.mock.calls[1]![0].answer).toContain("Container Apps");
  expect(propose.mock.calls[2]![3]).toMatchObject({ target: "container-apps", budgetDraft: { amountRub: 500, periodHours: null } });
  expect(result).toMatchObject({ target: "container-apps", settings: { staticHosting: "container", budget } });
});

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
  expect(propose.mock.calls[1]![1]).toContainEqual(expect.objectContaining({ role: "assistant", content: expect.stringContaining("бюджет") }));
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
  expect(ask.mock.calls[0]![0]).toContain("S3 раздаёт готовые файлы");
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
  const { budgetDraft, expectedRps, ...wire } = proposal();
  expect(normalizeIntentProposal({ ...wire, budget: { amountRub: 2000, period: { unit: "day", count: 17 } } }).budget)
    .toEqual({ amountRub: 2000, periodHours: 408 });
  expect(normalizeIntentProposal({ ...wire, budget: { amountRub: 500, period: { unit: "week", count: 2 } } }).budget?.periodHours).toBe(336);
});

it("preserves a budget and a technical answer without displaying an invented tariff", () => {
  const { budgetDraft, expectedRps, ...wire } = proposal();
  const result = normalizeIntentProposal({ ...wire, budget: { amountRub: 100, period: { unit: "day", count: 1 } },
    answer: "Containers can scale to zero. Keeping one running typically costs more than 100 RUB/day. Your limit remains 100 RUB." });
  expect(result.answer).toBe("Containers can scale to zero. The deployment estimate will show the cost after the build. Your limit remains 100 RUB.");
  expect(result.budget).toEqual({ amountRub: 100, periodHours: 24 });
});

it("accepts a complete recommendation with Enter even if the model asks for confirmation", async () => {
  const propose = vi.fn().mockResolvedValue(proposal({ question: "Выбрать S3?" }));
  const ask = vi.fn().mockResolvedValue("");
  const result = await negotiateDeployment(evidence, "", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(result.settings.staticHosting).toBe("s3");
  expect(result.settings.budget).toEqual(budget);
  expect(propose).toHaveBeenCalledOnce();
});

it("remembers S3 and a partial amount and asks only for the missing period", async () => {
  const propose = vi.fn().mockResolvedValueOnce(proposal({ budget: null, question: "Подтвердите трафик и GET?" }))
    .mockResolvedValueOnce(proposal({ target: null, kind: null, budget: null, budgetDraft: { amountRub: 100, periodHours: null }, question: "Укажите сумму и срок" }))
    .mockResolvedValueOnce(proposal({ target: null, kind: null, budget: null, budgetDraft: { amountRub: null, periodHours: 744 } }));
  const ask = vi.fn().mockResolvedValueOnce("s3 до 100").mockResolvedValueOnce("1 месяц").mockResolvedValueOnce("");
  const result = await negotiateDeployment(evidence, "не знаю", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toContain("бюджет");
  expect(ask.mock.calls[1]![0]).toBe("На какой срок выделены 100 ₽?");
  expect(propose.mock.calls[2]![3]).toMatchObject({ target: "s3", budgetDraft: { amountRub: 100, periodHours: null } });
  expect(result).toMatchObject({ target: "s3", settings: { staticHosting: "s3", budget: { amountRub: 100, periodHours: 744 } } });
});

it("does not call the model again for blank answers to a required question", async () => {
  const propose = vi.fn().mockResolvedValueOnce(proposal({ budget: null, budgetDraft: { amountRub: 100, periodHours: null } }))
    .mockResolvedValueOnce(proposal({ budget: { amountRub: 100, periodHours: 744 } }));
  const ask = vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce("").mockResolvedValueOnce("на месяц").mockResolvedValueOnce("");
  await negotiateDeployment(evidence, "s3 до 100", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(propose).toHaveBeenCalledTimes(2);
  expect(ask.mock.calls.slice(0, 3).map(([question]) => question)).toEqual(Array(3).fill("На какой срок выделены 100 ₽?"));
});

it("blocks a model confirmation for unsupported Compose placement and retains the chosen database", async () => {
  const compose = { ...evidence, compose: true, availableTargets: ["managed-kubernetes"] as const };
  const propose = vi.fn().mockResolvedValueOnce(proposal({ target: "container-apps", kind: "backend", database: "managed", question: "Подтверждаете Container Apps и Managed PostgreSQL?" }))
    .mockResolvedValueOnce(proposal({ target: "managed-kubernetes", kind: "backend", database: "compose" }));
  const ask = vi.fn().mockResolvedValueOnce("тогда кубер и новая база").mockResolvedValueOnce("");
  const result = await negotiateDeployment({ ...compose, availableTargets: [...compose.availableTargets] }, "контейнер апс", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toContain("требуют отдельной реализации");
  expect(ask.mock.calls[0]![0]).not.toContain("Подтверждаете");
  expect(result.target).toBe("managed-kubernetes");
  expect(result.settings.database).toBeUndefined();
});

it("does not ask RPS when the model includes an unnecessary RPS question", async () => {
  const ask = vi.fn().mockResolvedValue("");
  await negotiateDeployment(evidence, "s3", deploymentSettings(), {
    propose: async () => proposal({ question: "Подтвердите план и уточните ожидаемый RPS" }), ask, present: vi.fn(),
  }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).not.toMatch(/RPS|запросов в секунду/i);
});

it("normalizes an incomplete budget without discarding its amount", () => {
  const { budgetDraft, expectedRps, ...wire } = proposal();
  expect(normalizeIntentProposal({ ...wire, budget: { amountRub: 100, period: null } }))
    .toMatchObject({ budget: null, budgetDraft: { amountRub: 100, periodHours: null } });
});

it("recommends S3 from the analysis when the user has no preference", async () => {
  const ask = vi.fn().mockResolvedValueOnce("100 на месяц").mockResolvedValueOnce("");
  const propose = vi.fn().mockResolvedValueOnce(proposal({ target: null, budget: null }))
    .mockResolvedValueOnce(proposal({ target: null, budget: { amountRub: 100, periodHours: 744 } }));
  const result = await negotiateDeployment(evidence, "не знаю", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toContain("бюджет");
  expect(result.target).toBe("s3");
});

it.each([false, true])("only forwards a Compose port as an override when explicitly requested (%s)", async portExplicit => {
  const compose = { ...evidence, compose: true, availableTargets: ["managed-kubernetes"] as const };
  const result = await negotiateDeployment({ ...compose, availableTargets: [...compose.availableTargets] }, "кубер", deploymentSettings(), {
    propose: async () => proposal({ target: "managed-kubernetes", kind: "backend", database: "compose", port: 8000, portExplicit }),
    ask: async () => "", present: vi.fn(),
  }, AbortSignal.timeout(3000));
  expect(result.portProvided).toBe(portExplicit);
});

it("asks a genuine model clarification when user requirements conflict with supported configuration", async () => {
  const propose = vi.fn().mockResolvedValueOnce(proposal({ questionReason: "unsupported-port", question: "Внутренний порт 80 не поддерживается. Подойдёт 8080?" }))
    .mockResolvedValueOnce(proposal({ questionReason: null, question: null, port: 8080 }));
  const ask = vi.fn().mockResolvedValueOnce("да, 8080").mockResolvedValueOnce("");
  await negotiateDeployment(evidence, "на S3, порт 80", deploymentSettings(), { propose, ask, present: vi.fn() }, AbortSignal.timeout(3000));
  expect(ask.mock.calls[0]![0]).toContain("80 не поддерживается");
  expect(propose.mock.calls[1]![1].at(-1)).toEqual({ role: "user", content: "да, 8080" });
});
