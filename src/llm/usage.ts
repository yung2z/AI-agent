import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { writeJournal } from "../deploy/jobs.js";

const directory = path.resolve(".deploy-agent", "llm-usage");
const count = z.number().int().nonnegative();
const usageSchema = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  total_tokens: count,
});
const runSchema = z.object({
  id: z.uuid(),
  finishedAt: z.iso.datetime(),
  status: z.enum(["deployed", "unpublished", "error"]),
  jobId: z.uuid().optional(),
  benchmarkId: z.uuid().optional(),
  elapsedSeconds: z.number().nonnegative().optional(),
  buildOnly: z.boolean(),
  requests: count,
  measuredRequests: count,
  inputTokens: count,
  outputTokens: count,
  totalTokens: count,
});
type Run = z.infer<typeof runSchema>;
const activeRun = new AsyncLocalStorage<Run>();

export function countModelRequest(): void {
  const run = activeRun.getStore();
  if (run) run.requests++;
}

export function recordModelUsage(response: unknown): void {
  const run = activeRun.getStore();
  if (!run) return;
  const parsed = z.object({ usage: usageSchema }).safeParse(response);
  if (!parsed.success) return;
  const usage = parsed.data.usage;
  run.measuredRequests++;
  run.inputTokens += usage.prompt_tokens;
  run.outputTokens += usage.completion_tokens;
  run.totalTokens += usage.total_tokens;
}

export async function trackDeploymentUsage(buildOnly: boolean, action: () => Promise<string | undefined>): Promise<void> {
  const startedAt = performance.now();
  const benchmarkId = z.uuid().safeParse(process.env.DEPLOY_AGENT_BENCHMARK_ID);
  const run: Run = {
    id: randomUUID(), finishedAt: new Date().toISOString(), status: "unpublished", buildOnly,
    ...(benchmarkId.success ? { benchmarkId: benchmarkId.data } : {}),
    requests: 0, measuredRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
  };
  try {
    const jobId = await activeRun.run(run, action);
    if (jobId) {
      run.jobId = jobId;
      run.status = "deployed";
    }
  } catch (error) {
    run.status = "error";
    throw error;
  } finally {
    run.finishedAt = new Date().toISOString();
    run.elapsedSeconds = (performance.now() - startedAt) / 1000;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeJournal(path.join(directory, `${run.id}.json`), run);
    } catch {
      console.error("Не удалось сохранить статистику токенов.");
    }
  }
}

export async function readDeploymentUsage() {
  const files = await readdir(directory).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const runs: Run[] = [];
  for (const file of files) {
    if (!z.uuid().safeParse(path.basename(file, ".json")).success || !file.endsWith(".json")) continue;
    const parsed = runSchema.safeParse(JSON.parse(await readFile(path.join(directory, file), "utf8")));
    if (parsed.success) runs.push(parsed.data);
  }
  runs.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  const measured = runs.filter(run => run.status === "deployed" && !run.buildOnly &&
    run.requests > 0 && run.requests === run.measuredRequests);
  const averageTokens = measured.length
    ? Math.round(measured.reduce((sum, run) => sum + run.totalTokens, 0) / measured.length)
    : null;
  return { averageTokens, sampleSize: measured.length, runs };
}
