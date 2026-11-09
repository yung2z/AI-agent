import { expect, it, vi } from "vitest";
const advice = vi.hoisted(() => vi.fn());
vi.mock("../src/llm/client.js", () => ({ createLlmClient: () => ({ requestDeploymentAdvice: advice }) }));
import { reviewRuntime } from "../src/ui/runtime-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { planningInput } from "./fixtures/planning-input.js";
it("keeps runtime-derived observations local if application environment is configured", async () => {
  const observation = { sample: "startup" as const, measuredAt: new Date().toISOString(), memoryMiB: 128, cpuPercent: 0.5 };
  const result = await reviewRuntime(observation, JSON.parse(planningInput).analysis, deploymentSettings({ env: { SESSION: "private-session" } }), AbortSignal.timeout(1000));
  expect(result).toBe("small"); expect(advice).not.toHaveBeenCalled();
});
