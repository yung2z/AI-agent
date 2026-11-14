import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it } from "vitest";
import { resolveDeployment } from "../src/deploy/deployment-spec.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it("resolves a reused local URL to its active application and blocks an interrupted update", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-reference-test-"));
  directories.push(root);
  const url = "http://127.0.0.1:32780";
  const oldId = randomUUID();
  const activeId = randomUUID();
  const pendingId = randomUUID();
  async function save(id: string, status: string, deployed: boolean, extra = {}) {
    const directory = path.join(root, id);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "job.json"), JSON.stringify({ id, status, deployed, url, createdAt: Date.now(), expiresAt: Date.now() + 60000, ...extra }));
  }
  await save(oldId, "cancelled", false);
  await save(activeId, "completed", true);
  expect((await resolveDeployment(url, root)).job.id).toBe(activeId);
  await expect(resolveDeployment(oldId, root)).rejects.toThrow(/остановлено/);
  await save(pendingId, "cleanup-required", false, { deploymentId: activeId, previousJobId: activeId });
  await expect(resolveDeployment(url, root)).rejects.toThrow(`update-recover ${pendingId}`);
});
