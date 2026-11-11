import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComposeApplicationPlan } from "../src/deploy/compose-plan.js";

const mocks = vi.hoisted(() => ({
  root: `${process.cwd()}/.deploy-agent/resume-test-${process.pid}-${Date.now()}/jobs`,
  start: vi.fn(), cleanup: vi.fn(), process: vi.fn(),
}));
vi.mock("../src/deploy/jobs.js", async original => ({ ...await original<typeof import("../src/deploy/jobs.js")>(),
  JOBS_ROOT: mocks.root, acquireDeployLock: async () => async () => {} }));
vi.mock("../src/sandbox/process.js", () => ({ runProcess: mocks.process }));
vi.mock("../src/sandbox/docker-availability.js", () => ({ requireLinuxDocker: async () => {} }));
vi.mock("../src/deploy/kubernetes-cloud.js", () => ({ startManagedKubernetes: mocks.start, cleanupManagedKubernetes: mocks.cleanup }));
vi.mock("../src/cloudru/config.js", () => ({ loadCloudruConfig: () => ({ projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" }) }));
vi.mock("../src/deploy/kubernetes-cost.js", () => ({ prepareKubernetesDeployment: async () => ({
  config: { projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" },
  owner: { testHours: 2 }, planned: { hours: 2, totalKopecks: 100 }, monthly: { totalKopecks: 10000 }, digest: "a".repeat(64), assumptions: [],
}) }));

import { deployLocalCompose } from "../src/deploy/compose-local.js";
import { saveJob } from "../src/deploy/jobs.js";
import { prepareSource } from "../src/deploy/source.js";
import { saveComposeSnapshot, loadComposeSnapshot } from "../src/deploy/compose-snapshot.js";

let id: string, directory: string, source: string;
const images = { web: "deploy-agent-local:2a927a59-4fbc-43dd-9e74-236fa7779722", worker: "deploy-agent-local:17168671-053f-4992-ac70-c6f1eb303645" };
beforeEach(async () => {
  mocks.start.mockReset(); mocks.cleanup.mockReset(); mocks.process.mockReset();
  mocks.process.mockImplementation(async (command, args) => {
    if (command === "icacls" || command === "kubectl") return "{}";
    if (command === "docker" && args[0] === "image" && args[1] === "inspect") return "sha256:" + "b".repeat(64);
    throw new Error(`Unexpected rebuild command ${command} ${args[0]}`);
  });
  id = randomUUID(); directory = path.join(mocks.root, id); source = path.resolve(mocks.root, "..", "source-fixture");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "app.mjs"), "export default true;");
  const plan: ComposeApplicationPlan = { services: {
    web: { build: { context: "." }, environment: { KEEP: "yes" }, ports: [8080], dependsOn: [], dependencyConditions: {}, volumes: [] },
    worker: { kind: "worker", build: { context: "." }, environment: {}, ports: [], dependsOn: [], dependencyConditions: {}, volumes: [] },
  }, volumes: [] };
  const prepared = await prepareSource(source, directory, new AbortController().signal);
  await saveJob(directory, { id, status: "starting", createdAt: Date.now(), expiresAt: Date.now() + 7200000,
    deploymentTarget: "managed-kubernetes", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru",
    sourceIdentity: prepared.identity, snapshotHash: prepared.hash, createAttempted: true, deployed: false, publishAttempted: false });
  await saveComposeSnapshot(directory, { version: 1, source, target: "managed-kubernetes", entryService: "web", entryPort: 8080,
    healthPath: "/", plan, images, users: { web: "1000:1000", worker: "1000:1000" }, environments: { web: { KEEP: "yes" }, worker: {} }, overrides: {} });
});
afterEach(async () => {
  const base = path.resolve(mocks.root, "..");
  if (path.dirname(base) !== path.resolve(".deploy-agent") || !path.basename(base).startsWith("resume-test-")) throw new Error("Unsafe test cleanup");
  await rm(base, { recursive: true, force: true });
});

it("resumes with saved images and plan, then preserves cloud resources on an interruption", async () => {
  const planner = vi.fn();
  mocks.start.mockRejectedValue(new Error("temporary provider failure"));
  await expect(deployLocalCompose(source, { managedKubernetes: true, resumeJobId: id, prepareApplication: planner,
    approve: async () => true, approveInfrastructure: async () => true })).rejects.toThrow("temporary provider failure");
  expect(planner).not.toHaveBeenCalled();
  expect(mocks.start.mock.calls[0]?.[0]).toMatchObject({ images, entryService: "web", resuming: true });
  expect(mocks.cleanup).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")).status).toBe("cleanup-required");
});

it("rejects changed runtime settings before replacing the saved plan or touching the cloud", async () => {
  await expect(deployLocalCompose(source, { managedKubernetes: true, resumeJobId: id, runtimeEnvironment: { web: { KEEP: "changed" } },
    approve: async () => true, approveInfrastructure: async () => true })).rejects.toThrow("восстановите сохранённые");
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.cleanup).not.toHaveBeenCalled();
  expect((await loadComposeSnapshot(directory))?.environments.web?.KEEP).toBe("yes");
});

it("keeps the original test deadline when continuing a paid deployment", async () => {
  const filename = path.join(directory, "job.json");
  const job = JSON.parse(await readFile(filename, "utf8"));
  job.expiresAt = Date.now() - 1000;
  await writeFile(filename, JSON.stringify(job));
  await expect(deployLocalCompose(source, { managedKubernetes: true, resumeJobId: id })).rejects.toThrow("Срок разрешённого теста завершён");
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.cleanup).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(filename, "utf8")).expiresAt).toBe(job.expiresAt);
});
