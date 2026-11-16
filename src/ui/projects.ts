import { confirm, isCancel, select } from "@clack/prompts";
import { loadJobs } from "../deploy/jobs.js";
import { cleanupDeployments } from "../deploy/orchestrator.js";
import { cleanupInfrastructure } from "../deploy/infrastructure-commands.js";
import { readConversationJournal } from "../deploy/conversation-journal.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { printHistory } from "./history.js";
import { table } from "./table.js";
import { infrastructureStatus } from "../deploy/infrastructure-commands.js";
import { managedKubernetesStatus } from "../deploy/kubernetes-cloud.js";
import { localKubernetesStatus } from "../deploy/kubernetes-local.js";
import { localComposeStatus } from "../deploy/compose-local.js";
import { CloudruPublisher } from "../cloudru/deploy.js";
import { loadCloudruConfig } from "../cloudru/config.js";

export async function projectStatus(job: Awaited<ReturnType<typeof loadJobs>>[number]["job"]) {
  if (job.deploymentTarget === "vm") return infrastructureStatus(job.id);
  if (job.deploymentTarget === "managed-kubernetes") return managedKubernetesStatus(job.id);
  if (job.deploymentTarget === "local-kubernetes") return localKubernetesStatus(job.id);
  if (job.deploymentTarget === "local-compose") return localComposeStatus(job.id);
  if (job.deploymentTarget === "s3") {
    if (!job.url || !/^https:\/\/[a-z0-9-]+\.s3-website\.cloud\.ru\/?$/.test(job.url)) throw new Error("В журнале нет допустимого адреса S3-сайта.");
    const response = await fetch(job.url, { signal: AbortSignal.timeout(15000), redirect: "error" });
    await response.body?.cancel();
    return { address: job.url, httpStatus: response.status, available: response.ok };
  }
  if (!job.service) throw new Error("В журнале нет имени облачного сервиса.");
  const config = loadCloudruConfig();
  if (config.projectId !== job.projectId) throw new Error("Нужны настройки исходного облачного проекта.");
  return new CloudruPublisher(config).status(job.service, job.serviceOwnerId ?? job.id, AbortSignal.timeout(30000));
}

export function visibleProjects(entries: Awaited<ReturnType<typeof loadJobs>>) {
  return entries.filter(({ job }) => !job.replacedBy && (job.deployed || job.createAttempted || job.status === "cleanup-required"))
    .sort((a, b) => b.job.createdAt - a.job.createdAt);
}

export async function showProjects(): Promise<void> {
  while (true) {
    const entries = visibleProjects(await loadJobs());
    if (!entries.length) { console.log("Размещённых приложений и ресурсов, ожидающих очистки, нет."); return; }
    console.log(table(["Проект", "ID", "Размещение", "По журналу"], entries.map(({ job }) => [
      (job.projectName ?? job.sourceIdentity ?? "Приложение").slice(0, 25), job.id.slice(0, 8), job.deploymentTarget ?? "Container Apps",
      job.deployed ? "Опубликовано" : "Проверить",
    ])));
    console.log("Список по сохранённым деплоям этого CLI. Публикация не гарантирует доступность приложения сейчас.");
    const id = await select({ message: "Какой проект открыть?", output: process.stderr, options: [
      ...entries.map(({ job }) => ({ value: job.id, label: `${job.projectName ?? job.id.slice(0, 8)} · ${job.botUrl ?? job.url ?? job.deploymentTarget}` })),
      { value: "back", label: "Назад" },
    ] });
    if (isCancel(id) || id === "back") return;
    const entry = entries.find(({ job }) => job.id === id)!;
    const action = await select({ message: "Действие с приложением", output: process.stderr, options: [
      { value: "info", label: "Информация, план и сохранённый контекст" },
      { value: "status", label: "Проверить текущее состояние" },
      { value: "delete", label: "Удалить размещённое приложение" }, { value: "back", label: "Назад" },
    ] });
    if (isCancel(action) || action === "back") continue;
    if (action === "status") {
      try { console.log(JSON.stringify(await projectStatus(entry.job), null, 2)); }
      catch (error) { console.error(`Состояние не подтверждено: ${error instanceof Error ? error.message : "ошибка проверки"}`); }
      continue;
    }
    if (action === "info") {
      await printHistory(id);
      const raw = await readFile(path.join(entry.directory, "deployment-intent.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined; throw error;
      });
      if (raw) {
        const saved = JSON.parse(raw) as { summary?: string; conversationId?: string };
        if (saved.summary) console.log(`Пожелания и план: ${saved.summary}`);
        if (saved.conversationId) {
          const dialogue = await readConversationJournal(saved.conversationId);
          for (const message of dialogue.messages) console.log(`\n${message.role === "user" ? "Вы" : "Агент"}: ${message.content}`);
        }
      }
      continue;
    }
    const warning = entry.job.deploymentTarget === "local-kubernetes" ? "Локальный кластер и его данные будут удалены." :
      "Постоянные данные Kubernetes и отдельная PostgreSQL сохраняются и могут продолжить тарифицироваться.";
    const approved = await confirm({ message: `Удалить ${entry.job.projectName ?? id}? ${warning}`, initialValue: false, output: process.stderr });
    if (isCancel(approved) || !approved) continue;
    const result = entry.job.deploymentTarget === "vm" ? await cleanupInfrastructure(id) : await cleanupDeployments(id);
    console.log(JSON.stringify(result, null, 2));
  }
}
