import { beforeEach, describe, expect, it, vi } from "vitest";
import { runDemo, planProject } from "../src/bootstrap.js";
import { analyzeProject } from "../src/railpack.js";
import { loadLlmConfig } from "../src/config.js";
import { createLlmClient } from "../src/llm/client.js";

vi.mock("../src/railpack.js", async (original) => ({
  ...await original<typeof import("../src/railpack.js")>(), analyzeProject: vi.fn(),
}));
vi.mock("../src/config.js", () => ({ loadLlmConfig: vi.fn() }));
vi.mock("../src/llm/client.js", () => ({ createLlmClient: vi.fn() }));

const analysis = {
  railpackVersion: "0.43.0", providers: ["node"], packageManager: "npm", runtime: "node",
  isStaticFrontend: null, hasStartCommand: true, buildSteps: ["install", "build"], runtimeVersions: [], limitations: [], detectedFrameworks: ["express"],
  databaseHints: [], availableScripts: ["start"],
};

describe("planning a project", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(analyzeProject).mockResolvedValue(analysis);
  });

  it("does not access credentials or the model without the explicit llm option", async () => {
    const result = await planProject("project");
    expect(result.status).toBe("needs_information");
    expect(result.plan).toBeNull();
    expect(loadLlmConfig).not.toHaveBeenCalled();
    expect(createLlmClient).not.toHaveBeenCalled();
  });

  it("passes only the normalized Railpack summary to the graph when llm is requested", async () => {
    const fixture = (await runDemo()).plan;
    const requestPlan = vi.fn().mockResolvedValue(fixture);
    vi.mocked(loadLlmConfig).mockReturnValue({ baseURL: "https://example.invalid/v1", model: "test", apiKey: "secret-key" });
    vi.mocked(createLlmClient).mockReturnValue({ requestPlan, checkConnection: vi.fn() });
    const result = await planProject("project", { llm: true });
    expect(result.status).toBe("completed");
    expect(requestPlan).toHaveBeenCalledOnce();
    const [input] = requestPlan.mock.calls[0]!;
    expect(JSON.parse(input).analysis.providers).toEqual(["node"]);
    expect(input).not.toContain("secret-key");
  });
});
