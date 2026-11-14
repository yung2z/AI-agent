import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ root: "", remove: vi.fn(), cluster: vi.fn(), operationFinished: vi.fn(),
  existingCluster: vi.fn(), removeWorkers: vi.fn(), removeCluster: vi.fn(),
  projectId: "1ab32eaa-e397-41a4-bd24-4a118299a423", registry: "example.cr.cloud.ru" }));
vi.mock("../src/deploy/jobs.js", async original => {
  const [{ mkdtempSync }, { tmpdir }, { default: pathModule }] = await Promise.all([import("node:fs"), import("node:os"), import("node:path")]);
  fixtures.root = mkdtempSync(pathModule.join(tmpdir(), "deploy-agent-k8s-cleanup-"));
  return { ...await original<typeof import("../src/deploy/jobs.js")>(), JOBS_ROOT: fixtures.root };
});
vi.mock("../src/cloudru/config.js", () => ({ loadCloudruConfig: () => ({ projectId: fixtures.projectId, registry: fixtures.registry }) }));
vi.mock("../src/cloudru/registry.js", () => ({ removeRegistryArtifact: fixtures.remove }));
vi.mock("../src/cloudru/kubernetes.js", () => ({ ManagedKubernetes: class {
  ownedCluster = fixtures.cluster;
  operationFinished = fixtures.operationFinished;
  existingCluster = fixtures.existingCluster;
  removeWorkers = fixtures.removeWorkers;
  remove = fixtures.removeCluster;
} }));
import { cleanupManagedKubernetes } from "../src/deploy/kubernetes-cloud.js";

const id = "94f65432-1524-4219-ab45-51d73252a127";
const first = "3525876c-d299-42b9-bcf6-6e404042e819", second = "7892a00b-ac54-4d56-abcd-41428d851c43";
let directory: string;
beforeEach(async () => {
  vi.clearAllMocks(); fixtures.cluster.mockResolvedValue(undefined); fixtures.operationFinished.mockResolvedValue(false);
  fixtures.removeWorkers.mockResolvedValue(undefined);
  directory = path.join(fixtures.root, id); await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "job.json"), JSON.stringify({ id, createdAt: Date.now(), expiresAt: Date.now(), status: "starting",
    deploymentTarget: "managed-kubernetes", projectId: fixtures.projectId, registry: fixtures.registry, createAttempted: true }));
  await writeFile(path.join(directory, "kubernetes-state.json"), JSON.stringify({ jobId: id, projectId: fixtures.projectId, registry: fixtures.registry,
    clusterAttempted: false, namespaceAttempted: false, artifactIds: [first, second] }));
});

it("cleans up only job-owned workers and images in an existing customer cluster", async () => {
  const clusterId = "bc69d6c5-1def-4e4c-b898-7692e4f6fead";
  fixtures.existingCluster.mockResolvedValue({ id: clusterId, projectId: fixtures.projectId, name: "customer-cluster", status: "OBJECT_STATUS_RUNNING" });
  const filename = path.join(directory, "kubernetes-state.json");
  const state = JSON.parse(await readFile(filename, "utf8"));
  Object.assign(state, { clusterOwnership: "existing", clusterId, workerPoolAttempted: true, clusterVerified: true });
  await writeFile(filename, JSON.stringify(state));
  await cleanupManagedKubernetes(id);
  expect(fixtures.removeWorkers).toHaveBeenCalledWith(expect.objectContaining({ id: clusterId }), id, expect.any(AbortSignal));
  expect(fixtures.removeCluster).not.toHaveBeenCalled();
  expect(fixtures.cluster).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(filename, "utf8"))).toMatchObject({ clusterOwnership: "existing", workerPoolAttempted: false, artifactIds: [] });
});
afterAll(async () => { await rm(fixtures.root, { recursive: true, force: true }); });
it("journals partial image cleanup so a retry removes only remaining artifacts", async () => {
  fixtures.remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(cleanupManagedKubernetes(id)).rejects.toThrow("provider unavailable");
  const state = JSON.parse(await readFile(path.join(directory, "kubernetes-state.json"), "utf8"));
  expect(state.artifactIds).toEqual([second]);
  expect(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")).status).toBe("cleanup-required");
  fixtures.remove.mockResolvedValue(undefined);
  await cleanupManagedKubernetes(id);
  expect(fixtures.remove.mock.calls.map(call => call[1])).toEqual([first, second, second]);
  expect(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")).status).toBe("cancelled");
});
it("retains cleanup-required when a create request has an unknown outcome", async () => {
  const filename = path.join(directory, "kubernetes-state.json");
  const state = JSON.parse(await readFile(filename, "utf8")); state.clusterAttempted = true;
  await writeFile(filename, JSON.stringify(state));
  await expect(cleanupManagedKubernetes(id)).rejects.toThrow(/Результат создания кластера пока неизвестен/);
  expect(fixtures.remove).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")).status).toBe("cleanup-required");
});
it("requires an explicit data purge for a permanent application", async () => {
  const filename = path.join(directory, "kubernetes-state.json");
  const state = JSON.parse(await readFile(filename, "utf8"));
  state.namespaceAttempted = true; state.hasPersistentData = true;
  await writeFile(filename, JSON.stringify(state));
  fixtures.cluster.mockResolvedValue({ id: first });
  await expect(cleanupManagedKubernetes(id)).rejects.toThrow(/--purge-data/);
  expect(fixtures.remove).not.toHaveBeenCalled();
});
it("cleans a build-only job without calling provider APIs", async () => {
  await rm(path.join(directory, "kubernetes-state.json"));
  const filename = path.join(directory, "job.json");
  const job = JSON.parse(await readFile(filename, "utf8")); job.createAttempted = false;
  await writeFile(filename, JSON.stringify(job));
  await cleanupManagedKubernetes(id);
  expect(fixtures.cluster).not.toHaveBeenCalled();
  expect(fixtures.remove).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(filename, "utf8")).status).toBe("cancelled");
});
