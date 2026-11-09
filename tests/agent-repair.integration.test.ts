import { expect, it, vi } from "vitest";
import { mkdtemp, realpath, mkdir, copyFile, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deployProject } from "../src/deploy/orchestrator.js";
import { runProcess } from "../src/sandbox/process.js";

it.skipIf(process.env.RUN_AGENT_REPAIR_TESTS !== "1")("rebuilds an immutable project after the operator corrects its actual HTTP port", async () => {
  const parent = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(path.join(parent, "agent-repair-test-")));
  const source = path.join(root, "source"); await mkdir(source);
  let image: string | undefined;
  const publishImage = vi.fn();
  try {
    for (const name of ["package.json", "package-lock.json"]) await copyFile(path.resolve("examples/node-http", name), path.join(source, name));
    await writeFile(path.join(source, "app.mjs"), "import http from 'node:http';http.createServer((_,r)=>r.end('ok')).listen(3000,'0.0.0.0',()=>console.log('listening on port 3000'));");
    await writeFile(path.join(source, "app.test.mjs"), "import {test} from 'node:test';import assert from 'node:assert/strict';test('no agent credentials',()=>assert.equal(process.env.CLOUDRU_KEY_SECRET,undefined));");
    const manifest = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
    manifest.scripts.test = "node --test app.test.mjs";
    await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
    const diagnose = vi.fn(async (evidence) => {
      expect(evidence.stage).toBe("health"); expect(evidence.logExcerpt).toContain("listening on port 3000");
      return { port: 3000 };
    });
    const result = await deployProject(source, { buildOnly: true, settings: { port: 8080 }, diagnose }, { jobsRoot: path.join(root, "jobs"), publishImage });
    image = result.image;
    expect(result).toMatchObject({ mode: "build", tests: "passed" });
    expect(diagnose).toHaveBeenCalledOnce(); expect(publishImage).not.toHaveBeenCalled();
  } finally {
    if (image) await runProcess("docker", ["image", "rm", image]).catch(() => {});
    if (path.dirname(root) !== parent || !path.basename(root).startsWith("agent-repair-test-")) throw new Error("Unsafe test cleanup");
    await rm(root, { recursive: true, force: true });
  }
}, 840_000);
