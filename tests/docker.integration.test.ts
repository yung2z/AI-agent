import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { LocalDockerRunner } from "../src/sandbox/local-docker.js";

it.skipIf(process.env.RUN_DOCKER_TESTS !== "1")("isolates build scripts from secrets, network, host files and Docker socket", async () => {
  const parent = await realpath(tmpdir());
  const directory = await realpath(await mkdtemp(path.join(parent, "agent-docker-test-")));
  const source = path.join(directory, "source"); await mkdir(source);
  const scripts = { test: "node --test security.test.mjs" };
  await writeFile(path.join(source, "package.json"), JSON.stringify({ name: "sandbox-test", version: "1.0.0", engines: { node: "22.23.4" }, scripts }));
  await writeFile(path.join(source, "package-lock.json"), JSON.stringify({ name: "sandbox-test", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "sandbox-test", version: "1.0.0", engines: { node: "22.23.4" } } } }));
  await writeFile(path.join(source, "security.test.mjs"), `
import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
test('sandbox boundary',async()=>{
  for(const key of ['CLOUDRU_KEY_SECRET','GIGACHAT_CREDENTIALS','LLM_API_KEY'])assert.equal(process.env[key],undefined);
  assert.equal(fs.existsSync('/var/run/docker.sock'),false);
  assert.equal(fs.existsSync('/host'),false);
  assert.throws(()=>fs.writeFileSync('/etc/agent-security-proof','x'));
  await assert.rejects(fetch('http://169.254.169.254',{signal:AbortSignal.timeout(700)}));
  await assert.rejects(fetch('http://1.1.1.1',{signal:AbortSignal.timeout(700)}));
});`);
  const runner = new LocalDockerRunner(); const signal = AbortSignal.timeout(120_000);
  vi.stubEnv("CLOUDRU_KEY_SECRET", "parent-secret-sentinel");
  vi.stubEnv("GIGACHAT_CREDENTIALS", "parent-gigachat-sentinel");
  vi.stubEnv("LLM_API_KEY", "parent-model-sentinel");
  try {
    await runner.create({ id: randomUUID(), directory, source, entrypoint: "app.js", expiresAt: Date.now() + 120_000 }, signal);
    await runner.execute("analyze", signal); await runner.execute("dependencies", signal); await runner.execute("build-test", signal);
    expect((await runner.analysis(signal)).providers).toContain("node");
  } finally {
    await runner.cleanup();
    vi.unstubAllEnvs();
    if (path.dirname(directory) !== parent || !path.basename(directory).startsWith("agent-docker-test-")) throw new Error("Unsafe cleanup");
    await rm(directory, { recursive: true, force: true });
  }
}, 150_000);
