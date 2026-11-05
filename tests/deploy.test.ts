import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deployProject, type DeployDependencies } from "../src/deploy/orchestrator.js";
import { prepareSource, validateEntrypoint, validateNodeProject } from "../src/deploy/source.js";
import { workerCreateArgs } from "../src/sandbox/local-docker.js";
import { containerPayload } from "../src/cloudru/deploy.js";
import { isPublicAddress, validateHealthPath } from "../src/deploy/health.js";
import { planningInput } from "./fixtures/planning-input.js";
import { DeploymentCancelledError } from "../src/domain/errors.js";
import tar from "tar-stream";
import { gzipSync } from "node:zlib";

let root: string, source: string, jobsRoot: string;
const config = { keyId: "key-id", keySecret: "private-cloud-secret", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" };
const lock = { lockfileVersion: 3, packages: { "": {} } };
const manifest = { scripts: { start: "node app.mjs", test: "node --test" } };
const analysis = { ...JSON.parse(planningInput).analysis, limitations: [] };

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "agent-deploy-test-")));
  source = path.join(root, "project"); jobsRoot = path.join(root, "jobs");
  await mkdir(source);
  await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
  await writeFile(path.join(source, "package-lock.json"), JSON.stringify(lock));
  await writeFile(path.join(source, "app.mjs"), "export default true;");
});
afterEach(async () => {
  if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("agent-deploy-test-")) throw new Error("Unsafe test cleanup");
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function dependencies(): DeployDependencies & { runner: any; publisher: any; publishImage: any; localHealth: any } {
  return { jobsRoot, config, cleanupLocal: async () => {}, removeImage: vi.fn().mockResolvedValue(undefined),
    runner: { create: vi.fn().mockResolvedValue(undefined), execute: vi.fn().mockResolvedValue(undefined),
      analysis: vi.fn().mockResolvedValue(analysis), cleanup: vi.fn().mockResolvedValue(undefined),
      collect: vi.fn().mockResolvedValue({ analysis, context: "unused", image: "deploy-agent-local:fixture", tests: "passed" }) },
    publisher: { create: vi.fn().mockResolvedValue(undefined), publicUrl: vi.fn().mockResolvedValue("https://app.example.com"), removeOwned: vi.fn().mockResolvedValue(undefined) },
    publishImage: vi.fn().mockImplementation(async (_local, target: string) => `${target.slice(0, target.lastIndexOf(":"))}@sha256:${"a".repeat(64)}`),
    localHealth: vi.fn().mockResolvedValue(undefined), cloudHealth: vi.fn().mockResolvedValue(true),
  };
}

it("build-only never publishes or creates cloud resources and cleans workspace", async () => {
  const deps = dependencies();
  const result = await deployProject(source, { buildOnly: true }, deps);
  expect(result.mode).toBe("build");
  expect(deps.publishImage).not.toHaveBeenCalled(); expect(deps.publisher.create).not.toHaveBeenCalled();
  expect(deps.runner.execute.mock.calls.map((call: any[]) => call[0])).toEqual(["analyze", "dependencies", "build-test"]);
  expect(deps.runner.cleanup).toHaveBeenCalledOnce();
  await expect(stat(path.join(jobsRoot, result.jobId, "source"))).rejects.toThrow();
});

it("passes an explicit health path into configuration and validates the final user choice", async () => {
  const deps = dependencies();
  const configure = vi.fn(async (_analysis, defaults) => {
    expect(defaults.healthPath).toBe("/health");
    return { ...defaults, healthPath: "/ready" };
  });
  await deployProject(source, { buildOnly: true, healthPath: "/health", configure }, deps);
  expect(deps.localHealth).toHaveBeenCalledWith(expect.any(String), expect.any(Object), "/ready", expect.any(AbortSignal), expect.objectContaining({ healthPath: "/ready" }));
});

it("requires approval after building, before publishing and cloud writes", async () => {
  const deps = dependencies(); const approve = vi.fn().mockResolvedValue(false);
  const result = await deployProject(source, { approve }, deps);
  expect(result).toHaveProperty("status", "cancelled");
  expect(approve).toHaveBeenCalledWith(expect.objectContaining({ projectId: config.projectId, snapshotHash: expect.stringMatching(/^[a-f0-9]{64}$/) }), expect.any(AbortSignal));
  expect(deps.localHealth).toHaveBeenCalledOnce();
  expect(deps.publishImage).not.toHaveBeenCalled(); expect(deps.publisher.create).not.toHaveBeenCalled();
});

it("publishes by digest, returns URL and leaves the successful service running", async () => {
  const deps = dependencies();
  const result = await deployProject(source, { approve: async () => true }, deps);
  expect(result).toMatchObject({ status: "completed", url: "https://app.example.com" });
  expect(deps.publisher.create).toHaveBeenCalledWith(`agent-${result.jobId}`, expect.stringContaining("@sha256:"), result.jobId, expect.any(AbortSignal), expect.objectContaining({ port: 8080, profile: "small" }));
  expect(deps.publisher.removeOwned).not.toHaveBeenCalled();
  const job = JSON.parse(await readFile(path.join(jobsRoot, result.jobId, "job.json"), "utf8"));
  expect(job.status).toBe("completed"); expect(JSON.stringify(job)).not.toContain(config.keySecret);
});

it("rolls back even if creation failed after recording its intent", async () => {
  const deps = dependencies(); deps.publisher.create.mockRejectedValue(new Error("Create response lost"));
  await expect(deployProject(source, { approve: async () => true }, deps)).rejects.toThrow("Create response lost");
  expect(deps.publisher.removeOwned).toHaveBeenCalledOnce(); expect(deps.runner.cleanup).toHaveBeenCalledOnce();
});

it("never deploys when tests fail", async () => {
  const deps = dependencies(); deps.runner.execute.mockImplementation(async (stage: string) => { if (stage === "build-test") throw new Error("Tests failed"); });
  await expect(deployProject(source, { approve: async () => true }, deps)).rejects.toThrow("Tests failed");
  expect(deps.publishImage).not.toHaveBeenCalled(); expect(deps.publisher.create).not.toHaveBeenCalled(); expect(deps.runner.cleanup).toHaveBeenCalledOnce();
});

it("copies source instead of mounting the host and excludes credentials", async () => {
  await writeFile(path.join(source, ".env"), "SECRET=not-for-sandbox");
  await writeFile(path.join(source, ".npmrc"), "//registry.npmjs.org/:_authToken=secret");
  const directory = path.join(root, "snapshot"); await mkdir(directory);
  const snapshot = await prepareSource(source, directory, AbortSignal.timeout(5000));
  await expect(stat(path.join(snapshot.directory, ".env"))).rejects.toThrow();
  await expect(stat(path.join(snapshot.directory, ".npmrc"))).rejects.toThrow();
  const before = await readFile(path.join(snapshot.directory, "app.mjs"), "utf8");
  await writeFile(path.join(source, "app.mjs"), "changed");
  expect(await readFile(path.join(snapshot.directory, "app.mjs"), "utf8")).toBe(before);
  const id = "770d47c3-e8d2-4569-8980-b1c1183210f7";
  const args = workerCreateArgs({ id, directory, source, entrypoint: "app.mjs", expiresAt: Date.now() });
  expect(args).toContain("--read-only"); expect(args).toContain("no-new-privileges"); expect(args).toContain("--pids-limit");
  expect(args.join(" ")).not.toContain(source); expect(args).not.toContain("--privileged"); expect(args).not.toContain("--volume");
});

it("rejects external dependencies and lockfile traversal", () => {
  for (const item of [
    { resolved: "https://evil.invalid/pkg.tgz", integrity: "sha512-YQ==" },
    { resolved: "https://registry.npmjs.org/a.tgz", integrity: "sha1-YQ==" },
  ]) expect(() => validateNodeProject(manifest, { lockfileVersion: 3, packages: { "": {}, "node_modules/a": item } })).toThrow();
  expect(() => validateNodeProject(manifest, { lockfileVersion: 3, packages: { "": {}, "../evil": {} } })).toThrow();
  expect(() => validateEntrypoint("../secret.js")).toThrow(); expect(() => validateEntrypoint("--eval.js")).toThrow();
});

it("keeps deployment resources fixed and refuses arbitrary publication destinations", () => {
  const id = "770d47c3-e8d2-4569-8980-b1c1183210f7", name = `agent-${id}`;
  const image = `${config.registry}/agent-${id}@sha256:${"a".repeat(64)}`;
  const body = containerPayload(config, name, image, id);
  expect(body.template.scaling).toEqual({ minInstanceCount: 0, maxInstanceCount: 1 });
  expect(body.configuration.privileged).toBe(false);
  expect(body.template.containers[0]!.resources).toEqual({ cpu: "0.2", memory: "512Mi" });
  expect(JSON.stringify(body)).not.toContain(config.keySecret);
  expect(() => containerPayload(config, name, "evil.invalid/image:latest", id)).toThrow();
});

it("rejects metadata/private health destinations and arbitrary paths", () => {
  for (const address of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "::1", "::ffff:127.0.0.1", "fe80::1"]) expect(isPublicAddress(address)).toBe(false);
  expect(isPublicAddress("8.8.8.8")).toBe(true); expect(isPublicAddress("2606:4700::1111")).toBe(true);
  expect(() => validateHealthPath("//evil.invalid")).toThrow(); expect(() => validateHealthPath("/x?url=evil")).toThrow();
});

it("pins a public GitHub source to a commit and safely extracts its archive", async () => {
  const pack = tar.pack(), chunks: Buffer[] = [];
  const read = (async () => { for await (const chunk of pack) chunks.push(chunk); })();
  for (const [name, body] of Object.entries({
    "repo-sha/package.json": JSON.stringify(manifest), "repo-sha/package-lock.json": JSON.stringify(lock),
    "repo-sha/app.mjs": "export default true", "repo-sha/.env": "SECRET=not-for-sandbox",
  })) pack.entry({ name }, body);
  pack.finalize(); await read;
  const sha = "a".repeat(40);
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ sha })))
    .mockResolvedValueOnce(new Response(gzipSync(Buffer.concat(chunks))));
  vi.stubGlobal("fetch", fetchMock);
  const job = path.join(root, "github"); await mkdir(job);
  const result = await prepareSource("https://github.com/test/repo", job, AbortSignal.timeout(5000));
  expect(result.identity).toBe(`github:test/repo@${sha}`);
  expect(fetchMock.mock.calls[1]![0]).toBe(`https://codeload.github.com/test/repo/tar.gz/${sha}`);
  await expect(stat(path.join(result.directory, ".env"))).rejects.toThrow();
  expect(fetchMock.mock.calls.every(([, options]) => !options.headers?.Authorization)).toBe(true);
});

it("cancels pending approval without publishing and cleans the worker", async () => {
  const deps = dependencies(); const controller = new AbortController();
  const result = deployProject(source, { signal: controller.signal, approve: async () => {
    controller.abort(); return false;
  } }, deps);
  await expect(result).rejects.toThrow();
  expect(deps.publishImage).not.toHaveBeenCalled(); expect(deps.runner.cleanup).toHaveBeenCalledOnce();
});

it("records cleanup failure and preserves a successfully deployed service", async () => {
  const deps = dependencies(); deps.runner.cleanup.mockRejectedValue(new Error("Docker unavailable"));
  await expect(deployProject(source, { approve: async () => true }, deps)).rejects.toThrow("Не удалось очистить");
  expect(deps.publisher.removeOwned).not.toHaveBeenCalled();
});

it("configures from analysis before building, keeps secrets out of review and journal", async () => {
  const deps = dependencies(); deps.runner.configure = vi.fn();
  const configure = vi.fn().mockResolvedValue({ port: 3000, profile: "standard", expectedRps: 20,
    env: { APP_TOKEN: "private-application-secret" }, buildEnv: { VITE_API_URL: "https://api.example.com" } });
  const approve = vi.fn().mockResolvedValue(true);
  const result = await deployProject(source, { configure, approve }, deps);
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({ providers: analysis.providers }), expect.any(Object), expect.any(AbortSignal));
  expect(deps.runner.configure).toHaveBeenCalledWith(expect.objectContaining({ port: 3000, profile: "standard" }));
  expect(deps.runner.configure.mock.invocationCallOrder[0]).toBeLessThan(deps.runner.collect.mock.invocationCallOrder[0]);
  const review = approve.mock.calls[0]![0];
  expect(review).toMatchObject({ port: 3000, resources: { cpu: "1", memory: "2Gi" }, environmentNames: ["APP_TOKEN"] });
  const journal = await readFile(path.join(jobsRoot, result.jobId, "job.json"), "utf8");
  expect(JSON.stringify(review) + journal).not.toContain("private-application-secret");
});

it("discovers environment names without collecting values or sending source text", async () => {
  await writeFile(path.join(source, "settings.js"), "const a = process.env.APP_TOKEN; const b = import.meta.env.VITE_API_URL; const c = process.env.PORT;");
  const directory = path.join(root, "scan"); await mkdir(directory);
  const prepared = await prepareSource(source, directory, AbortSignal.timeout(1000));
  expect(prepared.environmentVariables).toEqual([{ name: "APP_TOKEN", phase: "runtime" }, { name: "VITE_API_URL", phase: "build" }]);
});

it("cancels configuration before building and releases the job lock", async () => {
  const deps = dependencies();
  await expect(deployProject(source, { configure: async () => { throw new DeploymentCancelledError("cancelled"); } }, deps)).rejects.toThrow("cancelled");
  expect(deps.runner.execute.mock.calls.map((call: any[]) => call[0])).toEqual(["analyze"]);
  expect(deps.runner.cleanup).toHaveBeenCalledOnce(); expect(deps.publishImage).not.toHaveBeenCalled();
  await expect(stat(path.join(jobsRoot, "active.lock"))).rejects.toThrow();
});

it("invalid initial settings do not acquire or leak a deployment lock", async () => {
  await expect(deployProject(source, { settings: { port: 80 } }, dependencies())).rejects.toThrow();
  await expect(stat(path.join(jobsRoot, "active.lock"))).rejects.toThrow();
});
