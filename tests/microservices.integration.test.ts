import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { runProcess } from "../src/sandbox/process.js";
import { cleanupLocalCompose } from "../src/deploy/compose-local.js";
import { stopLocalKubernetes } from "../src/deploy/kubernetes-local.js";
import { watchCycle, type WatchState } from "../src/deploy/watch.js";
import type { DeploymentJob } from "../src/deploy/jobs.js";

const projectRoot = process.cwd();
const example = path.join(projectRoot, "examples", "microservices");
const tsxCli = path.join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
const tempDirs: string[] = [];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function removeTestDirectory(directory: string): Promise<void> {
  if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("deploy-agent-microservices-")) throw new Error("Unsafe integration test cleanup");
  await rm(directory, { recursive: true, force: true });
}

async function assertTaskFlow(url: string): Promise<string> {
  const page = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Пять сервисов работают вместе");
  const created = await fetch(`${url}/api/tasks`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  expect(created.status).toBe(202);
  const task = await created.json() as { id: string };
  expect(task.id).toMatch(/^[a-f0-9-]{36}$/);
  let completed: { status: string; result?: string } | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${url}/api/tasks/${task.id}`, { signal: AbortSignal.timeout(5_000) });
    expect(response.status).toBe(200);
    const state = await response.json() as { status: string; result?: string };
    if (state.status === "completed") { completed = state; break; }
    await wait(500);
  }
  expect(completed).toMatchObject({ status: "completed", result: "frontend → API → queue → worker → PostgreSQL" });
  return task.id;
}

async function assertWorkerEgressBlocked(target: "local-compose" | "local-kubernetes", jobId: string): Promise<void> {
  const probe = "fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(2)).catch(()=>process.exit(0))";
  if (target === "local-compose") {
    const container = await runProcess("docker", ["ps", "-q", "--filter", `label=deploy-agent.compose-job=${jobId}`, "--filter", "name=worker"], { timeoutMs: 15_000 });
    expect(container).toMatch(/^[a-f0-9]{12,64}$/);
    await runProcess("docker", ["exec", container, "node", "-e", probe], { timeoutMs: 10_000, label: "Проверка изоляции сети worker" });
    return;
  }
  const namespace = `agent-${jobId}`;
  const kubeconfig = path.join(projectRoot, ".deploy-agent", "jobs", jobId, "kubeconfig");
  const pod = await runProcess("kubectl", ["--kubeconfig", kubeconfig, "--namespace", namespace, "get", "pods", "-l", "app.kubernetes.io/name=worker", "-o", "jsonpath={.items[0].metadata.name}"], { timeoutMs: 15_000 });
  expect(pod).toMatch(/^[a-z0-9-]+$/);
  await runProcess("kubectl", ["--kubeconfig", kubeconfig, "--namespace", namespace, "exec", pod, "--", "node", "-e", probe], { timeoutMs: 10_000, label: "Проверка изоляции сети worker" });
}

async function runMicroservices(target: "local-compose" | "local-kubernetes"): Promise<void> {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "deploy-agent-microservices-"));
  tempDirs.push(tempDirectory);
  const runtimeFile = path.join(tempDirectory, "runtime-env.json");
  const source = path.join(tempDirectory, "source");
  await cp(example, source, { recursive: true });
  const stderrFile = path.join(tempDirectory, "cli-stderr.log");
  const dbPassword = randomBytes(24).toString("hex");
  const databaseUrl = `postgres://app:${dbPassword}@db:5432/app`;
  const startedAt = Date.now();
  let jobId: string | undefined;
  try {
    await writeFile(runtimeFile, JSON.stringify({
      api: { DATABASE_URL: databaseUrl }, worker: { DATABASE_URL: databaseUrl }, db: { POSTGRES_PASSWORD: dbPassword },
    }), { mode: 0o600 });
    const stdout = await runProcess(process.execPath, [tsxCli, path.join(projectRoot, "src", "main.ts"), "deploy", source,
      "--target", target, "--runtime-env-file", runtimeFile, "--service", "frontend", "--port", "8080", "--yes", "--json"],
    { cwd: projectRoot, timeoutMs: 30 * 60_000, maxBytes: 1024 * 1024, stderrFile, label: `Полный запуск microservices на ${target}` });
    const result = JSON.parse(stdout) as { jobId: string; status: string; url: string; services: string[] };
    jobId = result.jobId;
    expect(result.status).toBe("completed");
    expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(result.services).toEqual(["frontend", "api", "worker", "queue", "db"]);
    expect(await (await fetch(result.url)).text()).not.toContain("версия 2");
    const taskId = await assertTaskFlow(result.url);
    await assertWorkerEgressBlocked(target, jobId);

    const jobDirectory = path.join(projectRoot, ".deploy-agent", "jobs", jobId);
    const job = JSON.parse(await readFile(path.join(jobDirectory, "job.json"), "utf8")) as { deploymentTarget?: string; createdAt?: number };
    expect(job.deploymentTarget).toBe(target);
    expect(job.createdAt).toBeGreaterThanOrEqual(startedAt);
    const runtimeCompose = await readFile(path.join(jobDirectory, "compose.runtime.json")).catch(() => undefined);
    expect(runtimeCompose).toBeUndefined();
    for (const filename of ["job.json", "application.json", "kubernetes.json"]) {
      const contents = await readFile(path.join(jobDirectory, filename), "utf8").catch(() => "");
      expect(contents).not.toContain(dbPassword);
    }
    if (process.env.RUN_UPDATE_TESTS === "1") {
      const frontend = path.join(source, "frontend", "server.mjs");
      const original = await readFile(frontend, "utf8");
      await writeFile(frontend, original.replace("Пять сервисов работают вместе", "Пять сервисов работают вместе · версия 2"));
      let output = "";
      const watchState: WatchState = { failures: 0, healthy: null, attemptedSha: null, rolledBackJobId: null };
      const deployed = JSON.parse(await readFile(path.join(jobDirectory, "job.json"), "utf8")) as DeploymentJob;
      // Simulate the GitHub head advancing. The update itself uses the real CLI and changed local source.
      await watchCycle({ ...deployed, sourceIdentity: `github:fixture/application@${"a".repeat(40)}` }, watchState, { autoUpdate: true }, {
        check: async () => (await fetch(result.url)).ok,
        head: async () => "b".repeat(40),
        update: async () => {
          output = await runProcess(process.execPath, [tsxCli, path.join(projectRoot, "src", "main.ts"), "update", result.url, "--yes", "--no-llm"],
            { cwd: projectRoot, timeoutMs: 20 * 60_000, stderrFile: path.join(tempDirectory, "update-stderr.log"), label: "Автообновление работающего приложения" });
        },
        rollback: async () => { throw new Error("Unexpected rollback"); },
        emit: async () => {},
        save: () => writeFile(path.join(tempDirectory, "watch-state.json"), JSON.stringify(watchState)),
      });
      expect(watchState.attemptedSha).toBe("b".repeat(40));
      const updated = JSON.parse(output) as { jobId: string; status: string; url: string };
      expect(updated.status).toBe("completed");
      expect(updated.url).toBe(result.url);
      expect(await (await fetch(result.url)).text()).toContain("версия 2");
      expect(await (await fetch(`${result.url}/api/tasks/${taskId}`)).json()).toMatchObject({ status: "completed" });
      await assertTaskFlow(result.url);
      await assertWorkerEgressBlocked(target, jobId);
      const invalidRuntime = path.join(tempDirectory, "invalid-runtime.json");
      await writeFile(invalidRuntime, JSON.stringify({ frontend: { PORT: "invalid" } }), { mode: 0o600 });
      await expect(runProcess(process.execPath, [tsxCli, path.join(projectRoot, "src", "main.ts"), "update", result.url,
        "--runtime-env-file", invalidRuntime, "--yes", "--no-llm"],
      { cwd: projectRoot, timeoutMs: 10 * 60_000, stderrFile: path.join(tempDirectory, "rollback-stderr.log"), label: "Проверка возврата рабочей версии" })).rejects.toThrow();
      expect(await (await fetch(result.url)).text()).toContain("версия 2");
      expect(await (await fetch(`${result.url}/api/tasks/${taskId}`)).json()).toMatchObject({ status: "completed" });
      await runProcess(process.execPath, [tsxCli, path.join(projectRoot, "src", "main.ts"), "watch", result.url, "--once"],
        { cwd: projectRoot, timeoutMs: 30_000, label: "Проверка наблюдения за приложением" });
      await runProcess(process.execPath, [tsxCli, path.join(projectRoot, "src", "main.ts"), "rollback", result.url, "--yes"],
        { cwd: projectRoot, timeoutMs: 5 * 60_000, stderrFile: path.join(tempDirectory, "manual-rollback-stderr.log"), label: "Откат предыдущей версии" });
      expect(await (await fetch(result.url)).text()).not.toContain("версия 2");
      expect(await (await fetch(`${result.url}/api/tasks/${taskId}`)).json()).toMatchObject({ status: "completed" });
    }
  } catch (error) {
    const updateLog = await readFile(path.join(tempDirectory, "update-stderr.log"), "utf8").catch(() => "");
    if (updateLog) console.error(updateLog.slice(-6000).split(dbPassword).join("[REDACTED]"));
    if (!jobId) {
      const diagnostics = await readFile(stderrFile, "utf8").catch(() => "");
      jobId = /Задание ([a-f0-9-]{36})\./.exec(diagnostics)?.[1];
    }
    if (jobId) {
      const jobPath = path.join(projectRoot, ".deploy-agent", "jobs", jobId, "job.json");
      const job = JSON.parse(await readFile(jobPath, "utf8").catch(() => "null")) as { deploymentTarget?: string; createdAt?: number } | null;
      if (job?.deploymentTarget === target && (job.createdAt ?? 0) >= startedAt) {
        if (target === "local-compose") await cleanupLocalCompose(jobId, true).catch(() => {});
        else await stopLocalKubernetes(jobId).catch(() => {});
      }
    }
    throw error;
  } finally {
    if (jobId) {
      const jobPath = path.join(projectRoot, ".deploy-agent", "jobs", jobId, "job.json");
      const owned = JSON.parse(await readFile(jobPath, "utf8").catch(() => "null")) as { deploymentTarget?: string; createdAt?: number } | null;
      if (owned?.deploymentTarget === target && (owned.createdAt ?? 0) >= startedAt) {
        if (target === "local-compose") await cleanupLocalCompose(jobId, true);
        else await stopLocalKubernetes(jobId);
      }
    }
    await removeTestDirectory(tempDirectory);
  }
}

describe("microservices deployment integration (opt-in)", () => {
  it.skipIf(process.env.RUN_MICROSERVICES_TESTS !== "1")("runs Compose services through the worker and PostgreSQL, blocks worker egress, and cleans up", async () => {
    await runMicroservices("local-compose");
  }, 30 * 60_000);

  it.skipIf(process.env.RUN_KUBERNETES_TESTS !== "1")("runs Kubernetes services through the worker and PostgreSQL, blocks worker egress, and cleans up", async () => {
    await runMicroservices("local-kubernetes");
  }, 30 * 60_000);
});

afterAll(async () => { await Promise.all(tempDirs.map(removeTestDirectory)); });
