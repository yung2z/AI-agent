import { readFile } from "node:fs/promises";
import path from "node:path";
import { CloudruPublisher } from "../cloudru/deploy.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { ObjectStorage, loadObjectStorageConfig } from "../cloudru/object-storage.js";
import { staticFiles } from "./static-artifacts.js";
import { healthy } from "./health.js";
import { acquireDeployLock, loadJobs, saveJob, writeJournal, type DeploymentJob } from "./jobs.js";
import { loadDeploymentSpec } from "./deployment-spec.js";
import { startApplicationPreview } from "./local-preview.js";
import { loadComposeSnapshot } from "./compose-snapshot.js";
import { restoreComposeUpdate } from "./compose-update.js";
import { setTimeout as delay } from "node:timers/promises";
import { TelegramBot } from "../cloudru/telegram.js";

export async function publishedImage(directory: string, job: DeploymentJob): Promise<string> {
  if (job.image?.includes("@sha256:")) return job.image;
  const report = JSON.parse(await readFile(path.join(directory, "report.json"), "utf8"));
  if (typeof report.image !== "string" || !/@sha256:[a-f0-9]{64}$/.test(report.image)) throw new Error("Предыдущий образ не сохранён.");
  return report.image as string;
}

export async function recoverUpdate(jobId: string, rollback = false): Promise<void> {
  const release = await acquireDeployLock();
  let restoring: { directory: string; job: DeploymentJob } | undefined;
  try {
    const jobs = await loadJobs();
    const current = jobs.find(item => item.job.id === jobId);
    const previous = jobs.find(item => item.job.id === current?.job.previousJobId);
    if (!current || !previous || (!rollback && current.job.status === "completed") ||
      (rollback && (!current.job.deployed || current.job.status !== "completed")) ||
      (current.job.deploymentId ?? current.job.id) !== (previous.job.deploymentId ?? previous.job.id)) {
      throw new Error("Укажите ID прерванного обновления из истории.");
    }
    if (rollback) {
      restoring = current;
      current.job.status = "starting";
      await saveJob(current.directory, current.job);
    }
    const signal = AbortSignal.timeout(15 * 60000);
    if (await loadComposeSnapshot(previous.directory)) {
      await restoreComposeUpdate(current, previous, signal);
    } else if (current.job.deploymentTarget === "local-compose") {
      const spec = await loadDeploymentSpec(previous.directory, previous.job);
      const rootId = current.job.deploymentId!;
      const root = path.join(path.dirname(current.directory), rootId);
      if (spec.target !== "local-http" || !previous.job.image || !previous.job.url) throw new Error("Не сохранена предыдущая локальная конфигурация.");
      await startApplicationPreview({ id: rootId, directory: root, source: "", entrypoint: "", expiresAt: Date.now() + 180000 },
        previous.job.image, spec.settings, signal, console.error, { id: rootId, directory: root, url: previous.job.url });
      await writeJournal(path.join(current.directory, "update-state.json"), { status: "restored", previousJobId: previous.job.id });
    } else if (current.job.deploymentTarget === "s3") {
      const storage = new ObjectStorage(loadObjectStorageConfig());
      try {
        if (current.job.projectId !== storage.config.projectId) throw new Error("Восстановите исходный проект S3.");
        await storage.publish(current.job.deploymentId!, await staticFiles(path.join(previous.directory, "static")), signal, console.error);
        if (!await healthy(storage.url(current.job.deploymentId!), "/", signal)) throw new Error("Предыдущая версия S3 не прошла проверку.");
        await writeJournal(path.join(current.directory, "static-state.json"), { status: "restored", previousJobId: previous.job.id,
          rootId: current.job.deploymentId, projectId: storage.config.projectId, tenantId: storage.config.tenantId });
      } finally { storage.close(); }
    } else if (current.job.deploymentTarget === "container-apps") {
      const config = loadCloudruConfig();
      if (current.job.projectId !== config.projectId || current.job.registry !== config.registry || !current.job.service) throw new Error("Восстановите исходные проект и реестр приложения.");
      const spec = await loadDeploymentSpec(previous.directory, previous.job);
      const publisher = new CloudruPublisher(config);
      const ownerId = previous.job.serviceOwnerId ?? previous.job.id;
      const image = await publishedImage(previous.directory, previous.job);
      await publisher.update(current.job.service, image, ownerId, previous.job.id, signal, spec.settings);
      const url = await publisher.publicUrl(current.job.service, ownerId, signal);
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (url && await publisher.revisionReady(current.job.service, ownerId, image, signal) && await healthy(url, spec.settings.healthPath, signal)) { ready = true; break; }
        await delay(3000, undefined, { signal });
      }
      if (!ready) throw new Error("Предыдущая версия ещё не прошла HTTP-проверку. Повторите восстановление.");
      if (spec.settings.bot?.mode === "webhook") {
        const bot = spec.settings.bot;
        await new TelegramBot(spec.settings.env[bot.tokenVariable]!).setWebhook(url! + bot.webhookPath, spec.settings.env[bot.secretVariable]!, signal);
      }
      await writeJournal(path.join(current.directory, "update-state.json"), { status: "restored", previousJobId: previous.job.id });
    } else throw new Error("Тип обновления требует отдельного восстановления.");
    previous.job.deployed = true;
    previous.job.status = "completed";
    delete previous.job.replacedBy;
    await saveJob(previous.directory, previous.job);
    current.job.status = "cancelled";
    current.job.deployed = false;
    current.job.createAttempted = false;
    await saveJob(current.directory, current.job);
  } catch (error) {
    if (restoring) { restoring.job.status = "cleanup-required"; await saveJob(restoring.directory, restoring.job).catch(() => {}); }
    throw error;
  } finally { await release(); }
}
