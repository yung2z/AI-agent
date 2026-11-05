import { readFileSync } from "node:fs";
import { Command } from "commander";
import { inspectProject, planProject, planAnalysis, runDemo, runLlmCheck } from "./bootstrap.js";
import { cleanupDeployments, inspectSandbox } from "./deploy/orchestrator.js";
import { runDeploymentCommand, type DeployCommandOptions } from "./ui/deploy-command.js";
import { loadJobs } from "./deploy/jobs.js";
import { runInteractive } from "./interactive.js";
import { checkCloudruAccess } from "./cloudru/check.js";
import { loadCloudruConfig } from "./cloudru/config.js";
import { hint, promptProject } from "./ui/project-prompt.js";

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
    .description("AI Deployment Agent: Railpack-сборка Node.js, Python и Go, деплой в Cloud.ru")
    .version(metadata.version);

  program.configureHelp({ styleDescriptionText: (message) => hint(message, process.stdout) });
  program.action(runInteractive);

  program.command("interactive")
    .description("Интерактивно настроить, собрать и развернуть Node.js, Python или Go")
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

  program.command("deploy")
    .argument("[repository]", "Локальная папка или публичный GitHub URL")
    .option("--entrypoint <file>", "Относительный путь к JS-файлу запуска")
    .option("--health-path <path>", "HTTP-путь проверки приложения, по умолчанию /")
    .option("--build-only", "Собрать и проверить локально без обращения к Cloud.ru")
    .option("--yes", "Подтвердить публикацию образа и создание платного Container Service")
    .option("--no-llm", "Не запрашивать рекомендации LLM в интерактивном диалоге")
    .option("--port <number>", "HTTP-порт приложения (по умолчанию 8080)")
    .option("--profile <name>", "Начальный профиль ресурсов: small или standard")
    .option("--start-command <command>", "Команда запуска, если Railpack не определил её")
    .option("--settings-file <path>", "JSON с port, profile, env и публичными buildEnv; не добавляйте в Git")
    .option("--kind <type>", "Тип приложения: frontend, backend или auto")
    .option("--static-directory <path>", "Каталог статики для frontend, по умолчанию dist")
    .option("--keep-warm", "Держать 1 экземпляр постоянно; оплачивается и без запросов")
    .option("--json", "Печатать итоговый результат в JSON")
    .description("Собрать Node.js, Python или Go через Railpack и получить URL в Cloud.ru")
    .action(async (repository: string | undefined, options: DeployCommandOptions) => {
      const source = repository ?? await promptProject(); if (!source) return;
      await runDeploymentCommand(source, options);
    });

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
    .description("Удалить принадлежащий заданию сервис и временные ресурсы")
    .action(async (jobId?: string) => { console.log(JSON.stringify(await cleanupDeployments(jobId), null, 2)); });

  return program;
}
