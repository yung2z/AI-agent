import { Command } from "commander";
import { cleanupDeployments } from "../deploy/orchestrator.js";
import { loadJobs } from "../deploy/jobs.js";
import { localComposeStatus, cleanupLocalCompose } from "../deploy/compose-local.js";
import { localKubernetesStatus } from "../deploy/kubernetes-local.js";
import { managedKubernetesStatus } from "../deploy/kubernetes-cloud.js";
import { showProjects } from "../ui/projects.js";

export function registerProjectCommands(program: Command): void {
  program.command("projects").description("Открыть список приложений: информация, контекст и удаление")
    .action(async () => { await showProjects(); });

  program.command("deployments")
    .description("Показать опубликованные приложения и задания, ожидающие очистки")
    .option("--json", "Вывести JSON вместо таблицы")
    .action(async (options: { json?: boolean }) => {
      const rows = (await loadJobs()).map(({ job }) => job).filter((job) => job.deployed || job.status === "cleanup-required")
        .sort((a, b) => b.createdAt - a.createdAt).map((job) => ({ id: job.id, status: job.status, url: job.url ?? "", source: job.sourceIdentity ?? "" }));
      if (options.json) console.log(JSON.stringify(rows, null, 2));
      else if (rows.length) console.table(rows); else console.log("Опубликованных приложений и незавершённой очистки нет.");
    });

  program.command("deploy-cleanup")
    .argument("[jobId]", "UUID задания; без аргумента очистить только просроченные незавершённые задания")
    .option("--purge-data", "Удалить также постоянные данные облачного Kubernetes-приложения")
    .description("Удалить принадлежащий заданию сервис и временные ресурсы")
    .action(async (jobId: string | undefined, options: { purgeData?: boolean }) => { console.log(JSON.stringify(await cleanupDeployments(jobId, options.purgeData ?? false), null, 2)); });

  program.command("compose-status").argument("<jobId>", "UUID локального приложения")
    .description("Показать состояние сервисов локального приложения")
    .action(async (jobId: string) => { console.log(JSON.stringify(await localComposeStatus(jobId), null, 2)); });
  program.command("compose-stop").argument("<jobId>", "UUID локального приложения")
    .option("--purge-data", "Удалить также тома с данными этого приложения")
    .description("Остановить локальное приложение, сохранив данные в томах")
    .action(async (jobId: string, options: { purgeData?: boolean }) => {
      await cleanupLocalCompose(jobId, options.purgeData ?? false);
      console.log("Локальное приложение остановлено.");
    });
  program.command("kubernetes-status").argument("<jobId>", "UUID Kubernetes-приложения")
    .description("Показать состояние контейнеров в локальном Kubernetes")
    .action(async (jobId: string) => {
      const saved = (await loadJobs()).find(({ job }) => job.id === jobId);
      console.log(JSON.stringify(await (saved?.job.deploymentTarget === "managed-kubernetes" ? managedKubernetesStatus(jobId) : localKubernetesStatus(jobId)), null, 2));
    });
}
