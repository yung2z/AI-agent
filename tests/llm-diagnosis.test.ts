import { afterEach, expect, it, vi } from "vitest";
const request = vi.hoisted(() => vi.fn());
vi.mock("../src/llm/gigachat.js", () => ({ createGigaChatRequester: () => request }));
import { createLlmClient } from "../src/llm/client.js";

const config = { provider: "gigachat" as const, baseURL: "https://api.giga.chat/v1", credentials: "test-credential",
  model: "test-model", scope: "GIGACHAT_API_PERS" as const, verifySslCerts: true };
const evidence = { stage: "analysis" as const, attempt: 1, facts: { configuration: "compose" }, logExcerpt: "Dockerfile missing" };
const diagnosis = { category: "configuration", explanation: "Restore the missing Dockerfile", hypotheses: ["Missing file"],
  nextAction: "source-fix", environmentNames: [], suggestedChecks: ["source-files"] };
afterEach(() => request.mockReset());

it("sends agreed and partial budgets in the same format expected in model replies", async () => {
  const { normalizeIntentProposal } = await import("../src/deploy/deployment-intent.js");
  const { deploymentSettings } = await import("../src/deploy/settings.js");
  const response = { explanation: "Можно запустить веб-сервер в Container Apps.", question: null,
    target: "container-apps", kind: "frontend", budget: { amountRub: 500, period: { unit: "week", count: 2 } },
    port: null, healthPath: null, staticDirectory: null, keepWarm: null, purpose: null, database: null, botMode: null };
  request.mockResolvedValue(JSON.stringify(response));
  const agreed = normalizeIntentProposal(response);
  await createLlmClient(config).proposeDeploymentIntent({ analysis: null, compose: false, files: [], notes: [], availableTargets: ["container-apps"],
    dependencies: { postgres: { level: "none", sources: [] }, multiService: { explicit: false, sources: [] } } },
  [{ role: "user", content: "Можно по-другому?" }], deploymentSettings({ budget: agreed.budget! }), agreed);
  const input = JSON.parse(request.mock.calls[0]![1]);
  const wireBudget = { amountRub: 500, period: { unit: "hour", count: 336 } };
  expect(input.current.budget).toEqual(wireBudget);
  expect(input.agreed.budget).toEqual(wireBudget);
  expect(input.agreed).not.toHaveProperty("budgetDraft");
  expect(input.agreed).not.toHaveProperty("expectedRps");
  expect(input.latestUserMessage).toBe("Можно по-другому?");
  await createLlmClient(config).proposeDeploymentIntent({ analysis: null, compose: false, files: [], notes: [], availableTargets: ["container-apps"],
    dependencies: { postgres: { level: "none", sources: [] }, multiService: { explicit: false, sources: [] } } },
  [{ role: "user", content: "А можно иначе?" }], deploymentSettings(), { ...agreed, budget: null, budgetDraft: { amountRub: 500, periodHours: null } });
  expect(JSON.parse(request.mock.calls[1]![1]).agreed.budget).toEqual({ amountRub: 500, period: null });
});

it("accepts several bounded Compose hypotheses without falsely treating a valid model answer as unavailable", async () => {
  request.mockResolvedValueOnce(JSON.stringify({ ...diagnosis, hypotheses: ["Development bind mount", "Host-specific configuration", "Portable deployment needs preparation"],
    suggestedChecks: ["compose-configuration", "persistent-storage", "source-files", "startup-command"] }));
  const result = await createLlmClient(config).diagnoseDeployment(evidence);
  expect(result.hypotheses).toHaveLength(3);
  expect(result.nextAction).toBe("source-fix");
  expect(request).toHaveBeenCalledTimes(1);
});

it("asks once to repair invalid diagnosis JSON and retains configuration-only authority", async () => {
  request.mockResolvedValueOnce(JSON.stringify({ ...diagnosis, nextAction: "ask-runtime-env", environmentNames: ["INVENTED_SECRET"] }))
    .mockResolvedValueOnce(JSON.stringify(diagnosis));
  expect(await createLlmClient(config).diagnoseDeployment(evidence)).toEqual(diagnosis);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[0]).toContain("Предыдущий ответ не соответствует");
});

it("stops after two invalid answers and does not retry transport failures", async () => {
  request.mockResolvedValue(JSON.stringify({ ...diagnosis, nextAction: "disable-security" }));
  await expect(createLlmClient(config).diagnoseDeployment(evidence)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  request.mockReset(); request.mockRejectedValue(new Error("transport unavailable"));
  await expect(createLlmClient(config).diagnoseDeployment(evidence)).rejects.toThrow("transport unavailable");
  expect(request).toHaveBeenCalledTimes(1);
});

it("passes trusted process outcome to the model alongside normalized project facts", async () => {
  const { planningInput } = await import("./fixtures/planning-input.js");
  request.mockResolvedValue(JSON.stringify(diagnosis));
  await createLlmClient(config).diagnoseDeployment({ stage: "build", attempt: 1, facts: JSON.parse(planningInput),
    logExcerpt: "Compiler still working", process: { timedOut: true, exitCode: null } });
  expect(JSON.parse(request.mock.calls[0]?.[1]).process).toEqual({ timedOut: true, exitCode: null });
});

it("passes bounded builder OOM evidence without rejecting the diagnosis before contacting the model", async () => {
  const { planningInput } = await import("./fixtures/planning-input.js");
  request.mockResolvedValue(JSON.stringify(diagnosis));
  const buildResources = { memoryLimitMiB: 6144, oomKilled: true };
  await createLlmClient(config).diagnoseDeployment({ stage: "build", attempt: 1, facts: JSON.parse(planningInput),
    logExcerpt: "Browser connection closed", buildResources });
  expect(JSON.parse(request.mock.calls[0]?.[1]).buildResources).toEqual(buildResources);
});
