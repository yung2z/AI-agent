import { readFileSync } from "node:fs";
import { Command, Option } from "commander";
import { inspectProject, planProject, planAnalysis, runDemo, runLlmCheck } from "./bootstrap.js";
import { cleanupDeployments, inspectSandbox } from "./deploy/orchestrator.js";
import { runDeploymentCommand, type DeployCommandOptions } from "./ui/deploy-command.js";
import { loadJobs } from "./deploy/jobs.js";
import { runInteractive } from "./interactive.js";
import { checkCloudruAccess } from "./cloudru/check.js";
import { loadCloudruConfig } from "./cloudru/config.js";
import { hint, promptProject } from "./ui/project-prompt.js";
import { printHistory } from "./ui/history.js";
import { infrastructureStatus, cleanupInfrastructure } from "./deploy/infrastructure-commands.js";
import { resumeManagedDeployment } from "./deploy/managed-resume.js";
import { localComposeStatus, cleanupLocalCompose } from "./deploy/compose-local.js";
import { localKubernetesStatus, stopLocalKubernetes } from "./deploy/kubernetes-local.js";
import { managedKubernetesStatus } from "./deploy/kubernetes-cloud.js";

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
    .description("AI Deployment Agent: сборка проекта через Railpack, деплой в Cloud.ru")
    .version(metadata.version);

  program.configureHelp({ styleDescriptionText: (message) => hint(message, process.stdout) });
  program.action(runInteractive);
  program.command("history")
    .argument("[project]", "Имя проекта, ключ проекта или UUID деплоя")
    .option("--json", "Вывести сохранённые сведения в JSON")
    .description("История проектов, деплоев, ссылок и журналов")
    .action((project: string | undefined, options: { json?: boolean }) => printHistory(project, options.json));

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

  program.command("deploy")
    .addOption(new Option("--target <target>", "Исполнитель разработчика").hideHelp())
    .option("--compose-file <file>", "Compose-файл приложения")
    .option("--service <name>", "Сервис, который должен открыть сайт")
    .option("--runtime-env-file <file>", "JSON с runtime-переменными по именам сервисов")
    .option("--resume <jobId>", "Продолжить облачное Kubernetes-задание с тем же снимком проекта")
    .option("--advanced", "Показать порты, команды, ресурсы и подробную диагностику")
    .option("--budget <rub>", "Ваш месячный бюджет размещения в рублях")
    .argument("[repository]", "Локальная папка или публичный GitHub URL")
    .option("--entrypoint <file>", "Относительный путь к JS-файлу запуска")
    .option("--health-path <path>", "HTTP-путь проверки приложения, по умолчанию /")
    .option("--build-only", "Собрать и проверить локально без обращения к Cloud.ru")
    .option("--yes", "Подтвердить запуск по плану, включая платные ресурсы при облачном размещении")
    .option("--no-llm", "Не запрашивать рекомендации LLM в интерактивном диалоге")
    .option("--port <number>", "HTTP-порт приложения (по умолчанию 8080)")
    .option("--profile <name>", "Начальный профиль ресурсов: small или standard")
    .option("--start-command <command>", "Команда запуска, если Railpack не определил её")
    .option("--test-command <command>", "Команда тестов проекта внутри изолированной сборки")
    .option("--app-directory <path>", "Каталог приложения внутри репозитория, по умолчанию .")
    .option("--settings-file <path>", "JSON с port, profile, env и публичными buildEnv; не добавляйте в Git")
    .option("--kind <type>", "Тип приложения: frontend, backend или auto")
    .option("--static-directory <path>", "Каталог статики для frontend, по умолчанию dist")
    .option("--keep-warm", "Держать 1 экземпляр постоянно; оплачивается и без запросов")
    .option("--json", "Печатать итоговый результат в JSON")
    .description("Собрать проект и получить ссылку на приложение")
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
  program.command("kubernetes-stop").argument("<jobId>", "UUID локального Kubernetes-приложения")
    .description("Удалить тестовый Kubernetes-кластер вместе с его данными")
    .action(async (jobId: string) => { await stopLocalKubernetes(jobId); console.log("Тестовый кластер удалён вместе с данными."); });

  program.command('infrastructure-status').argument('<jobId>','UUID задания VM/PostgreSQL')
    .description('Сверить состояние VM и БД с Cloud.ru')
    .action(async(jobId:string)=>{console.log(JSON.stringify(await infrastructureStatus(jobId),null,2));});
  program.command('infrastructure-cleanup').argument('<jobId>','UUID задания VM/PostgreSQL')
    .description('Удалить VM приложения с проверенными диском и IP, сохранив PostgreSQL')
    .action(async(jobId:string)=>{console.log(JSON.stringify(await cleanupInfrastructure(jobId),null,2));});
  program.command('infrastructure-resume').argument('<jobId>','UUID задания VM/PostgreSQL')
    .option('--runtime-env-file <file>','JSON с runtime-переменными для повторного подключения')
    .option('--yes','Подтвердить показанную актуальную смету восстановления')
    .description('Продолжить задание с теми же облачными ресурсами')
    .action(async(jobId:string,options:{runtimeEnvFile?:string;yes?:boolean})=>{
      const result=await resumeManagedDeployment(jobId,async(review)=>{
        console.error(JSON.stringify(review,null,2));
        if(!options.yes)console.error('Для подтверждения восстановления передайте --yes.');
        return options.yes===true;
      },options.runtimeEnvFile);
      console.log(JSON.stringify(result,null,2));
    });

  return program;
}
