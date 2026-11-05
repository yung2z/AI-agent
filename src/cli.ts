import { readFileSync } from "node:fs";
import { Command } from "commander";
import { inspectProject, planProject, runDemo, runLlmCheck } from "./bootstrap.js";
import { runInteractive } from "./interactive.js";
import { checkCloudruAccess } from "./cloudru/check.js";
import { loadCloudruConfig } from "./cloudru/config.js";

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

export function createProgram(): Command {
  const metadata = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };

  const program = new Command()
    .name("deploy-agent")
    .description("Каркас AI Deployment Agent. Реальный деплой не реализован.")
    .version(metadata.version);

  program.command("interactive")
    .description("Интерактивно ввести путь и посмотреть анализ проекта")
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
    .argument("<repository>", "Путь к локальной папке проекта")
    .option("--railpack-path <path>", "Путь к исполняемому файлу Railpack")
    .option("--wsl <distribution>", "Запуск Railpack в указанном дистрибутиве WSL")
    .description("Анализировать проект с помощью Railpack без LLM и сборки")
    .action(async (repository: string, options: ProjectOptions) => {
      console.log(JSON.stringify(await inspectProject(repository, railpackOptions(options)), null, 2));
    });

  program.command("plan")
    .argument("<repository>", "Путь к локальной папке проекта")
    .option("--railpack-path <path>", "Путь к исполняемому файлу Railpack")
    .option("--wsl <distribution>", "Запуск Railpack в указанном дистрибутиве WSL")
    .option("--llm", "Отправить ограниченное описание проекта выбранной модели (платный запрос)")
    .option("--dry-run", "Анализ без сборки и изменения инфраструктуры (по умолчанию)")
    .option("--verbose", "Показывать этапы графа в stderr")
    .description("Получить предварительную оценку ресурсов и, с --llm, предложение модели")
    .action(async (repository: string, options: ProjectOptions) => {
      const result = await planProject(repository, {
        ...railpackOptions(options), llm: options.llm ?? false, verbose: options.verbose ?? false,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "failed") process.exitCode = 1;
    });

  return program;
}
