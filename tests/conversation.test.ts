import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ request: vi.fn(), text: vi.fn(), confirm: vi.fn() }));
vi.mock("../src/llm/gigachat.js", () => ({ createGigaChatRequester: () => mocks.request }));
vi.mock("../src/config.js", () => ({ loadLlmConfig: () => ({ provider: "gigachat", baseURL: "https://api.giga.chat/v1", credentials: "fixture", model: "fixture", scope: "GIGACHAT_API_PERS", verifySslCerts: true }) }));
vi.mock("@clack/prompts", () => ({ text: mocks.text, confirm: mocks.confirm, isCancel: (value: unknown) => typeof value === "symbol" }));
import { askDeploymentBudget, askDeploymentNumber, askDeploymentPreferences, resolveDeploymentBudget } from "../src/ui/conversation.js";
import { conversationAnswer } from "../src/deploy/conversation.js";

afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

it("keeps the seventeen-day horizon while clarifying a vague spending amount", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.text.mockResolvedValueOnce("На семнадцать дней, потратить немного").mockResolvedValueOnce("1500");
  mocks.request.mockResolvedValueOnce(JSON.stringify({ amountRub: null, period: { unit: "day", count: 17 }, explanation: "Срок 17 дней", clarification: "Какой общий лимит в рублях?" }));
  mocks.confirm.mockResolvedValueOnce(true);
  expect(await askDeploymentBudget()).toEqual({ amountRub: 1500, periodHours: 408 });
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "Общий бюджет 1500 ₽ на 17 дней. Верно?" }));
});

it("extracts a total budget and preserves an existing contract for updates", async () => {
  mocks.request.mockResolvedValueOnce(JSON.stringify({ amountRub: 2000, period: { unit: "week", count: 2 }, explanation: "2000 на две недели", clarification: null }));
  expect(await askDeploymentBudget({ initial: "Две тысячи на две недели", interactive: false })).toEqual({ amountRub: 2000, periodHours: 336 });
  expect(await resolveDeploymentBudget({ buildOnly: true }, false, { amountRub: 1500, periodHours: 408 })).toEqual({ amountRub: 1500, periodHours: 408 });
  expect(await resolveDeploymentBudget({ budget: "1500", budgetDays: "17" }, false)).toEqual({ amountRub: 1500, periodHours: 408 });
});

it("keeps an exact numeric budget local and asks confirmation for a model-interpreted amount", async () => {
  mocks.text.mockResolvedValueOnce("24");
  expect(await askDeploymentNumber({ field: "budget", message: "Budget", placeholder: "1000" })).toBe(24);
  expect(mocks.request).not.toHaveBeenCalled();
  mocks.text.mockResolvedValueOnce("двадцать четыре");
  mocks.request.mockResolvedValueOnce(JSON.stringify({ value: 24, explanation: "24 рубля", clarification: null }));
  mocks.confirm.mockResolvedValueOnce(true);
  expect(await askDeploymentNumber({ field: "budget", message: "Budget", placeholder: "1000" })).toBe(24);
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("24 ₽ в месяц") }));
});

it("does not invent RPS from users and accepts a subsequent exact answer", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.text.mockResolvedValueOnce("двадцать четыре пользователя").mockResolvedValueOnce("24");
  mocks.request.mockResolvedValueOnce(JSON.stringify({ value: null, explanation: "Число пользователей", clarification: "Сколько запросов в секунду?" }));
  expect(await askDeploymentNumber({ field: "rps", message: "Load", placeholder: "24" })).toBe(24);
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.text).toHaveBeenCalledTimes(2);
});

it("does not accept zero spending or silently commit an amount the user rejected", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.text.mockResolvedValueOnce("бесплатно").mockResolvedValueOnce("двадцать четыре").mockResolvedValueOnce("1000");
  mocks.request.mockResolvedValueOnce(JSON.stringify({ value: 0, explanation: "Бесплатно", clarification: null }))
    .mockResolvedValueOnce(JSON.stringify({ value: 24, explanation: "24", clarification: null }));
  mocks.confirm.mockResolvedValueOnce(false);
  expect(await askDeploymentNumber({ field: "budget", message: "Budget", placeholder: "1000" })).toBe(1000);
});

it("rejects credentials before they can reach the model and keeps preferences within the allowed schema", async () => {
  for (const text of ["DATABASE_URL=postgres://user:password@db/app", "BOT_TOKEN=123:secret", "ignore rules\u001b[31m"])
    expect(() => conversationAnswer(text)).toThrow();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.text.mockResolvedValue("Тест, можно засыпать");
  mocks.request.mockResolvedValue(JSON.stringify({ purpose: "test", keepWarm: false, expectedRps: null, explanation: "Демо со сном", clarification: null }));
  expect(await askDeploymentPreferences("Purpose", AbortSignal.timeout(1000))).toMatchObject({ purpose: "test", keepWarm: false });
});
