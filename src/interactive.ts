import { hint, promptProject } from "./ui/project-prompt.js";
import { runDeploymentCommand } from "./ui/deploy-command.js";

export async function runInteractive(): Promise<void> {
  console.log("\nAI Deployment Agent · из репозитория в работающий сайт");
  console.error(hint("Укажите проект → задайте бюджет → проверьте план → получите ссылку на приложение.\nИстория: npm run dev -- history · Подробный режим: deploy --advanced · q / Ctrl+C — выход.\n"));
  while (true) {
    const project = await promptProject();
    if (!project) return;
    try {
      await runDeploymentCommand(project);
    }
    catch (error) { console.error(`Ошибка: ${error instanceof Error ? error.message : "деплой не выполнен."}\n`); }
  }
}
