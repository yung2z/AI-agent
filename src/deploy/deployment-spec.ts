import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { deploymentSettings, DeploymentSettingsSchema, type DeploymentSettings } from "./settings.js";
import { JOBS_ROOT, loadJobs, type DeploymentJob } from "./jobs.js";
import { readPrivateRecord, writePrivateRecord } from "../security/private-record.js";

const SpecSchema = z.strictObject({
  version: z.literal(1), source: z.string().min(1).max(4096),
  settings: DeploymentSettingsSchema, target: z.string().max(40),
});

/** Owner-only configuration. This directory is never read by model/history tools. */
export async function saveDeploymentSpec(jobDirectory: string, source: string, settings: DeploymentSettings, target: string): Promise<void> {
  const spec = SpecSchema.parse({ version: 1, source: source.startsWith("https://") ? source : path.resolve(source), settings, target });
  await writePrivateRecord(jobDirectory, "settings", spec);
}

export async function loadDeploymentSpec(directory: string, job: DeploymentJob) {
  try {
    const spec = SpecSchema.parse(await readPrivateRecord(directory, "settings"));
    return spec;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Old deployments predate the private spec. Recover public settings and ask for secrets again.
  const match = /^github:([\w.-]+)\/([\w.-]+)@[a-f0-9]{40}$/.exec(job.sourceIdentity ?? "");
  if (!match) throw new Error("У старого деплоя не сохранён источник. Повторно выберите исходный проект в интерактивном режиме, чтобы создать деплой с поддержкой обновлений.");
  const snapshot = JSON.parse(await readFile(path.join(directory, "project.json"), "utf8"));
  const previous = snapshot.configuration ?? {};
  const settings = deploymentSettings({
    kind: previous.kind, appDirectory: previous.appDirectory, port: previous.port,
    healthPath: previous.healthPath, profile: previous.profile, keepWarm: previous.keepWarm,
    purpose: previous.purpose, runtimeVersions: previous.runtimeVersionOverrides,
    ...(previous.staticDirectory ? { staticDirectory: previous.staticDirectory } : {}),
  });
  return { version: 1 as const, source: `https://github.com/${match[1]}/${match[2]}`, settings, target: "cloudru" };
}

export async function resolveDeployment(reference: string, root = JOBS_ROOT) {
  const normalized = reference.trim().replace(/\/+$/, "");
  const jobs = await loadJobs(root);
  let matches = jobs.filter(({ job }) => job.id === normalized || job.url?.replace(/\/+$/, "") === normalized || job.botUrl === normalized);
  if (!matches.length) throw new Error("Деплой с такой ссылкой или ID не найден в истории этого агента.");
  if (!matches.some(({ job }) => job.id === normalized)) {
    const activeRoots = new Set(jobs.filter(({ job }) => job.deployed && job.status === "completed" ||
      job.previousJobId && ["starting", "cleanup-required"].includes(job.status)).map(({ job }) => job.deploymentId ?? job.id));
    matches = matches.filter(({ job }) => activeRoots.has(job.deploymentId ?? job.id));
    if (!matches.length) throw new Error("Приложение остановлено или ещё не завершило деплой.");
  }
  const roots = new Set(matches.map(({ job }) => job.deploymentId ?? job.id));
  if (roots.size !== 1) throw new Error("Ссылке соответствуют разные приложения. Укажите ID деплоя из истории.");
  const rootId = [...roots][0]!;
  const interrupted = jobs.find(({ job }) => (job.deploymentId ?? job.id) === rootId && job.previousJobId &&
    ["starting", "cleanup-required"].includes(job.status));
  if (interrupted) throw new Error(`Предыдущее обновление не завершено. Выполните update-recover ${interrupted.job.id}.`);
  matches = jobs.filter(({ job }) => (job.deploymentId ?? job.id) === rootId && job.deployed && job.status === "completed");
  matches.sort((a, b) => b.job.createdAt - a.job.createdAt);
  if (!matches.length) throw new Error("Приложение остановлено или ещё не завершило деплой.");
  return matches[0]!;
}
