import { expect, it, vi } from "vitest";
import { CloudruPublisher } from "../src/cloudru/deploy.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { conversationAnswer } from "../src/deploy/conversation.js";
import { createDeploymentConsultation } from "../src/llm/deployment-consultation.js";
import type { DeploymentIntentEvidence } from "../src/deploy/deployment-intent.js";

const secretRefs = { API_KEY: "scsm://demo-app" };

it("sends a native secret binding on both POST and PATCH without a secret lookup", async () => {
  const id = "11b2015f-45db-45cb-a420-907de685048b";
  const name = "agent-" + id;
  const cloud = new CloudruPublisher({ projectId: id, registry: "test.cr.cloud.ru", keyId: "test", keySecret: "example" });
  const mock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: "mock-token" }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ id, name, description: "deploy-agent-job:" + id, configuration: { ingress: {} } }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", mock);
  try {
    const image = (rev: string) => "test.cr.cloud.ru/agent-" + rev + "@sha256:" + "a".repeat(64);
    const signal = AbortSignal.timeout(3000);
    const revision = "f4a61e16-fb59-4118-80fc-fcd82bdd387a";
    await cloud.create(name, image(id), id, signal, deploymentSettings({ secretRefs }));
    await cloud.update(name, image(revision), id, revision, signal, deploymentSettings({ secretRefs }));
    expect(mock.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      "iam.api.cloud.ru", ...Array(4).fill("containers.api.cloud.ru"),
    ]);
    for (const index of [2, 4]) {
      const request = mock.mock.calls[index]![1]!;
      expect(request.method).toBe(index === 2 ? "POST" : "PATCH");
      expect(JSON.parse(String(request.body)).template.containers[0].env)
        .toContainEqual({ name: "API_KEY", type: "secret", value: "demo-app" });
    }
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  { compute: "vm" }, { staticHosting: "s3" }, { kind: "frontend" }, { bot: { mode: "polling" } },
  { env: { API_KEY: "duplicate" } }, { buildEnv: { API_KEY: "collision" } },
  { secretRefs: { PORT: "scsm://demo" } }, { secretRefs: { NEXT_PUBLIC_KEY: "scsm://demo" } },
  { secretRefs: { API_KEY: "raw-key" } }, { secretRefs: { API_KEY: "scsm://../bad" } },
  { env: { OTHER: "scsm://other" } }, { buildEnv: { PUBLIC_CONFIG: "scsm://demo" } },
])("rejects unsafe or unsupported bindings %#", changes => {
  expect(() => deploymentSettings({ secretRefs, ...changes })).toThrow();
});

it("sends only variable names to the planner", async () => {
  expect(() => conversationAnswer("use scsm://demo-app")).toThrow(/Secret Management/);
  let prompt = "";
  const client = createDeploymentConsultation(async (_system, input) => {
    prompt = input;
    throw new Error("stop before inference");
  });
  await expect(client.proposeDeploymentIntent({} as DeploymentIntentEvidence, [],
    deploymentSettings({ secretRefs }))).rejects.toThrow("stop before inference");
  expect(JSON.parse(prompt).runtimeVariableNames).toEqual(["API_KEY"]);
  expect(prompt).not.toContain("demo-app");
});
