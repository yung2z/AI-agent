import { readFile, stat } from "node:fs/promises";
import { confirm, isCancel } from "@clack/prompts";
import { deployProject } from "../deploy/orchestrator.js";
import { deploymentSettings } from "../deploy/settings.js";
import { configureDeployment } from "./deploy-dialog.js";
import { hint } from "./project-prompt.js";
import { printDeploymentPlan, printDeploymentReview } from "./deployment-plan.js";

export interface DeployCommandOptions {
  entrypoint?: string; healthPath?: string; buildOnly?: boolean; yes?: boolean;
  llm?: boolean; port?: string; profile?: string; startCommand?: string; settingsFile?: string;
  kind?: string; staticDirectory?: string; keepWarm?: boolean; json?: boolean;
}
export async function runDeploymentCommand(source: string, options: DeployCommandOptions = {}): Promise<void> {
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
    ...(options.kind ? { kind: options.kind } : {}), ...(options.staticDirectory ? { staticDirectory: options.staticDirectory } : {}),
    ...(options.keepWarm ? { keepWarm: true } : {}) }); }
  catch { throw new Error("Недопустимые настройки: проверьте порт, профиль, имена переменных и публичные buildEnv."); }
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  const result = await deployProject(source, {
    ...(options.entrypoint ? { entrypoint: options.entrypoint } : {}), ...(options.healthPath ? { healthPath: options.healthPath } : {}),
    buildOnly: options.buildOnly ?? false, settings,
    configure: async (analysis, defaults, signal) => {
      const configured = interactive ? await configureDeployment(analysis, defaults, signal, options.llm ?? true, Boolean(options.port || input.port)) : defaults;
      printDeploymentPlan(analysis, configured); return configured;
    },
    onStep: (step) => {
      const names: Record<string, string> = { preparing: "Получаем и проверяем исходники", analyzing: "Railpack анализирует проект",
        dependencies: "Подготавливаем сборку", building: "Собираем образ и запускаем тесты", publishing: "Загружаем образ в Artifact Registry", "awaiting-approval": "Образ проверен и готов к публикации",
        starting: "Запускаем Container Service и проверяем публичный URL", completed: "Приложение развёрнуто", built: "Локальная сборка проверена", cancelled: "Деплой отменён",
        "registry-cleanup-pending": "Предыдущий образ ожидает очистки (нужна ar.admin на реестр). Работающие сервисы не затронуты." };
      console.error(hint(`[deploy] ${names[step] ?? step}`));
    },
    approve: async (review, signal) => {
      if (options.json) console.error(JSON.stringify(review, null, 2)); else printDeploymentReview(review);
      if (options.yes) return true;
      if (!interactive) { console.error("Публикация не подтверждена. Для автоматического запуска передайте --yes."); return false; }
      const response = await confirm({ message: "Опубликовать образ и создать Container Service (расходует облачный бюджет)?",
        initialValue: false, output: process.stderr, signal });
      return !isCancel(response) && response;
    },
  });
  if (options.json || !interactive) console.log(JSON.stringify(result, null, 2));
  else if ("url" in result && result.url) {
    console.log(`\nПриложение доступно: ${result.url}\nЗадание: ${result.jobId}\nУдалить: npm run dev -- deploy-cleanup ${result.jobId}\n`);
    if ("tests" in result) console.log(result.tests === "passed" ? "Тесты проекта и HTTP-проверка прошли." : "Тестов в проекте нет; HTTP-проверка прошла.");
  } else console.log(`\n${result.mode === "build" ? "Образ собран и проверен" : "Публикация отменена"}. Задание: ${result.jobId}\n`);
}
