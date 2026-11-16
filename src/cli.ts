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
import { runUpdateCommand } from "./ui/update-command.js";
import { recoverUpdate } from "./deploy/update-recovery.js";
import { buildCiArtifacts, ciWorkflow } from "./deploy/ci-artifacts.js";
import { writeFile } from "node:fs/promises";
import { resolveDeployment, loadDeploymentSpec } from "./deploy/deployment-spec.js";
import { TelegramBot } from "./cloudru/telegram.js";
import { redactDiagnosticLog } from "./deploy/diagnostics.js";
import { CloudruPublisher } from "./cloudru/deploy.js";
import { confirm, isCancel } from "@clack/prompts";
import { watchDeployment } from "./deploy/watch.js";
import { readConversationJournal } from "./deploy/conversation-journal.js";
import { showProjects } from "./ui/projects.js";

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
  program.command("watch").argument("<deployment>", "URL или UUID размещённого приложения")
    .option("--auto-update", "Автоматически обновлять новые коммиты с сохранённым бюджетом")
    .option("--rollback-on-failure", "Возвращать предыдущую версию после повторных ошибок доступности")
    .option("--interval <seconds>", "Период проверки, от 15 секунд", "60")
    .option("--alert-webhook <url>", "HTTPS webhook для уведомлений")
    .option("--once", "Выполнить одну проверку и завершиться")
    .description("Наблюдать за приложением и сохранять уведомления об ошибках")
    .action(async (reference, options) => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop); process.once("SIGTERM", stop);
      try { await watchDeployment(reference, { autoUpdate: options.autoUpdate, rollbackOnFailure: options.rollbackOnFailure,
        intervalSeconds: Number(options.interval), once: options.once, alertWebhook: options.alertWebhook, signal: controller.signal }); }
      catch (error) { if (!controller.signal.aborted) throw error; }
      finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
    });
  const ci = program.command("ci").description("Сборки desktop, mobile и CLI с выдачей артефактов");
  ci.command("build").argument("<repository>", "GitHub URL или локальная папка")
    .requiredOption("--artifact <path>", "Путь результата внутри образа, например /app/dist или /app/out")
    .option("--dockerfile <path>", "Существующий Dockerfile сборки")
    .option("--image <image>", "Базовый Linux-образ собственного CI-шага")
    .option("--command <command>", "Команда собственного CI-шага внутри контейнера")
    .option("--output-dir <path>", "Новый каталог для готовых файлов")
    .action(async (repository, options) => {
      console.log(JSON.stringify(await buildCiArtifacts(repository, { artifact: options.artifact,
        ...(options.outputDir ? { outputDirectory: options.outputDir } : {}), ...(options.dockerfile ? { dockerfile: options.dockerfile } : {}),
        ...(options.image ? { image: options.image } : {}), ...(options.command ? { command: options.command } : {}),
        progress: message => console.error(hint(`[ci] ${message}`)) }), null, 2));
    });
  ci.command("workflow").requiredOption("--artifact <path>", "Путь результата внутри сборочного образа")
    .option("--image <image>", "Базовый Linux-образ CI")
    .option("--command <command>", "Команда сборки внутри образа")
    .option("--agent-ref <ref>", "Опубликованная версия deployment-agent")
    .option("--agent-repository <owner/name>", "Репозиторий deployment-agent")
    .option("--application-repository <owner/name>", "Другой репозиторий собираемого приложения")
    .option("--application-ref <ref>", "Ветка, тег или коммит собираемого приложения")
    .option("--output <path>", "Сохранить workflow в новый файл")
    .action(async options => {
      const workflow = ciWorkflow(options);
      if (options.output) { await writeFile(options.output, workflow, { flag: "wx" }); console.log(`Workflow сохранён ${options.output}`); }
      else console.log(workflow);
    });
  program.command("update-recover").argument("<jobId>", "UUID прерванного обновления")
    .description("Восстановить предыдущую версию после прерванного обновления")
    .action(async (jobId: string) => { await recoverUpdate(jobId); console.log("Предыдущая версия восстановлена и проверена."); });
  program.command("rollback").argument("<deployment>", "URL или UUID приложения")
    .option("--yes", "Восстановить предыдущую версию и её настройки")
    .description("Вернуть предыдущую рабочую версию приложения, сохранив данные")
    .action(async (reference, options) => {
      const current = await resolveDeployment(reference);
      if (!current.job.previousJobId) throw new Error("У приложения ещё нет предыдущей версии.");
      if (!options.yes) {
        if (!process.stdin.isTTY) throw new Error("Подтвердите откат параметром --yes.");
        const choice = await confirm({ message: "Восстановить предыдущую версию и её настройки размещения? Данные БД сохраняются.", initialValue: false });
        if (isCancel(choice) || !choice) return;
      }
      await recoverUpdate(current.job.id, true);
      console.log("Предыдущая версия восстановлена и проверена.");
    });
  program.command("update")
    .argument("<deployment>", "Ссылка приложения или UUID деплоя")
    .option("--yes", "Подтвердить обновление по показанной смете")
    .option("--budget <rub>", "Бюджет размещения, число или текст с суммой и сроком")
    .option("--budget-days <days>", "Срок бюджета в днях")
    .option("--budget-file <path>", "Текстовая смета TXT, MD или JSON")
    .option("--advanced", "Показать технические параметры")
    .option("--no-llm", "Отключить рекомендации модели")
    .option("--settings-file <file>", "Уточнённые настройки и runtime-переменные приложения")
    .option("--proxy-file <path>", "Файл с HTTP(S)-прокси для исходящих запросов приложения")
    .option("--runtime-env-file <file>", "Обновлённые runtime-переменные нескольких сервисов")
    .option("--service <name>", "Входной сервис Compose-приложения")
    .option("--port <number>", "Обновлённый внутренний порт входного сервиса")
    .description("Получить изменения из исходного репозитория и обновить приложение")
    .action((reference: string, options: DeployCommandOptions) => runUpdateCommand(reference, options));
  program.command("conversation").argument("<id>", "ID сохранённого диалога")
    .description("Показать сообщения пользователя и ответы агента")
    .action(async (id: string) => {
      const journal = await readConversationJournal(id);
      console.log(`Диалог ${journal.id} · ${journal.status}\nПроект ${journal.source}`);
      for (const message of journal.messages) console.log(`\n${message.role === "user" ? "Вы" : "Агент"}\n${message.content}`);
    });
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
    .option("--budget <rub>", "Бюджет размещения. Число за месяц или текст с суммой и сроком")
    .option("--budget-days <days>", "Срок бюджета в днях для числового --budget")
    .option("--budget-file <path>", "Текстовая смета TXT, MD или JSON")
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
    .option("--hosting <type>", "Размещение статического frontend: s3 или container")
    .option("--bot-mode <mode>", "Telegram-бот: webhook или polling")
    .option("--bot-token-file <path>", "Файл с токеном BotFather для runtime-переменной бота")
    .option("--proxy-file <path>", "Файл с HTTP(S)-прокси для исходящих запросов приложения")
    .option("--keep-warm", "Держать 1 экземпляр постоянно; оплачивается и без запросов")
    .option("--json", "Печатать итоговый результат в JSON")
    .description("Собрать проект и получить ссылку на приложение")
    .action(async (repository: string | undefined, options: DeployCommandOptions) => {
      const source = repository ?? await promptProject(); if (!source) return;
      await runDeploymentCommand(source, options);
    });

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
  program.command("logs").argument("<deployment>", "Ссылка приложения или UUID деплоя Container Apps")
    .description("Показать последние облачные логи приложения")
    .action(async reference => {
      const deployment = await resolveDeployment(reference);
      if (!deployment.job.service) throw new Error("Для этого типа размещения используйте history с ID задания.");
      const spec = await loadDeploymentSpec(deployment.directory, deployment.job);
      const publisher = new CloudruPublisher(loadCloudruConfig());
      const logs = await publisher.logs(deployment.job.service, deployment.job.serviceOwnerId ?? deployment.job.id, AbortSignal.timeout(30000));
      console.log(JSON.stringify(logs.map(line => ({ ...line, message: redactDiagnosticLog(line.message, spec.settings) })), null, 2));
    });
  program.command("bot-status").argument("<deployment>", "Ссылка приложения или UUID Telegram-деплоя")
    .description("Проверить режим Telegram, очередь webhook и ошибку доставки")
    .action(async reference => {
      const deployment = await resolveDeployment(reference);
      const spec = await loadDeploymentSpec(deployment.directory, deployment.job);
      const bot = spec.settings.bot;
      if (!bot) throw new Error("В сохранённом плане этого приложения Telegram-бот не настроен.");
      const client = new TelegramBot(spec.settings.env[bot.tokenVariable] ?? "");
      const info = await client.webhookInfo(AbortSignal.timeout(20000));
      console.log(JSON.stringify({ jobId: deployment.job.id, botUrl: deployment.job.botUrl, mode: bot.mode,
        configurationMatches: bot.mode === "polling" ? info.url === "" : info.url === deployment.job.url + bot.webhookPath,
        webhookUrl: info.url || null, pendingUpdates: info.pending_update_count,
        deliveryError: info.url && info.last_error_message ? redactDiagnosticLog(info.last_error_message, spec.settings) : null,
        check: "Отправьте боту тестовое сообщение и проверьте ответ." }, null, 2));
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
