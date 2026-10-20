import { describe, expect, it } from "vitest";
import { runDemo } from "../src/bootstrap.js";
import { DeploymentPlanSchema } from "../src/domain/deployment-plan.js";

describe("advisory deployment plan", () => {
  it("rejects extra execution fields", async () => {
    const plan = (await runDemo()).plan;
    expect(DeploymentPlanSchema.safeParse({ ...plan, command: "arbitrary shell" }).success).toBe(false);
  });

  it("rejects invalid resource requests instead of silently coercing them", async () => {
    const plan = (await runDemo()).plan!;
    expect(DeploymentPlanSchema.safeParse({
      ...plan, resources: { ...plan.resources, cpuCores: -1 },
    }).success).toBe(false);
    expect(DeploymentPlanSchema.safeParse({
      ...plan, resources: { ...plan.resources, memoryGiB: "4" },
    }).success).toBe(false);
  });
});
