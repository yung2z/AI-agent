import { confirm, isCancel, password, select, text } from "@clack/prompts";
import type { ProjectAnalysis } from "../railpack.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { hint } from "./project-prompt.js";
import { DeploymentCancelledError } from "../domain/errors.js";

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DeploymentCancelledError("Настройка деплоя отменена.");
  return value as Exclude<T, symbol>;
}
export async function configureDeployment(analysis: ProjectAnalysis, defaults: DeploymentSettings, signal: AbortSignal, llm = true, portProvided = false): Promise<DeploymentSettings> {
  console.error(`\nПроект: ${analysis.detectedFrameworks.join(", ") || analysis.providers.join(", ")}. Сборка: Railpack → BuildKit → Container Apps.`);
  const common = { output: process.stderr, signal };
  const settings = deploymentSettings(defaults);
  settings.kind = answer(await select({ ...common, message: "Что разворачиваем?",
    initialValue: settings.kind !== "auto" ? settings.kind : analysis.isStaticFrontend || analysis.detectedFrameworks.includes("vite") ? "frontend" : "backend",
    options: [{ value: "frontend" as const, label: "Фронтенд: собрать статику и раздавать через веб-сервер" },
      { value: "backend" as const, label: "Backend: запустить HTTP-сервер найденного стека" },
      { value: "auto" as const, label: "Доверить определение Railpack" }] }));
  if (settings.kind === "frontend") settings.staticDirectory = answer(await text({ ...common,
    message: "Каталог результата сборки", placeholder: "dist для Vite, build для CRA", defaultValue: settings.staticDirectory,
    validate: (value) => /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(value?.trim() || settings.staticDirectory) ? undefined : "Относительный каталог без .., например dist." }));
  if (settings.kind === "backend" && analysis.portHints?.length) {
    console.error(hint(`В исходниках найдены порты: ${analysis.portHints.join(", ")}. Проверьте порт HTTP-сервера.`));
    if (!portProvided && analysis.portHints.length === 1) settings.port = analysis.portHints[0]!;
  }
  settings.port = Number(answer(await text({ ...common, message: "HTTP-порт приложения (слушать 0.0.0.0)",
    placeholder: String(settings.port), defaultValue: String(settings.port),
    validate: (value) => {
      const port = value?.trim() || String(settings.port);
      return /^\d+$/.test(port) && Number(port) >= 1025 && Number(port) <= 65535 ? undefined : "Порт от 1025 до 65535.";
    } })));
  settings.healthPath = answer(await text({ ...common, message: "Путь HTTP-проверки (должен отвечать 2xx/3xx)",
    placeholder: "/ или /health", defaultValue: settings.healthPath,
    validate: (value) => {
      const route = value?.trim() || settings.healthPath;
      return /^\/[a-zA-Z0-9/_-]*$/.test(route) && !route.startsWith("//") ? undefined : "Например / или /health.";
    } }));
  if (settings.kind !== "frontend" && !analysis.hasStartCommand && !analysis.isStaticFrontend && !settings.startCommand) {
    settings.startCommand = answer(await text({ ...common, message: "Railpack не нашёл запуск. Как запускать сервер?",
      placeholder: analysis.runtime === "python" ? "uvicorn main:app --host 0.0.0.0 --port $PORT" : analysis.runtime === "go" ? "./out" : "Например: node server.js",
      validate: (value) => value?.trim() && !/[\x00-\x1f\x7f]/.test(value) ? undefined : "Укажите команду запуска." }));
  }
  const rps = answer(await text({ ...common, message: "Ожидаемая нагрузка, запросов в секунду (можно пропустить)",
    placeholder: "Например: 10; это ориентир для начальной конфигурации",
    validate: (value) => !value || /^\d{1,7}$/.test(value) && Number(value) <= 1_000_000 ? undefined : "Целое число от 0 до 1000000." }));
  settings.expectedRps = rps ? Number(rps) : null;
  let recommendation = settings.expectedRps !== null && settings.expectedRps > 10 ? "standard" as const : settings.profile;
  if (llm) {
    try {
      console.error(hint("Запрашиваем у LLM рекомендацию по нормализованным фактам; значения переменных не передаются."));
      const client = createLlmClient(loadLlmConfig());
      const advice = await client.requestDeploymentAdvice(analysis, settings.expectedRps);
      signal.throwIfAborted(); recommendation = advice.profile;
      console.error(`Рекомендация LLM: ${advice.explanation}`);
      const questions = advice.questions?.length ? advice.questions : [
        { topic: "purpose", text: "Это тестовый запуск или рабочее приложение?" },
        { topic: "cold-start", text: "Важен ли быстрый ответ после долгого простоя?" },
      ];
      for (const question of questions) {
        if (question.topic === "purpose") settings.purpose = answer(await select({ ...common, message: `${advice.questions?.length ? "Вопрос модели" : "Уточнение"}: ${question.text}`,
          initialValue: settings.purpose, options: [{ value: "test" as const, label: "Тест / демо" }, { value: "production" as const, label: "Рабочее приложение" }] }));
        else {
          console.error(hint(question.text));
          settings.keepWarm = answer(await confirm({ ...common, message: "Держать 1 экземпляр постоянно? Это убирает холодный старт, но оплачивается и без запросов.", initialValue: settings.keepWarm }));
        }
      }
      if (questions.length) {
        console.error(hint("Уточняем план у модели с учётом ответов..."));
        const updated = await client.requestDeploymentAdvice(analysis, settings.expectedRps, { purpose: settings.purpose, keepWarm: settings.keepWarm });
        signal.throwIfAborted(); recommendation = updated.profile;
        console.error(`План модели: ${updated.explanation}`);
      }
    } catch (error) { if (error instanceof DeploymentCancelledError) throw error; signal.throwIfAborted(); console.error(hint("LLM недоступна; продолжаем с выбором конфигурации вручную.")); }
  }
  settings.profile = answer(await select({ ...common, message: "Ресурсы Container Service (начальная оценка, максимум 1 экземпляр)",
    initialValue: recommendation, options: [
      { value: "small" as const, label: "Тестовый: 0.2 vCPU / 512 МиБ" },
      { value: "standard" as const, label: "Стандартный: 1 vCPU / 2 ГиБ" },
    ] }));
  console.error(hint("RPS не гарантируется: итоговый размер уточняется нагрузочным тестом. Профили зависят от доступности в проекте Cloud.ru."));
  for (const variable of analysis.environmentVariables ?? []) {
    const target = variable.phase === "build" ? settings.buildEnv : settings.env;
    if (Object.hasOwn(target, variable.name)) continue;
    try { deploymentSettings(variable.phase === "build" ? { buildEnv: { [variable.name]: "" } } : { env: { [variable.name]: "" } }); }
    catch { console.error(hint("В исходниках найдена служебная переменная; ключи агента приложению не передаются.")); continue; }
    const value = variable.phase === "build"
      ? answer(await text({ ...common, message: `В коде найдена ${variable.name}. Публичное значение сборки (пусто — пропустить)`, placeholder: "Значение будет видно в браузере" }))
      : answer(await password({ ...common, message: `В коде найдена ${variable.name}. Значение runtime (пусто — пропустить)` }));
    if (value) target[variable.name] = value;
  }
  if (answer(await confirm({ ...common, message: "Добавить переменные приложения или публичные переменные сборки?", initialValue: false }))) {
    const names = answer(await text({ ...common, message: "Имена переменных через запятую; назначение выберем для каждой",
      placeholder: "GREETING, API_URL", validate: (value) => {
        try {
          const keys = (value ?? "").split(",").map((key) => key.trim());
          if (new Set(keys).size !== keys.length) return "Имена не должны повторяться.";
          deploymentSettings({ env: Object.fromEntries(keys.map((key) => [key, ""])) }); return undefined;
        } catch { return "Укажите допустимые имена переменных; служебные ключи запрещены."; }
      } }));
    for (const name of names.split(",").map((name) => name.trim())) {
      const canBuild = !/SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL/i.test(name);
      const phase = answer(await select({ ...common, message: `${name}: когда нужна переменная?`,
        initialValue: /^(VITE_|REACT_APP_)/.test(name) && canBuild ? "build" : "runtime",
        options: [{ value: "runtime", label: "Runtime: передать при запуске приложения" },
          ...(canBuild ? [{ value: "build", label: "Сборка: публичное значение, может попасть в образ и браузер" }] : [])] }));
      delete settings.env[name]; delete settings.buildEnv[name];
      if (phase === "build") settings.buildEnv[name] = answer(await text({ ...common, message: `${name}: публичное значение сборки`, placeholder: "https://api.example.com" }));
      else settings.env[name] = answer(await password({ ...common, message: `${name}: значение runtime (скрыто)` }));
    }
  }
  return deploymentSettings(settings);
}
