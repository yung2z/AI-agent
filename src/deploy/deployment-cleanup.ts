import { removeSandboxContainer } from "../sandbox/local-docker.js";
import { runProcess } from "../sandbox/process.js";
import { CloudruPublisher } from "../cloudru/deploy.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { removeRegistryArtifact } from "../cloudru/registry.js";
import { cleanupManagedKubernetes, expiredManagedKubernetesTest } from "./kubernetes-cloud.js";
import { acquireDeployLock, cleanupExpiredContainers, cleanupWorkspace, loadJobs, saveJob } from "./jobs.js";
import { cleanupLocalCompose } from "./compose-local.js";
import { stopLocalKubernetes } from "./kubernetes-local.js";
import { loadDeploymentSpec } from "./deployment-spec.js";
import { cleanupStaticSite } from "./static-deployment.js";
import { TelegramBot } from "../cloudru/telegram.js";
import { cleanupTelegramEgress } from "../sandbox/telegram-egress.js";

export async function cleanupDeployments(jobId?: string, purgeData = false): Promise<{ cleaned: string[] }> {
  const release = await acquireDeployLock();
  try {
    await cleanupExpiredContainers();
    const jobs = await loadJobs(); const cleaned: string[] = [];
    const requested = jobId ? jobs.find(item => item.job.id === jobId) : undefined;
    if (requested?.job.previousJobId && !requested.job.deployed && requested.job.status !== "completed") {
      throw new Error(`Это прерванное обновление. Выполните update-recover ${requested.job.id}, затем удаляйте приложение по ID работающей версии.`);
    }
    const requestedRoot = requested ? requested.job.deploymentId ?? requested.job.id : undefined;
    for (const { directory, job } of jobs) {
      const expiredKubernetes = !jobId && job.deploymentTarget === "managed-kubernetes" && job.expiresAt <= Date.now() && await expiredManagedKubernetesTest(job.id);
      if (jobId ? (job.deploymentId ?? job.id) !== requestedRoot : !expiredKubernetes && (job.deployed || job.status === "completed" || job.expiresAt > Date.now())) continue;
      if (job.previousJobId && !job.deployed && job.status !== "completed") continue;
      if(job.deploymentTarget==='vm')throw new Error(`Задание ${job.id} использует VM. Проверьте ресурсы командой infrastructure-status ${job.id}; очистка выполняется через infrastructure-cleanup.`);
      if (job.deploymentTarget === "s3") {
        await cleanupStaticSite(directory, job);
        cleaned.push(job.id);
        continue;
      }
      if (job.deploymentTarget === "managed-kubernetes") {
        await cleanupManagedKubernetes(job.id, undefined, purgeData);
        cleaned.push(job.id);
        continue;
      }
      if (job.deploymentTarget === "local-compose" || job.deploymentTarget === "local-kubernetes") {
        if (!jobId) continue;
        if (job.deploymentTarget === "local-compose") await cleanupLocalCompose(job.id, purgeData);
        else await stopLocalKubernetes(job.id);
        cleaned.push(job.id);
        continue;
      }
      await cleanupJobContainers(job.id);
      if (job.createAttempted && job.service) {
        if (job.botUrl && job.url) {
          const spec = await loadDeploymentSpec(directory, job);
          if (spec.settings.bot?.mode === "webhook") {
            const token = spec.settings.env[spec.settings.bot.tokenVariable];
            if (token) await new TelegramBot(token).removeOwnedWebhook(job.url + spec.settings.bot.webhookPath, AbortSignal.timeout(20000));
          }
        }
        const config = loadCloudruConfig();
        if (config.projectId !== job.projectId || config.registry !== job.registry) throw new Error("Для очистки нужны настройки исходного проекта и реестра.");
        await new CloudruPublisher(config).removeOwned(job.service, job.serviceOwnerId ?? job.id);
        job.createAttempted = false;
        job.deployed = false; delete job.url;
        await saveJob(directory, job);
      }
      if (job.publishAttempted) {
        const config = loadCloudruConfig();
        if (config.projectId !== job.projectId || config.registry !== job.registry) throw new Error("Для очистки образа нужны настройки исходного проекта.");
        try { await removeRegistryArtifact(config, job.id); job.publishAttempted = false; }
        catch (error) { job.status = "cleanup-required"; await saveJob(directory, job); throw error; }
      }
      job.status = "cancelled"; await saveJob(directory, job);
      // Only fixed children of a validated UUID job directory may be recursively deleted.
      await cleanupWorkspace(directory, job.id);
      for (const image of [`deploy-agent-local:${job.id}`, ...(job.registry ? [`${job.registry}/agent-${job.id}:snapshot`] : [])]) {
        await runProcess("docker", ["image", "rm", image], { timeoutMs: 30_000 }).catch(() => {});
      }
      cleaned.push(job.id);
    }
    if (jobId && !cleaned.length) throw new Error("Задание не найдено.");
    return { cleaned };
  } finally { await release(); }
}

export async function cleanupJobContainers(id: string): Promise<void> {
  await cleanupTelegramEgress(id);
  await removeSandboxContainer(`agent-buildkit-${id}`);
  await removeSandboxContainer(`agent-probe-${id}`);
  await removeSandboxContainer(`agent-job-${id}`);
  await removeSandboxContainer(`agent-check-${id}`);
}
