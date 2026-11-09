import { expect, it, vi } from "vitest";
import { cp, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deployProject } from "../src/deploy/orchestrator.js";
import { loadJobs } from "../src/deploy/jobs.js";

for (const stack of ["python-fastapi", "go-http"]) {
  it.skipIf(process.env.RUN_MULTISTACK_TESTS !== "1")(`${stack}: actual failing tests prevent image export and publication`, async () => {
    const parent = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(path.join(parent, "agent-multistack-")));
    const source = path.join(root, "source");
    const publishImage = vi.fn(), publisher = { create: vi.fn(), publicUrl: vi.fn(), removeOwned: vi.fn() };
    try {
      await cp(path.resolve("examples", stack), source, { recursive: true });
      if (stack === "python-fastapi") await writeFile(path.join(source, "tests/test_app.py"), "import unittest\nclass Failure(unittest.TestCase):\n    def test_fails(self):\n        self.fail('intentional Python test failure')\n");
      else await writeFile(path.join(source, "main_test.go"), 'package main\nimport "testing"\nfunc TestFailure(t *testing.T) { t.Fatal("intentional Go test failure") }\n');
      await expect(deployProject(source, { approve: async () => true }, { jobsRoot: path.join(root, "jobs"),
        config: { keyId: "unused", keySecret: "unused", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" },
        publishImage, publisher })).rejects.toThrow("Сборка образа Railpack / BuildKit");
      const failed = (await loadJobs(path.join(root, "jobs"))).find(({ job }) => job.status === "failed");
      expect(failed).toBeDefined();
      expect(await readFile(path.join(failed!.directory, "build.log"), "utf8")).toContain(stack === "python-fastapi" ? "intentional Python test failure" : "intentional Go test failure");
      expect(publishImage).not.toHaveBeenCalled(); expect(publisher.create).not.toHaveBeenCalled();
    } finally {
      if (path.dirname(root) !== parent || !path.basename(root).startsWith("agent-multistack-")) throw new Error("Unsafe test cleanup");
      await rm(root, { recursive: true, force: true });
    }
  }, 600_000);
}
