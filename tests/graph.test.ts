import { describe, expect, it, vi } from "vitest";
import { createAgentGraph, MAX_PLAN_ATTEMPTS } from "../src/agent/graph.js";
import { runDemo } from "../src/bootstrap.js";
import { InvalidModelJsonError, SafeModelError } from "../src/domain/errors.js";

describe("LangGraph workflow", () => {
  it("runs offline with a schema-checked demo result", async () => {
    const result = await runDemo();
    expect(result.status).toBe("completed");
    expect(result.attempts).toBe(1);
    expect(result.plan?.resources.confidence).toBe("low");
  });

  it("stops after the planning budget is exhausted", async () => {
    const requestPlan = vi.fn().mockResolvedValue({ invalid: true });
    const result = await createAgentGraph({ requestPlan }).invoke({ input: "test" });
    expect(requestPlan).toHaveBeenCalledTimes(MAX_PLAN_ATTEMPTS);
    expect(requestPlan.mock.calls[1]?.[1]).not.toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.plan).toBeNull();
    expect(result.candidate).toBeNull();
  });

  it("accepts a corrected response on the last permitted attempt", async () => {
    const valid = (await runDemo()).plan;
    const requestPlan = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(valid);
    const result = await createAgentGraph({ requestPlan }).invoke({ input: "test" });
    expect(result.status).toBe("completed");
    expect(result.attempts).toBe(2);
    expect(result.issues).toEqual([]);
  });

  it("does not call the planner for empty input", async () => {
    const requestPlan = vi.fn();
    const result = await createAgentGraph({ requestPlan }).invoke({ input: " " });
    expect(requestPlan).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
  });

  it("does not persist raw provider errors or retry authentication failures blindly", async () => {
    const requestPlan = vi.fn().mockRejectedValue(new Error("Authorization: secret-value"));
    const result = await createAgentGraph({ requestPlan }).invoke({ input: "test" });
    expect(requestPlan).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("retries malformed model JSON, but surfaces sanitized provider errors", async () => {
    const valid = (await runDemo()).plan;
    const requestPlan = vi.fn().mockRejectedValueOnce(new InvalidModelJsonError("bad JSON")).mockResolvedValueOnce(valid);
    const result = await createAgentGraph({ requestPlan }).invoke({ input: "test" });
    expect(result.status).toBe("completed");
    expect(requestPlan).toHaveBeenCalledTimes(2);
    const failure = await createAgentGraph({ requestPlan: async () => { throw new SafeModelError("Cloud.ru: HTTP 402"); } }).invoke({ input: "test" });
    expect(failure.error).toBe("Cloud.ru: HTTP 402");
  });
});
