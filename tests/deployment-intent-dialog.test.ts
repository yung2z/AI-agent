import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ inspect: vi.fn(), negotiate: vi.fn(), ask: vi.fn(), finish: vi.fn(), record: vi.fn() }));
vi.mock("@clack/prompts", () => ({ text: mocks.ask, isCancel: () => false }));
vi.mock("../src/deploy/deployment-inspection.js", () => ({ inspectDeploymentSource: mocks.inspect }));
vi.mock("../src/deploy/deployment-intent.js", () => ({ negotiateDeployment: mocks.negotiate, intentPlacementIssue: vi.fn() }));
vi.mock("../src/config.js", () => ({ loadLlmConfig: () => ({}) }));
vi.mock("../src/llm/client.js", () => ({ createLlmClient: () => ({}) }));
vi.mock("../src/llm/budget.js", () => ({ withLlmBudget: (_: unknown, run: () => unknown) => run() }));
vi.mock("../src/security/deployment-policy.js", () => ({ loadExecutionLimits: async () => ({ maxLlmRubPerJob: 1 }) }));
vi.mock("../src/deploy/executor.js", () => ({ deploymentExecutor: () => "cloudru" }));
vi.mock("../src/ui/conversation.js", () => ({ resolveDeploymentBudget: async () => undefined }));
vi.mock("../src/deploy/conversation-journal.js", () => ({ createConversationJournal: async () => ({ id: "journal", record: mocks.record, finish: mocks.finish }) }));
import { discussDeployment } from "../src/ui/deployment-intent-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); });
it("analyzes immediately and sends the complete entry brief to LangGraph without asking for it again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sequence: string[] = [];
  mocks.inspect.mockImplementation(async () => { sequence.push("analysis"); return { snapshotHash: "hash", evidence: { compose: false } }; });
  mocks.negotiate.mockImplementation(async (_e, initial) => {
    sequence.push("negotiate");
    expect(initial).toBe("Хочу на S3 https://github.com/mdn/todo-react до 100 на месяц");
    return { target: "s3", summary: "Статический сайт", settings: deploymentSettings({ staticHosting: "s3", budget: { amountRub: 100, periodHours: 744 } }) };
  });
  const result = await discussDeployment("https://github.com/mdn/todo-react", { initialRequest: "Хочу на S3 https://github.com/mdn/todo-react до 100 на месяц" });
  expect(sequence).toEqual(["analysis", "negotiate"]);
  expect(mocks.ask).not.toHaveBeenCalled();
  expect(result).toMatchObject({ guided: true, hosting: "s3", expectedSnapshotHash: "hash", conversationId: "journal", savedSettings: { budget: { amountRub: 100, periodHours: 744 } } });
  expect(mocks.finish).toHaveBeenCalledWith("accepted");
  expect(mocks.record).toHaveBeenCalledWith([{ role: "user", content: "Хочу на S3 https://github.com/mdn/todo-react до 100 на месяц" }], null);
});

it("shows a consultation response when placement is unchanged and the model uses explanation", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.inspect.mockResolvedValue({ snapshotHash: "hash", evidence: { compose: false } });
  const settings = deploymentSettings({ staticHosting: "s3", budget: { amountRub: 100, periodHours: 744 } });
  mocks.negotiate.mockImplementation(async (_e, _initial, _settings, callbacks) => {
    const proposal = { target: "s3", explanation: "Предлагаю S3.", answer: null };
    callbacks.present(proposal, settings);
    callbacks.present({ ...proposal, explanation: "Контейнер запускает веб-сервер, S3 раздаёт файлы." }, settings);
    return { target: "s3", summary: "Статический сайт", settings };
  });
  await discussDeployment("https://github.com/mdn/todo-react", { initialRequest: "Чем отличается контейнер?" });
  expect(output).toHaveBeenCalledWith("\nКонтейнер запускает веб-сервер, S3 раздаёт файлы.");
  expect(output.mock.calls.filter(([line]) => String(line).includes("┌"))).toHaveLength(1);
});
