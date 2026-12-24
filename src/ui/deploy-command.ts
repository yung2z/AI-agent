import { readFile, stat } from "node:fs/promises";
import { confirm, isCancel, select, text } from "@clack/prompts";
import { deployProject } from "../deploy/orchestrator.js";
import { deploymentSettings } from "../deploy/settings.js";
import { configureDeployment } from "./deploy-dialog.js";
import { hint } from "./project-prompt.js";
import { printDeploymentPlan, printDeploymentReview } from "./deployment-plan.js";
import { diagnoseInteractively } from "./diagnose-dialog.js";
import { fetchPriceCatalog } from "../cloudru/pricing.js";
import { estimateDeployment } from "../deploy/cost.js";
import { loadDeploymentPolicy } from "../security/deployment-policy.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { reviewRuntime } from "./runtime-dialog.js";
import { budgetPeriod } from "../deploy/user-budget.js";
import { resolveDeploymentBudget } from "./conversation.js";
import { rubles } from "./table.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { deployLocalCompose } from "../deploy/compose-local.js";
import { table } from "./table.js";
import { deploymentExecutor } from "../deploy/executor.js";
import { hasComposeSource } from "../deploy/source-layout.js";
import { validateDeploymentSource } from "../security/task-scope.js";
import { chooseStaticHosting } from "./static-hosting-dialog.js";
import { configureBot } from "./bot-dialog.js";
import { composeCallbacks } from "./compose-dialog.js";
import { discussDeployment } from "./deployment-intent-dialog.js";
import { trackDeploymentUsage } from "../llm/usage.js";
import { cloudFunds } from "./cloud-funds.js";

export interface DeployCommandOptions {
  availableRub?: string;
  guided?: boolean;
  initialRequest?: string;
  intentSummary?: string;
  conversationId?: string;
  expectedSnapshotHash?: string;
  updateJobId?: string;
  savedSettings?: import("../deploy/settings.js").DeploymentSettings;
  hosting?: string;
  botMode?: string;
  botTokenFile?: string;
  proxyFile?: string;
  entrypoint?: string; healthPath?: string; buildOnly?: boolean; yes?: boolean;
  llm?: boolean; port?: string; profile?: string; startCommand?: string; settingsFile?: string;
  kind?: string; staticDirectory?: string; keepWarm?: boolean; json?: boolean;
  appDirectory?: string; testCommand?: string;
  budget?: string; budgetDays?: string; budgetFile?: string; advanced?: boolean;
  target?: string; composeFile?: string; service?: string; runtimeEnvFile?: string;
  resume?: string;
}
export async function runDeploymentCommand(source: string, options: DeployCommandOptions = {}): Promise<void> {
  return trackDeploymentUsage(Boolean(options.buildOnly), () => executeDeploymentCommand(source, options));
}

async function executeDeploymentCommand(source: string, options: DeployCommandOptions): Promise<string | undefined> {
  const sourceError = validateDeploymentSource(source);
  if (sourceError) throw new Error(sourceError);
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (interactive && options.llm !== false && !options.guided && !options.advanced && !options.yes && !options.buildOnly && !options.updateJobId && !options.resume && !options.settingsFile && !options.target?.startsWith("local-")) {
    return executeDeploymentCommand(source, await discussDeployment(source, options));
  }
  const executor = deploymentExecutor();
  if (!options.target) {
    const compose = Boolean(options.composeFile) || !options.botMode && !options.settingsFile && !options.appDirectory && !options.kind && await hasComposeSource(source);
    if (executor === "local") options = { ...options, target: compose ? "local-compose" : "local-http" };
    else if (compose) options = { ...options, target: "managed-kubernetes" };
  }
  if (options.target && !["cloudru", "vm", "local-http", "local-compose", "local-kubernetes", "managed-kubernetes"].includes(options.target)) throw new Error("Неизвестный исполнитель размещения.");
  const spending = await resolveDeploymentBudget(options, Boolean(interactive), options.savedSettings?.budget);
  const budget = spending?.periodHours === 744 ? spending.amountRub : undefined;
  const checkFunds = options.buildOnly || options.target?.startsWith("local-")
    ? undefined : await cloudFunds(options.availableRub);
  if (options.target?.startsWith("local-")) console.error(hint("Включён проверочный запуск на компьютере разработчика. Бюджет сохранится в плане приложения."));
  if (options.target === "local-compose" || options.target === "local-kubernetes" || options.target === "managed-kubernetes") {
    if (options.settingsFile || options.savedSettings?.secretRefs) throw new Error("Для Compose не поддерживается файл настроек Container Apps. Ссылки Secret Management недоступны.");
    const result = await deployLocalCompose(source, {
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options.intentSummary ? { intentSummary: options.intentSummary } : {}),
      ...(options.expectedSnapshotHash ? { expectedSnapshotHash: options.expectedSnapshotHash } : {}),
      ...(options.composeFile ? { composeFile: options.composeFile } : {}),
      ...(options.service ? { service: options.service } : {}),
      ...(options.port ? { port: Number(options.port) } : {}),
      ...(options.healthPath ? { healthPath: options.healthPath } : {}),
      ...(options.runtimeEnvFile ? { runtimeEnvFile: options.runtimeEnvFile } : {}),
      buildOnly: options.buildOnly ?? false,
      kubernetes: options.target === "local-kubernetes",
      managedKubernetes: options.target === "managed-kubernetes",
      ...(options.resume ? { resumeJobId: options.resume } : {}),
      ...(budget === undefined ? {} : { monthlyBudgetRub: budget }),
      ...(spending ? { budget: spending } : {}),
      ...composeCallbacks(options, Boolean(interactive), false, checkFunds),
    });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`\n${result.url ? `Сайт запущен ${result.url}` : `Результат ${result.status}`}\nЗадание ${result.jobId}`);
    return result.url ? result.jobId : undefined;
  }
  let input: Record<string, unknown> = options.savedSettings ?? {};
  if (options.settingsFile) {
    try {
      if ((await stat(options.settingsFile)).size > 32_768) throw new Error();
      input = { ...input, ...JSON.parse(await readFile(options.settingsFile, "utf8")) };
    } catch { throw new Error("Файл настроек должен содержать JSON размером до 32 КиБ."); }
  }
  let settings;
  try { settings = deploymentSettings({ ...input, ...(options.port ? { port: Number(options.port) } : {}),
    ...(options.target === "vm" ? { compute: "vm" } : {}),
    ...(options.profile ? { profile: options.profile } : {}), ...(options.startCommand ? { startCommand: options.startCommand } : {}),
    ...(options.appDirectory ? { appDirectory: options.appDirectory } : {}), ...(options.testCommand ? { testCommand: options.testCommand } : {}),
    ...(options.kind ? { kind: options.kind } : {}), ...(options.staticDirectory ? { staticDirectory: options.staticDirectory } : {}),
    ...(options.hosting ? { staticHosting: options.hosting } : {}),
    ...(options.botMode ? { bot: { ...(input.bot && typeof input.bot === "object" ? input.bot : {}), mode: options.botMode } } : {}),
    ...(options.keepWarm ? { keepWarm: true } : {}), ...(spending ? { budget: spending } : {}) }); }
  catch { throw new Error("Недопустимые настройки: проверьте порт, профиль, имена переменных и публичные buildEnv."); }
  if (options.botTokenFile) {
    if (!settings.bot) throw new Error("Для --bot-token-file задайте --bot-mode webhook или polling.");
    try {
      if ((await stat(options.botTokenFile)).size > 1024) throw new Error();
      const token = (await readFile(options.botTokenFile, "utf8")).trim();
      if (!/^\d{5,20}:[a-zA-Z0-9_-]{20,100}$/.test(token)) throw new Error();
      settings.env[settings.bot.tokenVariable] = token;
    } catch { throw new Error("Не удалось прочитать токен BotFather. Проверьте файл с одним токеном размером до 1 КиБ."); }
  }
  if (options.proxyFile) {
    try {
      if ((await stat(options.proxyFile)).size > 4096) throw new Error();
      const proxy = new URL((await readFile(options.proxyFile, "utf8")).trim());
      if (!["http:", "https:"].includes(proxy.protocol) || proxy.pathname !== "/" || proxy.search || proxy.hash) throw new Error();
      settings.env.HTTP_PROXY = proxy.href;
      settings.env.HTTPS_PROXY = proxy.href;
      settings.env.NODE_USE_ENV_PROXY = "1";
      settings.env.NO_PROXY ??= "localhost,127.0.0.1,::1";
    } catch { throw new Error("Проверьте файл прокси. Ожидается один HTTP(S)-адрес размером до 4 КиБ. Данные доступа передаются приложению отдельно от модели."); }
  }
  const advanced = options.advanced ?? false;
  const localPreview = options.target === "local-http";
  let affordableProfiles: ("small" | "standard")[] | undefined;
  if (interactive && advanced && !options.appDirectory && !input.appDirectory) {
    const directory = await text({ message: "Каталог приложения внутри репозитория", placeholder: ". — корень; например apps/web", defaultValue: ".",
      validate: (value) => /^(?:\.|[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)$/.test(value?.trim() || ".") ? undefined : "Относительный каталог без .." });
    if (isCancel(directory)) return;
    settings = deploymentSettings({ ...settings, appDirectory: directory || "." });
  }
  const result = await deployProject(source, {
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    ...(options.intentSummary ? { intentSummary: options.intentSummary } : {}),
    ...(options.expectedSnapshotHash ? { expectedSnapshotHash: options.expectedSnapshotHash } : {}),
    ...(options.updateJobId ? { updateJobId: options.updateJobId } : {}),
    ...(interactive ? { approveBuildRetry: async (signal: AbortSignal) => {
      const choice = await confirm({ message: "Временный сбой сборщика. Повторить сборку этого же снимка?", initialValue: false, output: process.stderr, signal });
      return choice === true;
    } } : {}),
    ...(interactive && options.llm !== false ? { diagnose: (evidence, current, signal) => diagnoseInteractively(evidence, current, signal, advanced) } : {}),
    ...(interactive && options.llm !== false ? { reviewRuntime: (observation, analysis, current, signal) => reviewRuntime(observation, analysis, current, signal, advanced, affordableProfiles) } : {}),
    ...(options.entrypoint ? { entrypoint: options.entrypoint } : {}), ...(options.healthPath ? { healthPath: options.healthPath } : {}),
    buildOnly: options.buildOnly ?? false, localPreview, settings,
    ...(budget === undefined ? {} : { monthlyBudgetRub: budget }),
    onProgress: ({ message, elapsedSeconds }) => console.error(hint(`[deploy] ${message}${elapsedSeconds > 0 ? ` · ${elapsedSeconds} с` : ""}`)),
    configure: async (analysis, defaults, signal, applicationPlan, dependencyEvidence) => {
      let selectedDatabase=defaults.database;
      let needsDatabaseChoice=!options.guided&&(dependencyEvidence?.postgres.level==='explicit'||dependencyEvidence?.postgres.level==='probable');
      if(interactive&&!options.guided&&!selectedDatabase&&dependencyEvidence?.postgres.level==='weak'){
        const response=await confirm({message:'Найдены библиотеки работы с БД. Приложению нужна PostgreSQL?',initialValue:false,output:process.stderr,signal});
        if(isCancel(response))throw new DeploymentCancelledError('Выбор базы отменён.');
        needsDatabaseChoice=response;
      }
      if (applicationPlan) {
        if (advanced) {
          console.error(`\nПлан приложения\n  ${applicationPlan.summary}`);
          console.error(`  Сервисы: ${applicationPlan.services.join(", ") || "не определены"}`);
          if (!localPreview) console.error(`  Размещение: ${applicationPlan.strategy}`);
        }
        if (needsDatabaseChoice) {
          if (advanced) console.error(`  Признаки PostgreSQL: ${dependencyEvidence?.postgres.level}; файлы: ${dependencyEvidence?.postgres.sources.join(", ") || "не указаны"}`);
          if (interactive && !selectedDatabase) {
            const choice = await select({ message: "Какой вариант PostgreSQL закладываем в план?", output: process.stderr, signal,
              options: localPreview ? [{ value: "managed", label: "Создать тестовую PostgreSQL для приложения" }] :
                [{ value: "existing", label: "Подключить существующую базу" }, { value: "managed", label: "Создать Managed PostgreSQL" }] });
            if (isCancel(choice)) throw new DeploymentCancelledError("Выбор PostgreSQL отменён.");
            console.error(`Выбрано: ${choice === "existing" ? "существующая база" : localPreview ? "тестовая PostgreSQL" : "Managed PostgreSQL"}.`);
            selectedDatabase={mode:choice as 'existing'|'managed',connectionVariable:'DATABASE_URL'};
          }
          if (!localPreview) console.error("Для выбранной схемы нужна VM приложения в указанной приватной подсети.");
          if(!selectedDatabase)throw new Error("Выберите существующую или новую PostgreSQL в настройках database.");
        }
        if (advanced && dependencyEvidence?.postgres.level === "weak") console.error("  PostgreSQL-пакет найден как слабый признак; автоматически базу не добавляем.");
      }
      if (interactive && !options.buildOnly && !selectedDatabase && defaults.compute !== "vm" && !localPreview && !options.guided) {
        const catalog = await fetchPriceCatalog(signal);
        const policy = await loadDeploymentPolicy(loadCloudruConfig());
        affordableProfiles = [];
        for (const profile of ["small", "standard"] as const) {
          const estimate = estimateDeployment(deploymentSettings({ ...defaults, profile }), catalog, 512 * 1024 * 1024);
          if (policy.allowedProfiles.includes(profile) && estimate.scenarios.continuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks <= (spending?.amountRub ?? Infinity) * 100
            && estimate.monthlyContinuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks <= policy.maxMonthlyInfrastructureRub * 100) affordableProfiles.push(profile);
          if (advanced) console.error(`${profile}: ${rubles(estimate.scenarios.continuous.totalKopecks)} / месяц при круглосуточной работе; дополнительные расходы отдельно.`);
        }
        if (!affordableProfiles.length && defaults.kind !== "frontend" && analysis.isStaticFrontend === false && !analysis.detectedFrameworks.includes("vite")) throw new Error("В этом бюджете нет доступного плана размещения. Измените бюджет или настройки сервиса.");
      }
      const selectedDefaults=deploymentSettings({...defaults,...(selectedDatabase?{database:selectedDatabase}:{})});
      if (interactive && !options.guided && dependencyEvidence?.telegramBot && !selectedDefaults.bot) {
        const choice = await confirm({ message: "Найдены признаки Telegram-бота. Настроить его запуск?", initialValue: true, output: process.stderr, signal });
        if (isCancel(choice)) throw new DeploymentCancelledError("Настройка бота отменена.");
        if (choice) selectedDefaults.bot = { mode: "webhook", tokenVariable: "BOT_TOKEN", secretVariable: "TELEGRAM_WEBHOOK_SECRET", webhookPath: "/telegram/webhook" };
      }
      if (interactive && selectedDefaults.bot) await configureBot(selectedDefaults, signal);
      const configured = interactive ? await configureDeployment(analysis, selectedDefaults, signal, options.llm ?? true, Boolean(options.port || input.port), { advanced, guided: options.guided ?? false, allowSecretRefs: !localPreview && !options.buildOnly, ...(affordableProfiles ? { affordableProfiles } : {}) }) : selectedDefaults;
      if (interactive && configured.kind === "frontend" && configured.compute !== "vm" && !localPreview && !options.hosting && !options.updateJobId) {
        await chooseStaticHosting(configured, signal);
      }
      if (affordableProfiles?.length === 0 && configured.staticHosting !== "s3") throw new Error("Бюджета недостаточно для выбранного контейнера. Для статического frontend можно выбрать S3 или увеличить бюджет размещения.");
      printDeploymentPlan(analysis, configured, advanced, localPreview); return configured;
    },
    onStep: (step) => {
      const names: Record<string, string> = { preparing: "Получаем и проверяем исходники", analyzing: "Railpack анализирует проект",
        "checking-local": "Образ собран. Запускаем приложение и проверяем локальный HTTP",
        "retrying-infrastructure": "Технический сбой frontend до запуска проекта; повтор в пределах лимита задания",
        dependencies: "Подготавливаем сборку", building: "Собираем образ и запускаем тесты", publishing: "Загружаем образ в Artifact Registry", "awaiting-approval": "Образ проверен и готов к публикации",
        starting: localPreview ? "Запускаем приложение и проверяем доступность" : "Запускаем Container Service и проверяем публичный URL", completed: "Приложение развёрнуто", built: "Локальная сборка проверена", cancelled: "Деплой отменён",
        "registry-cleanup-pending": "Предыдущий образ ожидает очистки (нужна ar.admin на реестр). Работающие сервисы не затронуты." };
      console.error(hint(`[deploy] ${names[step] ?? step}`));
    },
    approve: async (review, signal) => {
      if (options.json) console.error(JSON.stringify(review, null, 2)); else printDeploymentReview(review, advanced);
      await checkFunds?.(review.estimate.scenarios.continuous.totalKopecks + review.estimate.oneTime.registryInitialPullKopecks, review.estimate.periodHours);
      if (options.yes) return true;
      if (!interactive) { console.error("Публикация не подтверждена. Для автоматического запуска передайте --yes."); return false; }
      const response = await confirm({ message: "Опубликовать образ и создать Container Service (расходует облачный бюджет)?",
        initialValue: false, output: process.stderr, signal });
      return !isCancel(response) && response;
    },
    approveStatic: async (review, signal) => {
      console.error(table(["S3", "Стоимость"], review.estimate.monthly.map(line => [line.name, rubles(line.kopecks)])));
      console.error(`Оценка на ${budgetPeriod(review.estimate.periodHours)} ${rubles(review.estimate.periodKopecks)}. Загрузка ${rubles(review.estimate.uploadKopecks)}.\nАдрес ${review.url}`);
      for (const assumption of review.estimate.assumptions) console.error(hint(assumption));
      console.error("S3 оплачивается по факту использования. Cloud.ru рассчитывает и списывает расходы каждый час.");
      await checkFunds?.(review.estimate.periodKopecks + review.estimate.uploadKopecks, review.estimate.periodHours);
      if (options.yes) return true;
      if (!interactive) return false;
      const response = await confirm({ message: review.updating ? "Обновить сайт в S3 по этой смете?" : "Опубликовать сайт в S3 по этой смете?",
        initialValue: false, output: process.stderr, signal });
      return !isCancel(response) && response;
    },
    approveManaged:async(review,signal)=>{
      console.error(`\n${review.databaseMode === 'none' ? 'Виртуальная машина' : 'VM и PostgreSQL'}. Оценка ${rubles(review.periodKopecks ?? review.monthlyKopecks)} на ${budgetPeriod(review.periodHours ?? 744)}.\nПроект ${review.projectId}\nПодсеть ${review.subnetId}`);
      for(const line of review.lines)console.error(`  ${line.name}  ${rubles(line.kopecks)}`);
      if(review.migrationCommand)console.error(`Подготовка БД перед запуском: ${review.migrationCommand}${review.databaseMode==='existing'?' · изменяет существующую базу':''}`);
      for(const assumption of review.assumptions)console.error(hint(assumption));
      await checkFunds?.((review.periodKopecks ?? review.monthlyKopecks) + review.oneTimeKopecks, review.periodHours ?? 744);
      console.error(hint(`${review.databaseMode === 'none' ? 'Диски VM сохраняются' : 'База и диски сохраняются'} после ошибки. Для HTTPS используется домен sslip.io.`));
      if(options.yes)return true;
      if(!interactive)return false;
      const response=await confirm({message:'Создать инфраструктуру по этой смете?',initialValue:false,output:process.stderr,signal});
      return !isCancel(response)&&response;
    },
  });
  if (options.json || !interactive) console.log(JSON.stringify(result, null, 2));
  else if ("url" in result && result.url) {
    const cleanupCommand='managedReport' in result?'infrastructure-cleanup':'deploy-cleanup';
    console.log(`\nПриложение доступно: ${result.url}\nЗадание: ${result.jobId}\nУдалить: npm run dev -- ${cleanupCommand} ${result.jobId}\n`);
    if ("botUrl" in result && result.botUrl) console.log(`Telegram-бот ${result.botUrl}`);
    if ("tests" in result) console.log(result.tests === "passed" ? "Тесты проекта и HTTP-проверка прошли." : "Тестов в проекте нет; HTTP-проверка прошла.");
    if ("report" in result && result.report) console.log(`Расчёт для круглосуточной работы на ${budgetPeriod(result.report.estimate.periodHours)}: ${rubles(result.report.estimate.scenarios.continuous.totalKopecks)}. Дополнительные расходы отдельно.`);
    console.log("История проекта сохранена. Посмотреть: npm run dev -- history");
  } else console.log(`\n${result.mode === "build" ? "Образ собран и проверен" : "Публикация отменена"}. Задание: ${result.jobId}\n`);
  return "url" in result && result.url ? result.jobId : undefined;
}
