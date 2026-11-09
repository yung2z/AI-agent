import { expect, it, vi } from "vitest";
import { cleanupDeployments } from "../src/deploy/orchestrator.js";
import { loadJobs } from "../src/deploy/jobs.js";
import { cleanupLocalCompose } from "../src/deploy/compose-local.js";
import { stopLocalKubernetes } from "../src/deploy/kubernetes-local.js";

vi.mock("../src/deploy/compose-local.js", async (original) => ({
  ...await original<typeof import("../src/deploy/compose-local.js")>(), cleanupLocalCompose: vi.fn(async () => {}),
}));
vi.mock("../src/deploy/kubernetes-local.js", async (original) => ({
  ...await original<typeof import("../src/deploy/kubernetes-local.js")>(), stopLocalKubernetes: vi.fn(async () => {}),
}));

vi.mock("../src/deploy/jobs.js", async (original) => ({
  ...await original<typeof import("../src/deploy/jobs.js")>(),
  acquireDeployLock: vi.fn(async () => async () => {}),
  cleanupExpiredContainers: vi.fn(async () => {}),
  loadJobs: vi.fn(),
}));

for (const target of ["local-compose", "local-kubernetes"] as const) {
  it(`keeps ${target} data outside automatic cleanup and dispatches an explicit application cleanup`, async () => {
    const id = "d4dd87cf-0343-4939-8b5d-6b0cbda57b93";
    vi.mocked(loadJobs).mockResolvedValue([{ directory: "unused", job: {
      id, deploymentTarget: target, createdAt: 0, expiresAt: 0, status: "failed",
      deployed: false, createAttempted: false, publishAttempted: false,
    } }]);
    await expect(cleanupDeployments()).resolves.toEqual({ cleaned: [] });
    await expect(cleanupDeployments(id)).resolves.toEqual({ cleaned: [id] });
    if (target === "local-compose") {
      expect(cleanupLocalCompose).toHaveBeenCalledWith(id, false);
      await cleanupDeployments(id, true);
      expect(cleanupLocalCompose).toHaveBeenLastCalledWith(id, true);
    } else expect(stopLocalKubernetes).toHaveBeenCalledWith(id);
  });
}
