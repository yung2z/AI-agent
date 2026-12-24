import { confirm, isCancel, password, select, text } from "@clack/prompts";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { validateDiagnosis, type DiagnosticEvidence, type RepairSettings } from "../deploy/diagnostics.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";
import { DeploymentCancelledError, InvalidModelJsonError, SafeModelError } from "../domain/errors.js";
import { redactDiagnosticLog } from "../deploy/diagnostics.js";
import { z } from "zod";
import path from "node:path";
import { writeJournal } from "../deploy/jobs.js";

export async function explainComposeConfiguration(message: string, signal?: AbortSignal, directory?: string): Promise<void> {
  console.error("Проверяем с моделью, как подготовить конфигурацию к размещению…");
  try {
    const diagnosis = validateDiagnosis(await createLlmClient(loadLlmConfig()).diagnoseDeployment({
      stage: "analysis", attempt: 1, facts: { configuration: "compose" },
      logExcerpt: redactDiagnosticLog(message, deploymentSettings()),
    }));
    signal?.throwIfAborted();
    if (directory) await writeJournal(path.join(directory, "compose-diagnosis.json"), { status: "completed", checkedAt: new Date().toISOString(), diagnosis });
    console.error(diagnosis.explanation);
    console.error("После исправления Compose-файла запустите деплой снова.");
  } catch (error) {
    const invalid = error instanceof z.ZodError || error instanceof InvalidModelJsonError;
    if (directory) await writeJournal(path.join(directory, "compose-diagnosis.json"), {
      status: invalid ? "invalid-answer" : "unavailable",
      checkedAt: new Date().toISOString(),
      ...(error instanceof z.ZodError ? { issues: error.issues.map(issue => ({ path: issue.path, code: issue.code })).slice(0, 12) } : {}),
      ...(error instanceof SafeModelError ? { message: redactDiagnosticLog(error.message, deploymentSettings()) } : {}),
    }).catch(() => {});
    console.error(invalid ? "Ответ модели не прошёл проверку формата. Причина остановки указана в сообщении проверки Compose."
      : "Не удалось получить дополнительное объяснение. Причина остановки указана в сообщении проверки Compose.");
  }
}

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DeploymentCancelledError("Диагностика отменена.");
  return value as Exclude<T, symbol>;
}
export async function diagnoseInteractively(evidence: DiagnosticEvidence, settings: DeploymentSettings, signal: AbortSignal, advanced = true): Promise<RepairSettings | undefined> {
  console.error(`\nНе удалось завершить ${evidence.stage === "analysis" ? "анализ проекта" : evidence.stage === "build" ? "сборку" : "проверку запуска"}.${advanced ? ` Диагностика ${evidence.attempt}.` : " Ищем причину…"}`);
  if (evidence.process?.timedOut) console.error("Операция превысила отведённое время. Причину проверяем по журналу выполнения.");
  if (evidence.buildResources?.oomKilled) console.error(`Сборщик исчерпал лимит памяти ${evidence.buildResources.memoryLimitMiB} МиБ. Для повторной сборки нужно проверить доступную память Docker и ограничения сборщика.`);
  const candidate = evidence.execution?.runtimeCommandCandidate;
  if (evidence.execution?.startupBuildDetected && candidate) {
    console.error(`Образ уже собран. Команда start повторно запускает сборку перед сервером. Найдена отдельная команда сервера: ${candidate}`);
    console.error("Можно проверить её в том же изолированном окружении: исходники и ограничения ресурсов сохранятся.");
  }
  let diagnosis;
  try { diagnosis = validateDiagnosis(await createLlmClient(loadLlmConfig()).diagnoseDeployment(evidence)); }
  catch (error) {
    signal.throwIfAborted(); if (advanced && error instanceof SafeModelError) console.error(error.message);
    if (!candidate) { console.error("Модель недоступна или ответ не прошёл проверку. Деплой остановлен."); return; }
    console.error("Модель недоступна. Можно проверить команду сервера, найденную в исходном манифесте.");
    diagnosis = { explanation: "Команда start повторяет сборку, хотя Docker-образ уже содержит её результат.",
      hypotheses: ["Повторная сборка при старте может требовать записи в файловую систему приложения."],
      suggestedChecks: ["startup-command"], nextAction: "ask-start-command", environmentNames: [] };
  }
  signal.throwIfAborted();
  console.error(diagnosis.explanation);
  if (advanced) {
    for (const hypothesis of diagnosis.hypotheses) console.error(`  Возможная причина: ${hypothesis}`);
    console.error(`  Что проверить: ${diagnosis.suggestedChecks.join(", ")}.`);
  }
  if (diagnosis.nextAction === "source-fix") console.error("Исправьте исходники проекта и запустите деплой заново: новый снимок пройдёт сборку и тесты. Агент не меняет файлы автоматически.");
  const common = { output: process.stderr, signal };
  if (evidence.stage === "analysis") {
    return answer(await confirm({ ...common, message: "Повторить анализ того же снимка? Если Railpack не поддерживает проект или манифест ошибочен, сначала исправьте исходники.", initialValue: false })) ? {} : undefined;
  }
  const resourceReviewAllowed = evidence.stage === "health";
  const action = answer(await select({ ...common, message: "Следующее действие (предложение модели не выполняется без вашего выбора)",
    initialValue: candidate ? "use-runtime-command" : ["ask-start-command", ...(diagnosis.environmentNames.length ? ["ask-runtime-env"] : []), ...(resourceReviewAllowed ? ["review-resources"] : []), "review-runtime", "review-static-output"].includes(diagnosis.nextAction) ? diagnosis.nextAction : "stop",
    options: [{ value: "stop", label: "Остановиться и исправить проект" }, { value: "retry", label: "Повторить сборку и проверку" },
      ...(candidate ? [{ value: "use-runtime-command", label: `Запускать готовый сервер: ${candidate}` }] : []),
      { value: "ask-start-command", label: "Указать другую команду запуска" }, { value: "change-port", label: "Указать порт HTTP-сервера" },
      { value: "review-runtime", label: "Выбрать совместимую версию среды (Node.js, Python и другие)" },
      { value: "review-static-output", label: "Раздавать готовые статические файлы сайта" },
      { value: "ask-runtime-env", label: "Заполнить предложенные переменные приложения", disabled: !diagnosis.environmentNames.length },
      ...(resourceReviewAllowed ? [{ value: "review-resources", label: "Пересмотреть ресурсы приложения (стоимость будет проверена перед деплоем)" }] : [])] }));
  if (action === "stop") return;
  if (action === "review-static-output") {
    const directory = answer(await text({ ...common, message: "Каталог готовых файлов сайта", placeholder: "Например dist, build, _site или public",
      validate: value => { try { deploymentSettings({ staticDirectory: value }); return value ? undefined : "Укажите каталог результата сборки."; } catch { return "Относительный каталог внутри проекта без .."; } } }));
    return { kind: "frontend", staticDirectory: directory };
  }
  if(action==='review-runtime'){
    const runtime=answer(await text({...common,message:'Среда выполнения Railpack',placeholder:'node, python, go, ruby, php',
      validate:value=>{try{deploymentSettings({runtimeVersions:{[value??'']:'22'}});return undefined;}catch{return 'Укажите поддерживаемую Railpack среду.';}}}));
    const version=answer(await text({...common,message:'Версия среды для повторной сборки',placeholder:'Например 22 или 3.12',
      validate:value=>/^\d{1,2}(?:\.\d{1,3}){0,2}$/.test(value??'')?undefined:'Числовая версия, например 22 или 3.12.'}));
    return {runtimeVersions:{[runtime]:version}};
  }
  if (action === "use-runtime-command" && candidate) return { startCommand: candidate };
  if (action === "retry") return answer(await confirm({ ...common, message: "Повторить сборку и проверку приложения?", initialValue: false })) ? {} : undefined;
  if (action === "ask-start-command") return { startCommand: answer(await text({ ...common, message: "Команда запуска приложения", placeholder: "Команда должна слушать 0.0.0.0 и выбранный PORT",
    validate: (value) => value?.trim() && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? undefined : "Укажите однострочную команду до 300 символов." })) };
  if (action === "change-port") return { port: Number(answer(await text({ ...common, message: "HTTP-порт приложения", defaultValue: String(settings.port),
    validate: (value) => /^\d+$/.test(value || String(settings.port)) && Number(value || settings.port) >= 1025 && Number(value || settings.port) <= 65535 ? undefined : "Порт от 1025 до 65535." }))) };
  if (action === "review-resources") return { profile: answer(await select({ ...common, message: "Профиль ресурсов", initialValue: settings.profile,
    options: [{ value: "small" as const, label: "0.2 vCPU / 512 МиБ" }, { value: "standard" as const, label: "1 vCPU / 2 ГиБ" }] })) };
  const env: Record<string, string> = {};
  for (const name of diagnosis.environmentNames) {
    if (Object.hasOwn(settings.secretRefs ?? {}, name)) {
      console.error(`${name} привязана к Secret Management и недоступна локально. Не вводите секрет в CLI.`);
      continue;
    }
    const value = answer(await password({ ...common, message: `${name}: значение приложения (пусто — пропустить)` }));
    if (value) env[name] = value;
  }
  return Object.keys(env).length ? { env } : undefined;
}
