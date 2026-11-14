import { expect, it, vi } from "vitest";
import { addApplicationEgress } from "../src/deploy/application-egress.js";
import { renderLocalCompose } from "../src/deploy/compose-local.js";
import type { ComposeApplicationPlan } from "../src/deploy/compose-plan.js";

vi.mock("../src/deploy/health.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/deploy/health.js")>(),
  resolveHealthAddresses: vi.fn(async () => [{ address: "1.1.1.1", family: 4 }]),
}));

function application(): ComposeApplicationPlan {
  return { volumes: [], services: { app: { image: "node:22-alpine", environment: {}, dependsOn: [],
    dependencyConditions: {}, volumes: [], ports: [3000] } } };
}

it("adds an application HTTPS relay and waits for it before starting its client", async () => {
  const plan = application();
  plan.services.app!.egressHosts = ["api.example.com"];
  expect(await addApplicationEgress(plan, new AbortController().signal)).toEqual(["api.example.com"]);
  expect(plan.services.app).toMatchObject({ environment: { HTTPS_PROXY: "http://agent-api-egress:8080" },
    dependsOn: ["agent-api-egress"], dependencyConditions: { "agent-api-egress": "service_healthy" } });
  expect(plan.services["agent-api-egress"]!.healthcheck?.test[0]).toBe("CMD");
  const runtime = renderLocalCompose(plan, { app: "app-image", "agent-api-egress": "relay-image" }, {},
    "7128fc3b-0264-4579-8dfe-414cbb904ad4", "app", 3000);
  expect(runtime.services["agent-api-egress"]!.networks).toEqual(["application", "api-egress"]);
  expect(runtime.services.app!.networks).toEqual(["application"]);
});

it("keeps an application without external APIs unchanged", async () => {
  const plan = application(), original = structuredClone(plan);
  expect(await addApplicationEgress(plan, new AbortController().signal)).toEqual([]);
  expect(plan).toEqual(original);
});
