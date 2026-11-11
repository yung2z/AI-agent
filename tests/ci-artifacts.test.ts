import { expect, it } from "vitest";
import { parse } from "yaml";
import { ciWorkflow, buildCiArtifacts } from "../src/deploy/ci-artifacts.js";
it("generates a push-triggered artifact workflow with explicit build settings", () => {
  const workflow = parse(ciWorkflow({ artifact: "/app/out", image: "golang:1.26-alpine", command: "go build -o out/tool ." }));
  expect(workflow.on).toHaveProperty("push");
  expect(workflow.jobs.artifacts.steps.at(-1).uses).toBe("actions/upload-artifact@v4");
  expect(workflow.jobs.artifacts.steps.find(step => step.name === "Build").run).toContain("'--artifact' '/app/out'");
});
it("rejects incomplete CI steps and invalid paths before creating a job", async () => {
  await expect(buildCiArtifacts("unused", { artifact: "/app/out", image: "node:22" })).rejects.toThrow(/вместе/);
  expect(() => ciWorkflow({ artifact: "/app/../etc" })).toThrow();
});
it("checks out an explicit application revision and supports a private agent repository", () => {
  const workflow = parse(ciWorkflow({ artifact: "/app/out", applicationRepository: "spf13/cobra-cli", applicationRef: "v1.3.0",
    agentRepository: "owner/private-agent", agentRef: "codex/test-runner" }));
  expect(workflow.jobs.artifacts.steps[0].with).toMatchObject({ repository: "spf13/cobra-cli", ref: "v1.3.0" });
  expect(workflow.jobs.artifacts.steps[1].with).toMatchObject({ repository: "owner/private-agent", ref: "codex/test-runner",
    token: "${{ secrets.AGENT_REPOSITORY_TOKEN || github.token }}" });
  expect(() => ciWorkflow({ artifact: "/app/out", applicationRepository: "../bad" })).toThrow(/owner\/name/);
});
