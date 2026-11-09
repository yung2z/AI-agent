import { readFile, stat } from "node:fs/promises";
import { confirm, isCancel, password, select, text } from "@clack/prompts";
import { deployProject } from "../deploy/orchestrator.js";
import { deploymentSettings } from "../deploy/settings.js";
import { configureDeployment } from "./deploy-dialog.js";
import { hint } from "./project-prompt.js";
import { printDeploymentPlan, printDeploymentReview } from "./deployment-plan.js";
import { diagnoseInteractively, explainComposeConfiguration } from "./diagnose-dialog.js";
import { fetchPriceCatalog } from "../cloudru/pricing.js";
import { estimateDeployment } from "../deploy/cost.js";
import { loadDeploymentPolicy } from "../security/deployment-policy.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { reviewRuntime } from "./runtime-dialog.js";
import { monthlyBudget } from "../deploy/user-budget.js";
import { rubles } from "./table.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { deployLocalCompose } from "../deploy/compose-local.js";
import { table } from "./table.js";
import { deploymentExecutor } from "../deploy/executor.js";
import { hasComposeSource } from "../deploy/source-layout.js";
import { validateDeploymentSource } from "../security/task-scope.js";

export interface DeployCommandOptions {
  entrypoint?: string; healthPath?: string; buildOnly?: boolean; yes?: boolean;
  llm?: boolean; port?: string; profile?: string; startCommand?: string; settingsFile?: string;
  kind?: string; staticDirectory?: string; keepWarm?: boolean; json?: boolean;
  appDirectory?: string; testCommand?: string;
  budget?: string; advanced?: boolean;
  target?: string; composeFile?: string; service?: string; runtimeEnvFile?: string;
  resume?: string;
}
export async function runDeploymentCommand(source: string, options: DeployCommandOptions = {}): Promise<void> {
  const sourceError = validateDeploymentSource(source);
  if (sourceError) throw new Error(sourceError);
  const executor = deploymentExecutor();
  if (!options.target) {
    const compose = Boolean(options.composeFile) || !options.settingsFile && !options.appDirectory && !options.kind && await hasComposeSource(source);
    if (executor === "local") options = { ...options, target: compose ? "local-compose" : "local-http" };
    else if (compose) options = { ...options, target: "managed-kubernetes" };
  }
  if (options.target && !["cloudru", "local-http", "local-compose", "local-kubernetes", "managed-kubernetes"].includes(options.target)) throw new Error("Неизвестный исполнитель размещения.");
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  let budget = options.budget === undefined ? undefined : monthlyBudget(options.budget);
  if (interactive && !options.buildOnly && budget === undefined) {
    const amount = await text({ message: "Сколько готовы тратить на размещение приложения в месяц, ₽?", placeholder: "Например 1000", defaultValue: "1000",
      validate: (value) => { try { monthlyBudget(value || 1000); } catch { return "Введите сумму целым числом от 1 до 1 000 000 ₽. Например 1000."; } } });
    if (isCancel(amount)) return;
    budget = monthlyBudget(amount || 1000);
  }
  if (options.target?.startsWith("local-")) console.error(hint("Включён проверочный запуск на компьютере разработчика. Бюджет сохранится в плане приложения."));
  if (options.target === "local-compose" || options.target === "local-kubernetes" || options.target === "managed-kubernetes") {
    const result = await deployLocalCompose(source, {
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
      ...(process.stdin.isTTY ? { requestEnvironment: async (required: { service: string; variables: string[] }[]) => {
        const values: Record<string, Record<string, string>> = {};
        for (const item of required) {
          values[item.service] = {};
          for (const variable of item.variables) {
            const value = await password({ message: `${item.service} · ${variable}`, validate: (input) => input ? undefined : "Введите значение." });
            if (isCancel(value)) return undefined;
            values[item.service]![variable] = value;
          }
        }
        return values;
      } } : {}),
      selectService: async (services) => {
        if (!process.stdin.isTTY || !services.length) return undefined;
        const choice = await select({ message: "Какой сервис открывает сайт?", options: services.map(({ name }) => ({ value: name, label: name })) });
        return isCancel(choice) ? undefined : choice;
      },
      onProgress: (message) => console.error(hint(`[deploy] ${message}`)),
      ...(interactive && options.llm !== false ? { onConfigurationError: explainComposeConfiguration } : {}),
      approve: async (review) => {
        console.error(table(["Компонент", "Назначение"], review.services.map((name) => [name, name === review.entryService ? "Вход в приложение" : "Внутренний сервис"])));
        if (options.yes || options.buildOnly) return true;
        if (!process.stdin.isTTY) throw new Error("Для запуска передайте --yes.");
        const choice = await confirm({ message: "Собрать и запустить приложение по этому плану?", initialValue: true });
        return !isCancel(choice) && choice;
      },
      approveInfrastructure: async (preparation) => {
        console.error(table(["Расчёт", "Стоимость"], [
          [`Запуск на ${preparation.planned.hours} ч`, rubles(preparation.planned.totalKopecks)],
          ["Круглосуточная работа за 730 ч", rubles(preparation.monthly.totalKopecks)],
        ]));
        for (const assumption of preparation.assumptions) console.error(hint(assumption));
        if (preparation.owner.testHours) console.error(hint(`Владелец включил короткую проверку на ${preparation.owner.testHours} ч. После проверки тестовые ресурсы удаляются через deploy-cleanup.`));
        if (options.yes) return true;
        if (!interactive) throw new Error("Для создания платного кластера подтвердите план через --yes.");
        const choice = await confirm({ message: "Создать кластер и развернуть приложение по этой смете?", initialValue: false });
        return !isCancel(choice) && choice;
      },
    });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`\n${result.url ? `Сайт запущен ${result.url}` : `Результат ${result.status}`}\nЗадание ${result.jobId}`);
    return;
  }
  let input: Record<string, unknown> = {};
  if (options.settingsFile) {
    try {
      if ((await stat(options.settingsFile)).size > 32_768) throw new Error();
      input = JSON.parse(await readFile(options.settingsFile, "utf8"));
    } catch { throw new Error("Файл настроек должен содержать JSON размером до 32 КиБ."); }
  }
  let settings;
  try { settings = deploymentSettings({ ...input, ...(options.port ? { port: Number(options.port) } : {}),
    ...(options.profile ? { profile: options.profile } : {}), ...(options.startCommand ? { startCommand: options.startCommand } : {}),
    ...(options.appDirectory ? { appDirectory: options.appDirectory } : {}), ...(options.testCommand ? { testCommand: options.testCommand } : {}),
    ...(options.kind ? { kind: options.kind } : {}), ...(options.staticDirectory ? { staticDirectory: options.staticDirectory } : {}),
    ...(options.keepWarm ? { keepWarm: true } : {}) }); }
  catch { throw new Error("Недопустимые настройки: проверьте порт, профиль, имена переменных и публичные buildEnv."); }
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
    ...(interactive && options.llm !== false ? { diagnose: (evidence, current, signal) => diagnoseInteractively(evidence, current, signal, advanced) } : {}),
    ...(interactive && options.llm !== false ? { reviewRuntime: (observation, analysis, current, signal) => reviewRuntime(observation, analysis, current, signal, advanced, affordableProfiles) } : {}),
    ...(options.entrypoint ? { entrypoint: options.entrypoint } : {}), ...(options.healthPath ? { healthPath: options.healthPath } : {}),
    buildOnly: options.buildOnly ?? false, localPreview, settings,
    ...(budget === undefined ? {} : { monthlyBudgetRub: budget }),
    onProgress: ({ message, elapsedSeconds }) => console.error(hint(`[deploy] ${message} · ${elapsedSeconds} с`)),
    configure: async (analysis, defaults, signal, applicationPlan, dependencyEvidence) => {
      let selectedDatabase=defaults.database;
      let needsDatabaseChoice=dependencyEvidence?.postgres.level==='explicit'||dependencyEvidence?.postgres.level==='probable';
      if(interactive&&!selectedDatabase&&dependencyEvidence?.postgres.level==='weak'){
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
      if (interactive && !options.buildOnly && !selectedDatabase && !localPreview) {
        const catalog = await fetchPriceCatalog(signal);
        const policy = await loadDeploymentPolicy(loadCloudruConfig());
        affordableProfiles = [];
        for (const profile of ["small", "standard"] as const) {
          const estimate = estimateDeployment(deploymentSettings({ ...defaults, profile }), catalog, 512 * 1024 * 1024);
          if (policy.allowedProfiles.includes(profile) && estimate.scenarios.continuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks <= Math.min(budget ?? Infinity, policy.maxMonthlyInfrastructureRub) * 100) affordableProfiles.push(profile);
          if (advanced) console.error(`${profile}: ${rubles(estimate.scenarios.continuous.totalKopecks)} / месяц при круглосуточной работе; дополнительные расходы отдельно.`);
        }
        if (!affordableProfiles.length) throw new Error("В этом бюджете нет доступного плана размещения. Измените бюджет или настройки сервиса.");
      }
      const selectedDefaults=deploymentSettings({...defaults,...(selectedDatabase?{database:selectedDatabase}:{})});
      const configured = interactive ? await configureDeployment(analysis, selectedDefaults, signal, options.llm ?? true, Boolean(options.port || input.port), { advanced, ...(affordableProfiles ? { affordableProfiles } : {}) }) : selectedDefaults;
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
      if (options.yes) return true;
      if (!interactive) { console.error("Публикация не подтверждена. Для автоматического запуска передайте --yes."); return false; }
      const response = await confirm({ message: "Опубликовать образ и создать Container Service (расходует облачный бюджет)?",
        initialValue: false, output: process.stderr, signal });
      return !isCancel(response) && response;
    },
    approveManaged:async(review,signal)=>{
      console.error(`\nVM и PostgreSQL. Оценка ${rubles(review.monthlyKopecks)} в месяц.\nПроект ${review.projectId}\nПодсеть ${review.subnetId}`);
      for(const line of review.lines)console.error(`  ${line.name}  ${rubles(line.kopecks)}`);
      if(review.migrationCommand)console.error(`Подготовка БД перед запуском: ${review.migrationCommand}${review.databaseMode==='existing'?' · изменяет существующую базу':''}`);
      for(const assumption of review.assumptions)console.error(hint(assumption));
      console.error(hint('База и диски сохраняются после ошибки. Для HTTPS используется домен sslip.io.'));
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
    if ("tests" in result) console.log(result.tests === "passed" ? "Тесты проекта и HTTP-проверка прошли." : "Тестов в проекте нет; HTTP-проверка прошла.");
    if ("report" in result && result.report) console.log(`Расчёт для круглосуточной работы: ${rubles(result.report.estimate.scenarios.continuous.totalKopecks)} / месяц. Дополнительные расходы отдельно.`);
    console.log("История проекта сохранена. Посмотреть: npm run dev -- history");
  } else console.log(`\n${result.mode === "build" ? "Образ собран и проверен" : "Публикация отменена"}. Задание: ${result.jobId}\n`);
}
