import { afterEach, expect, it, vi } from "vitest";
import { buildkitCreateArgs, buildkitMemoryMiB, finalizeRailpackPlan, isPreProjectFrontendCrash, railpackRuntimeVersionEnv } from "../src/sandbox/railpack-runner.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import { containerPayload } from "../src/cloudru/deploy.js";
afterEach(() => vi.unstubAllEnvs());

it("uses the owner-selected AppArmor profile for rootless builders on hosted CI", () => {
  vi.stubEnv("BUILDKIT_APPARMOR_PROFILE", "deploy-agent-buildkit");
  const job = { id: "770d47c3-e8d2-4569-8980-b1c1183210f7", source: "unused", directory: "unused", entrypoint: "", expiresAt: 1 };
  expect(buildkitCreateArgs(job)).toContain("apparmor=deploy-agent-buildkit");
  vi.stubEnv("BUILDKIT_APPARMOR_PROFILE", "bad profile");
  expect(() => buildkitCreateArgs(job)).toThrow(/AppArmor/);
});

it("accepts bounded builder memory only from owner configuration and keeps runtime resources separate", () => {
  vi.stubEnv("BUILDKIT_MEMORY_MIB", "6144");
  const args = buildkitCreateArgs({ id: "770d47c3-e8d2-4569-8980-b1c1183210f7", source: "unused", directory: "unused", entrypoint: "", expiresAt: 1 });
  expect(args[args.indexOf("--memory") + 1]).toBe("6144m");
  expect(args[args.indexOf("--memory-swap") + 1]).toBe("6144m");
  expect(args).toContain("--oci-worker-snapshotter=auto");
  expect(() => deploymentSettings({ env: { BUILDKIT_MEMORY_MIB: "8192" } })).toThrow();
  vi.stubEnv("BUILDKIT_MEMORY_MIB", "65536");
  expect(() => buildkitMemoryMiB()).toThrow(/4096/);
});

it("distinguishes a frontend crash before project execution from project and memory failures", () => {
  const frontend = "#1 resolve frontend\n#2 extract frontend\nerror: failed to solve: exit code: 139\n";
  expect(isPreProjectFrontendCrash(frontend)).toBe(true);
  expect(isPreProjectFrontendCrash(frontend.replace("139", "137"))).toBe(false);
  expect(isPreProjectFrontendCrash(frontend.replace("error:", "#3 RUN npm test\nerror:"))).toBe(false);
  expect(isPreProjectFrontendCrash("error: failed to solve: exit code: 139")).toBe(false);
});

it("preserves Railpack dependencies, caches, inputs, assets and deployment while adding requested tests", () => {
  const plan = { caches: { npm: { directory: "/root/.npm" } }, secrets: ["NODE_VERSION"], exclude: ["node_modules"],
    deploy: { startCommand: "caddy run", inputs: [{ step: "build" }] }, steps: [
      { name: "install", caches: ["npm"], commands: [{ cmd: "npm install" }] },
      { name: "build", assets: { config: "data" }, inputs: [{ local: true }] },
    ] };
  const result = finalizeRailpackPlan(plan, "npm test");
  expect(result).toMatchObject({ caches: plan.caches, secrets: plan.secrets, exclude: plan.exclude, deploy: plan.deploy });
  expect(result.steps[0]!.commands).toEqual([{ cmd: "npm install" }]);
  expect(result.steps[1]).toMatchObject({ inputs: [{ local: true }], assets: { config: "data" }, commands: [{ cmd: "env NODE_ENV=test VITEST_MAX_WORKERS=1 npm test" }] });
});

it("runs the repository test setup before tests in noninteractive CI mode", () => {
  const result = finalizeRailpackPlan({ steps: [{ name: "build", commands: [{ cmd: "pnpm build" }] }], deploy: {} },
    "pnpm test", 8080, "pnpm run test:browser:install");
  expect(result.steps[0]).toMatchObject({ variables: { CI: "true" }, commands: [
    { cmd: "pnpm build" }, { cmd: "env NODE_ENV=test pnpm run test:browser:install" }, { cmd: "env NODE_ENV=test VITEST_MAX_WORKERS=1 pnpm test" },
  ] });
  const noTests = finalizeRailpackPlan({ steps: [{ name: "build", commands: [] }], deploy: {} }, false, 8080, "pnpm run test:browser:install");
  expect(noTests.steps[0]!.commands).toEqual([]);
});

it("uses nonprivileged per-job BuildKit without host mounts, sockets, ports or weakened PID sandbox", () => {
  const args = buildkitCreateArgs({ id: "770d47c3-e8d2-4569-8980-b1c1183210f7", source: "unused", directory: "unused", entrypoint: "", expiresAt: 1 });
  expect(args).toContain("1000:1000"); expect(args).toContain("4096m");
  for (const forbidden of ["--privileged", "--volume", "-v", "--mount", "--publish", "-p", "--oci-worker-no-process-sandbox"]) expect(args).not.toContain(forbidden);
  expect(args.join(" ")).not.toContain("docker.sock");
});

it("prevents build secrets and agent configuration from entering application settings", () => {
  for (const input of [{ env: { CLOUDRU_KEY_SECRET: "secret" } }, { buildEnv: { API_TOKEN: "secret" } },
    { buildEnv: { VITE_PRIVATE_KEY: "secret" } }, { buildEnv: { RAILPACK_NODE_VERSION: "22" } },
    { runtimeVersions: { node: "latest" } }, { runtimeVersions: { cloudru: "22" } },
    { env: { NODE_OPTIONS: "--inspect" } }, { port: 80 }, { profile: "unlimited" }]) {
    expect(() => deploymentSettings(input)).toThrow();
  }
});

it("maps bounded runtime version choices to Railpack during plan preparation and build", () => {
  const settings=deploymentSettings({ runtimeVersions: { node: "22", python: "3.12.4" } });
  expect(railpackRuntimeVersionEnv(settings)).toEqual({ RAILPACK_NODE_VERSION: "22", RAILPACK_PYTHON_VERSION: "3.12.4" });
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
