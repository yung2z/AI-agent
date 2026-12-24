import { Command } from "commander";
import { inspectProject, planProject, planAnalysis, runDemo, runLlmCheck } from "../bootstrap.js";
import { inspectSandbox } from "../deploy/orchestrator.js";
import { runInteractive } from "../interactive.js";
import { checkCloudruAccess } from "../cloudru/check.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { hint, promptProject } from "../ui/project-prompt.js";
import { checkSetup } from "./setup.js";

interface ProjectOptions {
  railpackPath?: string;
  wsl?: string;
  llm?: boolean;
  verbose?: boolean;
}

function railpackOptions(options: ProjectOptions) {
  return {
    ...(options.railpackPath ? { executable: options.railpackPath } : {}),
    ...(options.wsl ? { wsl: options.wsl } : {}),
  };
}

export function registerAnalysisCommands(program: Command): void {
  program.command("setup-check")
    .description("Проверить настройки CLI без сетевых запросов и вывода ключей")
    .action(() => {
      if (checkSetup()) console.log("Базовые настройки CLI заполнены.");
      else process.exitCode = 1;
    });
  program.command("interactive")
    .description("Интерактивно настроить, собрать и развернуть проект через Railpack")
    .action(runInteractive);

  program.command("demo")
    .description("Запустить LangGraph на тестовых данных без сети и API-ключа")
    .option("--verbose", "Показывать этапы графа в stderr")
    .action(async (options: { verbose?: boolean }) => {
      const result = await runDemo(options.verbose ?? false);
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "failed") process.exitCode = 1;
    });

  program.command("llm-check")
    .description("Сделать запрос к выбранной модели (расходует API-бюджет)")
    .action(async () => {
      console.log(JSON.stringify(await runLlmCheck(), null, 2));
    });

  program.command("cloudru-check")
    .description("Проверить авторизацию Cloud.ru, чтение Container Apps и наличие реестра без создания ресурсов")
    .action(async () => {
      console.log(JSON.stringify(await checkCloudruAccess(loadCloudruConfig()), null, 2));
    });

  program.command("inspect")
    .argument("[repository]", "Локальная папка или публичный GitHub URL; без аргумента появится поле ввода")
    .option("--railpack-path <path>", "Прежний режим без Docker: локальный Railpack, только доверенный проект")
    .option("--wsl <distribution>", "Прежний режим без Docker: Railpack в WSL, только доверенный проект")
    .description("Анализировать проект с помощью Railpack без LLM и сборки")
    .action(async (repository: string | undefined, options: ProjectOptions) => {
      const project = repository ?? await promptProject();
      if (project === undefined) return;
      if (options.wsl || options.railpackPath) console.error(hint("Выбран прежний режим без Docker-изоляции; используйте только доверенные локальные проекты."));
      const result = options.wsl || options.railpackPath
        ? await inspectProject(project, railpackOptions(options)) : await inspectSandbox(project);
      console.log(JSON.stringify(result, null, 2));
    });

  program.command("plan")
    .argument("[repository]", "Локальная папка или публичный GitHub URL; без аргумента появится поле ввода")
    .option("--railpack-path <path>", "Прежний режим без Docker: локальный Railpack, только доверенный проект")
    .option("--wsl <distribution>", "Прежний режим без Docker: Railpack в WSL, только доверенный проект")
    .option("--llm", "Отправить ограниченное описание проекта выбранной модели (платный запрос)")
    .option("--dry-run", "Анализ без сборки и изменения инфраструктуры (по умолчанию)")
    .option("--verbose", "Показывать этапы графа в stderr")
    .description("Получить предварительную оценку ресурсов и, с --llm, предложение модели")
    .action(async (repository: string | undefined, options: ProjectOptions) => {
      const project = repository ?? await promptProject();
      if (project === undefined) return;
      if (options.wsl || options.railpackPath) console.error(hint("Выбран прежний режим без Docker-изоляции; используйте только доверенные локальные проекты."));
      const result = options.wsl || options.railpackPath
        ? await planProject(project, { ...railpackOptions(options), llm: options.llm ?? false, verbose: options.verbose ?? false })
        : await planAnalysis((await inspectSandbox(project)).analysis, { llm: options.llm ?? false, verbose: options.verbose ?? false });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "failed") process.exitCode = 1;
    });
}
