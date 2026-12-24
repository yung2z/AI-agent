import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ text: vi.fn(), password: vi.fn(), select: vi.fn(), confirm: vi.fn(), advice: vi.fn(), preferences: vi.fn() }));
vi.mock("@clack/prompts", () => ({ ...mocks, isCancel: (value: unknown) => typeof value === "symbol" }));
vi.mock("../src/llm/client.js", () => ({ createLlmClient: () => ({ requestDeploymentAdvice: mocks.advice, interpretDeploymentPreferences: mocks.preferences }) }));
vi.mock("../src/config.js", () => ({ loadLlmConfig: () => ({}) }));
import { configureDeployment } from "../src/ui/deploy-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { planningInput } from "./fixtures/planning-input.js";
const analysis = { ...JSON.parse(planningInput).analysis, hasStartCommand: false, isStaticFrontend: false };
afterEach(() => vi.resetAllMocks());

it("binds a discovered runtime variable by reference without requesting the key", async () => {
  mocks.select.mockResolvedValue("secret");
  mocks.text.mockResolvedValue("scsm://demo-app");
  mocks.confirm.mockResolvedValue(false);
  const settings = await configureDeployment({ ...analysis, hasStartCommand: true, environmentVariables: [
    { name: "APP_TOKEN", phase: "runtime" },
  ] }, deploymentSettings({ kind: "backend" }), AbortSignal.timeout(1000), false, false,
  { guided: true, advanced: false, allowSecretRefs: true });
  expect(settings.secretRefs).toEqual({ APP_TOKEN: "scsm://demo-app" });
  expect(settings.env).toEqual({});
  expect(mocks.password).not.toHaveBeenCalled();
});

it("uses freeform requirements to update the recommendation without repeating an answered cold-start question", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.advice.mockResolvedValue({ profile: "small", explanation: "Демо со сном", missing: [], questions: [
    { topic: "purpose", text: "Для кого приложение?" }, { topic: "cold-start", text: "Важен быстрый ответ?" },
  ] });
  mocks.select.mockResolvedValueOnce("custom");
  mocks.text.mockResolvedValueOnce("Демо для двадцати четырёх человек, можно засыпать");
  mocks.preferences.mockResolvedValue({ purpose: "test", keepWarm: false, expectedRps: null, explanation: "Тест, допустим сон", clarification: null });
  mocks.confirm.mockResolvedValue(false);
  const result = await configureDeployment({ ...analysis, hasStartCommand: true }, deploymentSettings(), AbortSignal.timeout(1000), true, false, { advanced: false });
  expect(result).toMatchObject({ purpose: "test", keepWarm: false, expectedRps: null });
  expect(mocks.select).toHaveBeenCalledTimes(1);
  expect(mocks.advice).toHaveBeenLastCalledWith(expect.any(Object), null, { purpose: "test", keepWarm: false });
});

it("asks for missing startup and detected variables, then applies the user's resource choice", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.text.mockResolvedValueOnce("3000").mockResolvedValueOnce("/").mockResolvedValueOnce("node server.js").mockResolvedValueOnce("https://api.example.com");
  mocks.password.mockResolvedValueOnce("application-secret");
  mocks.select.mockResolvedValueOnce("backend").mockResolvedValueOnce("production").mockResolvedValueOnce("small"); mocks.confirm.mockResolvedValue(false);
  mocks.advice.mockResolvedValue({ profile: "standard", explanation: "Требуется проверка нагрузки.", missing: [] });
  const result = await configureDeployment({ ...analysis, environmentVariables: [
    { name: "VITE_API_URL", phase: "build" }, { name: "APP_TOKEN", phase: "runtime" },
  ] }, deploymentSettings(), AbortSignal.timeout(1000));
  expect(result).toMatchObject({ port: 3000, startCommand: "node server.js", expectedRps: null, profile: "small",
    env: { APP_TOKEN: "application-secret" }, buildEnv: { VITE_API_URL: "https://api.example.com" } });
  expect(mocks.advice).toHaveBeenCalledWith(expect.objectContaining({ hasStartCommand: false }), null);
  expect(mocks.advice).toHaveBeenLastCalledWith(expect.any(Object), null, { purpose: "production", keepWarm: false });
  expect(JSON.stringify(mocks.advice.mock.calls)).not.toContain("application-secret");
  expect(mocks.text.mock.calls.find(([options]) => options.message.startsWith("HTTP-порт"))![0].validate("")).toBeUndefined();
  expect(mocks.text.mock.calls.find(([options]) => options.message.startsWith("Путь HTTP"))![0].validate("")).toBeUndefined();
});

it("continues without LLM when disabled and skips startup questions for a static frontend", async () => {
  mocks.text.mockResolvedValueOnce("dist").mockResolvedValueOnce("8080").mockResolvedValueOnce("/");
  mocks.select.mockResolvedValueOnce("frontend").mockResolvedValueOnce("small"); mocks.confirm.mockResolvedValue(false);
  const result = await configureDeployment({ ...analysis, isStaticFrontend: true }, deploymentSettings(), AbortSignal.timeout(1000), false);
  expect(result.startCommand).toBeUndefined(); expect(mocks.text).toHaveBeenCalledTimes(3); expect(mocks.advice).not.toHaveBeenCalled();
  expect(mocks.text.mock.calls.some(([options]) => /RPS|запросов в секунду/i.test(options.message))).toBe(false);
});

it("lets users choose public build variables for any stack and keeps tokens runtime-only", async () => {
  mocks.text.mockResolvedValueOnce("8080").mockResolvedValueOnce("/")
    .mockResolvedValueOnce("PUBLIC_API_URL, API_TOKEN").mockResolvedValueOnce("https://example.com");
  mocks.select.mockResolvedValueOnce("backend").mockResolvedValueOnce("small").mockResolvedValueOnce("build").mockResolvedValueOnce("runtime");
  mocks.confirm.mockResolvedValue(true); mocks.password.mockResolvedValue("runtime-secret");
  const result = await configureDeployment({ ...analysis, runtime: "python", providers: ["python"], hasStartCommand: true }, deploymentSettings(), AbortSignal.timeout(1000), false);
  expect(result).toMatchObject({ buildEnv: { PUBLIC_API_URL: "https://example.com" }, env: { API_TOKEN: "runtime-secret" } });
  const tokenQuestion = mocks.select.mock.calls.find(([options]) => options.message.startsWith("API_TOKEN:"))![0];
  expect(tokenQuestion.options.map((option: { value: string }) => option.value)).toEqual(["runtime"]);
});

it("cancellation stops the workflow before asking the model or building", async () => {
  mocks.text.mockResolvedValue(Symbol("cancel"));
  mocks.select.mockResolvedValue("backend");
  await expect(configureDeployment(analysis, deploymentSettings(), AbortSignal.timeout(1000))).rejects.toThrow("отменена");
  expect(mocks.advice).not.toHaveBeenCalled();
});

it("does not swallow cancellation of a model question as an LLM outage", async () => {
  mocks.text.mockResolvedValueOnce("8080").mockResolvedValueOnce("/").mockResolvedValueOnce("5");
  mocks.select.mockResolvedValueOnce("backend").mockResolvedValueOnce(Symbol("cancel"));
  mocks.advice.mockResolvedValue({ profile: "small", explanation: "Тест", missing: [], questions: [{ topic: "purpose", text: "Тест или рабочее приложение?" }] });
  await expect(configureDeployment({ ...analysis, hasStartCommand: true }, deploymentSettings(), AbortSignal.timeout(1000))).rejects.toThrow("отменена");
  expect(mocks.advice).toHaveBeenCalledTimes(1); expect(mocks.confirm).not.toHaveBeenCalled();
});

it("offers the runtime command before building and applies it only after the operator accepts", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.select.mockImplementation(async (options) => options.initialValue);
  mocks.text.mockImplementation(async (options) => options.defaultValue ?? "");
  const analysis = { ...JSON.parse(planningInput).analysis, runtimeCommandCandidate: "node src/server/index.js", isStaticFrontend: false, detectedFrameworks: ["express", "react"] };
  mocks.confirm.mockResolvedValue(false);
  expect((await configureDeployment(analysis, deploymentSettings(), AbortSignal.timeout(1000), false)).startCommand).toBeUndefined();
  mocks.confirm.mockImplementation(async (options) => options.message.startsWith("Запускать готовый сервер"));
  expect((await configureDeployment(analysis, deploymentSettings(), AbortSignal.timeout(1000), false)).startCommand).toBe("node src/server/index.js");
});

it("keeps technical prompts and model limits out of basic mode while inferring the project port", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.confirm.mockResolvedValue(false);
  const result = await configureDeployment({ ...analysis, hasStartCommand: true, portHints: [3000] }, deploymentSettings(), AbortSignal.timeout(1000), false, false, { advanced: false, affordableProfiles: ["small"] });
  expect(result).toMatchObject({ port: 3000, profile: "small" });
  expect(mocks.text).not.toHaveBeenCalled(); expect(mocks.select).not.toHaveBeenCalled();
  expect(output.mock.calls.flat().join(" ")).not.toMatch(/токен|лимит.*LLM|HTTP-порт|vCPU/i);
});

it("asks about an uncertain application type and preserves the frontend output chosen by the user", async () => {
  mocks.select.mockResolvedValueOnce("frontend");
  mocks.text.mockResolvedValueOnce("build");
  mocks.confirm.mockResolvedValue(false);
  const result = await configureDeployment({ ...analysis, isStaticFrontend: null, hasStartCommand: true },
    deploymentSettings(), AbortSignal.timeout(1000), false, false, { advanced: false });
  expect(result).toMatchObject({ kind: "frontend", staticDirectory: "build" });
  expect(mocks.select.mock.calls[0]![0].initialValue).toBe("auto");
});
