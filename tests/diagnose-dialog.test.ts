import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ diagnose: vi.fn(), select: vi.fn(), text: vi.fn() }));
vi.mock("../src/llm/client.js", () => ({ createLlmClient: () => ({ diagnoseDeployment: mocks.diagnose }) }));
vi.mock("../src/config.js", () => ({ loadLlmConfig: () => ({}) }));
vi.mock("@clack/prompts", () => ({ select: mocks.select, confirm: vi.fn(), text: mocks.text, password: vi.fn(), isCancel: () => false }));
import { diagnoseInteractively } from "../src/ui/diagnose-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it("asks the operator for the static output directory after a model suggestion", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.diagnose.mockResolvedValue({ category: "startup", explanation: "Serve generated HTML", hypotheses: ["Generator rebuilds at startup"], suggestedChecks: ["source-files"], environmentNames: [], nextAction: "review-static-output" });
  mocks.select.mockResolvedValue("review-static-output"); mocks.text.mockResolvedValue("_site");
  const result = await diagnoseInteractively({ stage: "health", attempt: 1, facts: {}, logExcerpt: "EROFS _site/index.html" }, deploymentSettings(), AbortSignal.timeout(1000));
  expect(result).toEqual({ kind: "frontend", staticDirectory: "_site" });
  expect(mocks.text).toHaveBeenCalledWith(expect.objectContaining({ message: "Каталог готовых файлов сайта" }));
});

it("offers the manifest-derived runtime command even when the model is unavailable, and waits for operator selection", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.diagnose.mockRejectedValue(new Error("unavailable"));
  mocks.select.mockResolvedValue("use-runtime-command");
  const result = await diagnoseInteractively({ stage: "health", attempt: 1, facts: {}, logExcerpt: "EROFS", execution: {
    buildSucceeded: true, readOnlyRootFilesystem: true, port: 8080, profile: "small", startupBuildDetected: true, runtimeCommandCandidate: "node src/server/index.js",
  } }, deploymentSettings(), AbortSignal.timeout(1000));
  expect(result).toEqual({ startCommand: "node src/server/index.js" });
  expect(mocks.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "use-runtime-command" }));
});

it("does not preselect an unchanged retry just because the model suggests it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.diagnose.mockResolvedValue({ category: "unknown", explanation: "unknown", hypotheses: ["unknown"], suggestedChecks: [], environmentNames: [], nextAction: "retry" });
  mocks.select.mockResolvedValue("stop");
  expect(await diagnoseInteractively({ stage: "health", attempt: 1, facts: {}, logExcerpt: "failure" }, deploymentSettings(), AbortSignal.timeout(1000))).toBeUndefined();
  expect(mocks.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "stop" }));
});
