import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ diagnose: vi.fn(), select: vi.fn(), text: vi.fn() }));
vi.mock("../src/llm/client.js", () => ({ createLlmClient: () => ({ diagnoseDeployment: mocks.diagnose }) }));
vi.mock("../src/config.js", () => ({ loadLlmConfig: () => ({}) }));
vi.mock("@clack/prompts", () => ({ select: mocks.select, confirm: vi.fn(), text: mocks.text, password: vi.fn(), isCancel: () => false }));
import { diagnoseInteractively, explainComposeConfiguration } from "../src/ui/diagnose-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { z } from "zod";
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it("reports a rejected model answer as a format error instead of a connection outage", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = z.object({ hypotheses: z.array(z.string()).length(1) }).safeParse({ hypotheses: ["one", "two"] });
  if (result.success) throw new Error("Invalid test fixture");
  mocks.diagnose.mockRejectedValueOnce(result.error);
  await explainComposeConfiguration("Compose bind mount rejected");
  const text = output.mock.calls.flat().join(" ");
  expect(text).toContain("проверку формата");
  expect(text).not.toContain("Модель сейчас недоступна");
});

it("does not offer more expensive application resources for a builder OOM", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.diagnose.mockResolvedValue({ category: "resources", explanation: "Builder OOM", hypotheses: ["Builder memory"], suggestedChecks: ["memory"], environmentNames: [], nextAction: "review-resources" });
  mocks.select.mockResolvedValue("stop");
  await diagnoseInteractively({ stage: "build", attempt: 1, facts: {}, logExcerpt: "browser closed", buildResources: { memoryLimitMiB: 6144, oomKilled: true } }, deploymentSettings(), AbortSignal.timeout(1000));
  const menu = mocks.select.mock.calls[0]![0];
  expect(menu.initialValue).toBe("stop");
  expect(menu.options.some((item: { value: string }) => item.value === "review-resources")).toBe(false);
});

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
