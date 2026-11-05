import { hint, promptProject } from "./ui/project-prompt.js";
import { runDeploymentCommand } from "./ui/deploy-command.js";

export async function runInteractive(): Promise<void> {
  console.log("\nAI Deployment Agent — Node.js, Python и Go → Cloud.ru Container Apps");
  console.error(hint("GitHub URL или путь. Анализ → вопросы → Railpack build → проверка → подтверждение деплоя. q / Ctrl+C — выход.\n"));
  while (true) {
    const project = await promptProject();
    if (!project) return;
    try { await runDeploymentCommand(project); }
    catch (error) { console.error(`Ошибка: ${error instanceof Error ? error.message : "деплой не выполнен."}\n`); }
  }
}
