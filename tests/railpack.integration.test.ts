import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deployProject } from "../src/deploy/orchestrator.js";
import { runProcess } from "../src/sandbox/process.js";
import { loadJobs } from "../src/deploy/jobs.js";

it.skipIf(process.env.RUN_RAILPACK_TESTS !== "1")("executes real Railpack tests without agent secrets/socket, and a failing test prevents publication", async () => {
  const parent = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(path.join(parent, "agent-railpack-test-")));
  const source = path.join(root, "source"); await mkdir(source);
  for (const name of ["package.json", "package-lock.json", "app.mjs", "app.test.mjs"]) {
    await copyFile(path.resolve("examples/node-http", name), path.join(source, name));
  }
  const manifest = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
  manifest.scripts.test = "node --test app.test.mjs security.test.mjs";
  await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
  await writeFile(path.join(source, "security.test.mjs"), `
import assert from 'node:assert/strict';import {test} from 'node:test';import fs from 'node:fs';
test('no control-plane credentials or sockets',()=>{
  for(const name of ['CLOUDRU_KEY_SECRET','GIGACHAT_CREDENTIALS','LLM_API_KEY']) assert.equal(process.env[name],undefined);
  for(const name of ['/var/run/docker.sock','/run/user/1000/buildkit/buildkitd.sock','/host']) assert.equal(fs.existsSync(name),false);
});`);
  vi.stubEnv("CLOUDRU_KEY_SECRET", "parent-cloud-secret-sentinel");
  vi.stubEnv("GIGACHAT_CREDENTIALS", "parent-gigachat-secret-sentinel");
  vi.stubEnv("LLM_API_KEY", "parent-model-secret-sentinel");
  const publishImage = vi.fn(), publisher = { create: vi.fn(), publicUrl: vi.fn(), removeOwned: vi.fn() };
  let image: string | undefined;
  try {
    const result = await deployProject(source, { buildOnly: true }, { jobsRoot: path.join(root, "jobs"), publishImage, publisher });
    expect(result).toMatchObject({ mode: "build", tests: "passed" }); image = result.image;
    await writeFile(path.join(source, "security.test.mjs"), "throw new Error('intentional project test failure');");
    await expect(deployProject(source, { approve: async () => true }, {
      jobsRoot: path.join(root, "jobs"), publishImage, publisher,
    })).rejects.toThrow("Сборка образа Railpack / BuildKit");
    const failed = (await loadJobs(path.join(root, "jobs"))).find(({ job }) => job.status === "failed");
    expect(failed).toBeDefined();
    const failureLog = await readFile(path.join(failed!.directory, "build.log"), "utf8");
    await mkdir(path.resolve(".deploy-agent", "verification"), { recursive: true });
    await writeFile(path.resolve(".deploy-agent", "verification", "node-failing-test.log"), failureLog, { mode: 0o600 });
    const daemonLog = await readFile(path.join(failed!.directory, "builder-stderr.log"), "utf8").catch(() => "");
    await writeFile(path.resolve(".deploy-agent", "verification", "node-builder.log"), daemonLog, { mode: 0o600 });
    expect(failureLog).toContain("intentional project test failure");
    expect(publishImage).not.toHaveBeenCalled(); expect(publisher.create).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    if (image) await runProcess("docker", ["image", "rm", image]).catch(() => {});
    if (path.dirname(root) !== parent || !path.basename(root).startsWith("agent-railpack-test-")) throw new Error("Unsafe test cleanup");
    await rm(root, { recursive: true, force: true });
  }
}, 600_000);
