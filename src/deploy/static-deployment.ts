import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ObjectStorage, loadObjectStorageConfig } from "../cloudru/object-storage.js";
import { fetchInfrastructureTariff, INFRASTRUCTURE_PRICE_SOURCES } from "../cloudru/infrastructure-pricing.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { loadDeploymentPolicy } from "../security/deployment-policy.js";
import type { DeploymentSettings } from "./settings.js";
import { exportStaticArtifacts, staticFiles } from "./static-artifacts.js";
import { estimateStaticSite, type StaticEstimate } from "./static-cost.js";
import { healthy } from "./health.js";
import { loadJobs, saveJob, writeJournal, type DeploymentJob } from "./jobs.js";
import { assertPeriodBudget } from "./user-budget.js";

export interface StaticReview { jobId: string; url: string; estimate: StaticEstimate; updating: boolean }

export async function deployStaticSite(input: {
  directory: string; job: DeploymentJob; settings: DeploymentSettings; image: string; signal: AbortSignal;
  previous?: { directory: string; job: DeploymentJob };
  approve: (review: StaticReview, signal: AbortSignal) => Promise<boolean>;
  progress: (message: string) => void;
}) {
  const { job, settings, signal, directory, previous, progress } = input;
  if (settings.kind !== "frontend" || settings.database || Object.keys(settings.env).length) {
    throw new Error("Для S3 нужен статический frontend без серверных runtime-переменных и БД. Укажите публичные переменные сборки или выберите контейнер.");
  }
  const config = loadObjectStorageConfig();
  const cloud = loadCloudruConfig();
  if (previous && (previous.job.projectId !== config.projectId || previous.job.deploymentTarget !== "s3")) throw new Error("Обновление S3 требует исходного проекта и типа размещения.");
  const policy = await loadDeploymentPolicy(cloud);
  if (!policy.allowedProjectIds.includes(config.projectId)) throw new Error("Политика запрещает проект S3.");
  const files = await exportStaticArtifacts(input.image, settings.staticDirectory, directory, signal);
  const previousFiles = previous ? await staticFiles(path.join(previous.directory, "static")) : undefined;
  const tariff = await fetchInfrastructureTariff(INFRASTRUCTURE_PRICE_SOURCES.objectStorage, signal);
  const scheduleKey = (value: typeof tariff) => JSON.stringify({ source: value.source, version: value.version,
    effectiveAt: value.effectiveAt, rates: [...value.rates].sort((a, b) => a.name.localeCompare(b.name)) });
  const previousBytes = previousFiles?.reduce((sum, file) => sum + file.bytes, 0);
  const estimate = estimateStaticSite(tariff, files.reduce((sum, file) => sum + file.bytes, 0), files.length, settings.staticTrafficGb, settings.staticRequests, config.storageClass, previousBytes, settings.budget?.periodHours);
  const checkBudget = (limit: number) => {
    assertPeriodBudget(estimate.periodKopecks + estimate.uploadKopecks, settings.budget);
    if (estimate.monthlyKopecks + estimate.uploadKopecks > Math.min(limit, job.monthlyBudgetRub ?? limit) * 100) throw new Error("Смета S3 превышает бюджет пользователя или политику владельца.");
  };
  checkBudget(policy.maxMonthlyInfrastructureRub);
  const rootId = previous?.job.deploymentId ?? previous?.job.id ?? job.id;
  const storage = new ObjectStorage(config);
  let mutationAttempted = false;
  try {
    const url = storage.url(rootId);
    if (!await input.approve({ jobId: job.id, url, estimate, updating: Boolean(previous) }, signal)) return undefined;
    const currentTariff = await fetchInfrastructureTariff(INFRASTRUCTURE_PRICE_SOURCES.objectStorage, signal);
    if (scheduleKey(currentTariff) !== scheduleKey(tariff)) throw new Error("Тариф S3 изменился после подтверждения. Получите новую смету.");
    checkBudget((await loadDeploymentPolicy(cloud)).maxMonthlyInfrastructureRub);
    const manifest = files.map(({ key, bytes, sha256 }) => ({ key, bytes, sha256 }));
    job.deploymentTarget = "s3"; job.deploymentId = rootId; job.projectId = config.projectId;
    job.monthlyInfrastructureKopecks = estimate.monthlyKopecks;
    if (settings.budget) job.budget = settings.budget;
    job.planDigest = createHash("sha256").update(JSON.stringify({ rootId, manifest, estimate })).digest("hex");
    job.createAttempted = !previous;
    await saveJob(directory, job);
    await writeJournal(path.join(directory, "static-state.json"), {
      rootId, projectId: config.projectId, tenantId: config.tenantId, status: "publishing", manifest,
      previousJobId: previous?.job.id ?? null,
    });
    mutationAttempted = true;
    if (!previous) await storage.create(rootId, signal);
    progress("Публикуем статический сайт в S3");
    await storage.publish(rootId, files, signal, progress);
    if (!await healthy(url, "/", signal)) throw new Error("Опубликованный S3-сайт не прошёл HTTPS-проверку.");
    const keep = new Set([...files, ...(previousFiles ?? [])].map(file => file.key));
    const stale = new Set<string>();
    for (const older of await loadJobs(path.dirname(directory))) {
      if (older.job.id === job.id || (older.job.deploymentId ?? older.job.id) !== rootId) continue;
      const state = await readFile(path.join(older.directory, "static-state.json"), "utf8")
        .then(value => JSON.parse(value)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      for (const item of state?.manifest ?? []) if (typeof item.key === "string" && !keep.has(item.key)) stale.add(item.key);
    }
    if (stale.size) await storage.deleteKeys(rootId, [...stale], signal);
    await writeJournal(path.join(directory, "static-report.json"), { url, estimate, manifest, checks: { https: "passed" } });
    await writeJournal(path.join(directory, "static-state.json"), {
      rootId, projectId: config.projectId, tenantId: config.tenantId, status: "completed", manifest,
      previousJobId: previous?.job.id ?? null,
    });
    job.createAttempted = true;
    return { url, estimate };
  } catch (error) {
    if (previous && mutationAttempted) {
      try {
        await storage.publish(rootId, await staticFiles(path.join(previous.directory, "static")), AbortSignal.timeout(120000), progress);
        if (!await healthy(storage.url(rootId), "/", AbortSignal.timeout(15000))) throw new Error("Предыдущая версия ещё не готова.");
        await writeJournal(path.join(directory, "static-state.json"), { rootId, projectId: config.projectId,
          tenantId: config.tenantId, status: "restored", previousJobId: previous.job.id });
      } catch {
        job.status = "cleanup-required";
        await saveJob(directory, job);
        throw new Error("Обновление S3 прервано, требуется восстановить предыдущую версию через update-recover.");
      }
    } else if (mutationAttempted) {
      try { await storage.remove(rootId, AbortSignal.timeout(120000)); job.createAttempted = false; }
      catch { job.status = "cleanup-required"; await saveJob(directory, job); }
    }
    throw error;
  } finally { storage.close(); }
}

export async function cleanupStaticSite(directory: string, job: DeploymentJob): Promise<void> {
  const state = JSON.parse(await readFile(path.join(directory, "static-state.json"), "utf8"));
  const config = loadObjectStorageConfig();
  const rootId = job.deploymentId ?? job.id;
  if (state.rootId !== rootId || state.projectId !== config.projectId || state.tenantId !== config.tenantId) throw new Error("Для очистки S3 нужны исходные проект и тенант.");
  const storage = new ObjectStorage(config);
  try { await storage.remove(rootId, AbortSignal.timeout(120000)); }
  finally { storage.close(); }
  job.deployed = false; job.createAttempted = false; job.status = "cancelled";
  await saveJob(directory, job);
}
