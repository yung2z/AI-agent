import { expect, it } from "vitest";
import { assertSupportedNodeRuntime, buildkitCreateArgs, finalizeRailpackPlan } from "../src/sandbox/railpack-runner.js";
import { planningInput } from "./fixtures/planning-input.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { validateNodeProject } from "../src/deploy/source.js";
import { containerPayload } from "../src/cloudru/deploy.js";

it("preserves Railpack caches, inputs, assets and deployment while enforcing lockfile and tests", () => {
  const plan = { caches: { npm: { directory: "/root/.npm" } }, secrets: ["NODE_VERSION"], exclude: ["node_modules"],
    deploy: { startCommand: "caddy run", inputs: [{ step: "build" }] }, steps: [
      { name: "install", caches: ["npm"], commands: [{ cmd: "npm install" }] },
      { name: "build", assets: { config: "data" }, inputs: [{ local: true }] },
    ] };
  const result = finalizeRailpackPlan(plan, true);
  expect(result).toMatchObject({ caches: plan.caches, secrets: plan.secrets, exclude: plan.exclude, deploy: plan.deploy });
  expect(result.steps[0]!.commands).toEqual([{ cmd: "npm ci" }]);
  expect(result.steps[1]).toMatchObject({ inputs: [{ local: true }], assets: { config: "data" }, commands: [{ cmd: "npm test" }] });
});

it("accepts Vite without a node entrypoint and packages with native install hooks", () => {
  const result = validateNodeProject({ scripts: { build: "vite build" }, devDependencies: { vite: "8.3.6" } }, {
    lockfileVersion: 3, packages: { "": {}, "node_modules/esbuild": { hasInstallScript: true,
      resolved: "https://registry.npmjs.org/esbuild/-/esbuild-1.0.0.tgz", integrity: "sha512-YQ==" } },
  });
  expect(result.entrypoint).toBe("");
});

it("uses nonprivileged per-job BuildKit without host mounts, sockets, ports or weakened PID sandbox", () => {
  const args = buildkitCreateArgs({ id: "770d47c3-e8d2-4569-8980-b1c1183210f7", source: "unused", directory: "unused", entrypoint: "", expiresAt: 1 });
  expect(args).toContain("1000:1000"); expect(args).toContain("4096m");
  for (const forbidden of ["--privileged", "--volume", "-v", "--mount", "--publish", "-p", "--oci-worker-no-process-sandbox"]) expect(args).not.toContain(forbidden);
  expect(args.join(" ")).not.toContain("docker.sock");
});

it("prevents build secrets and agent configuration from entering application settings", () => {
  for (const input of [{ env: { CLOUDRU_KEY_SECRET: "secret" } }, { buildEnv: { API_TOKEN: "secret" } },
    { buildEnv: { VITE_PRIVATE_KEY: "secret" } }, { env: { NODE_OPTIONS: "--inspect" } }, { port: 80 }, { profile: "unlimited" }]) {
    expect(() => deploymentSettings(input)).toThrow();
  }
});

it("publishes the reviewed port, resource profile and runtime env, never compile-time values", () => {
  const job = "770d47c3-e8d2-4569-8980-b1c1183210f7";
  const payload = containerPayload({ registry: "test.cr.cloud.ru", projectId: job, keyId: "id", keySecret: "cloud-secret" },
    `agent-${job}`, `test.cr.cloud.ru/agent-${job}@sha256:${"a".repeat(64)}`, job,
    deploymentSettings({ port: 3000, profile: "standard", env: { APP_TOKEN: "runtime-secret" }, buildEnv: { VITE_API_URL: "https://example.com" } }));
  expect(payload.template.containers[0]).toMatchObject({ containerPort: 3000, resources: { cpu: "1", memory: "2Gi" } });
  expect(payload.template.containers[0]!.env).toContainEqual({ name: "APP_TOKEN", value: "runtime-secret" });
  expect(JSON.stringify(payload)).not.toMatch(/cloud-secret|VITE_API_URL/);
});

it("keeps a warm instance only when explicitly requested", () => {
  const job = "770d47c3-e8d2-4569-8980-b1c1183210f7";
  const config = { registry: "test.cr.cloud.ru", projectId: job, keyId: "id", keySecret: "secret" };
  const payload = containerPayload(config, `agent-${job}`, `test.cr.cloud.ru/agent-${job}@sha256:${"a".repeat(64)}`, job, deploymentSettings({ keepWarm: true }));
  expect(payload.template.scaling).toEqual({ minInstanceCount: 1, maxInstanceCount: 1 });
});

it("accepts supported patched Railpack runtimes and rejects old runtimes before installation", () => {
  const analysis = JSON.parse(planningInput).analysis;
  for (const version of ["22.23.4", "24.22.1", "26.12.1"]) expect(() => assertSupportedNodeRuntime({ ...analysis, runtimeVersions: [{ name: "node", version }] })).not.toThrow();
  for (const version of ["18.20.0", "20.19.0", "22.22.2", "24.22.0", "26.11.9"]) expect(() => assertSupportedNodeRuntime({ ...analysis, runtimeVersions: [{ name: "node", version }] })).toThrow("Node.js");
});
