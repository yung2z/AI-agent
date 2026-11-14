import { hint, promptProject } from "./ui/project-prompt.js";
import { runDeploymentCommand } from "./ui/deploy-command.js";
import { maintenanceReference } from "./deploy/maintenance-request.js";
import { runUpdateCommand } from "./ui/update-command.js";
import { isCancel, select } from "@clack/prompts";
import { loadJobs } from "./deploy/jobs.js";
import { projectIdentity } from "./deploy/project-history.js";
import { DeploymentCancelledError } from "./domain/errors.js";

export async function runInteractive(): Promise<void> {
  console.log("\nAI Deployment Agent · из репозитория в работающий сайт");
  console.error(hint("Укажите проект → опишите пожелания или нажмите Enter → согласуйте план и стоимость → получите ссылку.\nИстория: npm run dev -- history · Подробный режим: deploy --advanced · q / Ctrl+C — выход.\n"));
  while (true) {
    const project = await promptProject(true);
    if (!project) return;
    try {
      const reference = maintenanceReference(project);
      if (reference) await runUpdateCommand(reference);
      else {
        const projectKey = projectIdentity(project).projectKey;
        const jobs = (await loadJobs()).filter(({ job }) => job.projectKey === projectKey && job.deployed && job.status === "completed");
        if (jobs.length) {
          const choice = await select({ message: "Для этого проекта уже есть развёрнутые приложения", output: process.stderr,
            options: [...jobs.map(({ job }) => ({ value: job.id, label: `Обновить ${job.botUrl ?? job.url ?? job.id}` })),
              { value: "new", label: "Создать отдельный деплой" }] });
          if (isCancel(choice)) continue;
          if (choice !== "new") { await runUpdateCommand(choice); continue; }
        }
        await runDeploymentCommand(project);
      }
    }
    catch (error) {
      if (error instanceof DeploymentCancelledError) console.error(hint("Операция отменена.\n"));
      else console.error(`Ошибка: ${error instanceof Error ? error.message : "деплой не выполнен."}\n`);
    }
  }
}
