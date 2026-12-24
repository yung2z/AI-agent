import { confirm, isCancel, password, select, text } from "@clack/prompts";
import type { ProjectAnalysis } from "../railpack.js";
import { deploymentSettings, SecretReference, type DeploymentSettings } from "../deploy/settings.js";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { hint } from "./project-prompt.js";
import { DeploymentCancelledError, SafeModelError } from "../domain/errors.js";
import { askDeploymentPreferences } from "./conversation.js";

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DeploymentCancelledError("Настройка деплоя отменена.");
  return value as Exclude<T, symbol>;
}
export async function configureDeployment(analysis: ProjectAnalysis, defaults: DeploymentSettings, signal: AbortSignal, llm = true, portProvided = false,
  experience: { advanced: boolean; guided?: boolean; allowSecretRefs?: boolean; affordableProfiles?: DeploymentSettings["profile"][] } = { advanced: true }): Promise<DeploymentSettings> {
  const advanced = experience.advanced;
  console.error(`\nНайдено приложение: ${analysis.detectedFrameworks.join(" + ") || analysis.providers.join(", ")}.`);
  const common = { output: process.stderr, signal };
  const settings = deploymentSettings(defaults);
  if (!experience.guided) {
  const staticFrontend = analysis.isStaticFrontend === true || analysis.detectedFrameworks.includes("vite");
  const unknownKind = analysis.isStaticFrontend == null && !staticFrontend && settings.kind === "auto";
  if (advanced || unknownKind) settings.kind = answer(await select({ ...common, message: "Что разворачиваем?",
    initialValue: settings.kind !== "auto" ? settings.kind : staticFrontend ? "frontend" : analysis.isStaticFrontend === false ? "backend" : "auto",
    options: [{ value: "frontend" as const, label: "Фронтенд: собрать статику и раздавать через веб-сервер" },
      { value: "backend" as const, label: "Backend: запустить HTTP-сервер найденного стека" },
      { value: "auto" as const, label: "Доверить определение Railpack" }] }));
  else if (settings.kind === "auto") settings.kind = staticFrontend ? "frontend" : "backend";
  if (settings.kind === "frontend" && (advanced || unknownKind)) settings.staticDirectory = answer(await text({ ...common,
    message: "Каталог результата сборки", placeholder: "dist для Vite, build для CRA", defaultValue: settings.staticDirectory,
    validate: (value) => /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(value?.trim() || settings.staticDirectory) ? undefined : "Относительный каталог без .., например dist." }));
  if (settings.kind === "backend" && analysis.portHints?.length) {
    if (advanced) console.error(hint(`В исходниках найдены порты: ${analysis.portHints.join(", ")}. Проверьте порт HTTP-сервера.`));
    if (!portProvided && analysis.portHints.length === 1) settings.port = analysis.portHints[0]!;
  }
  if (advanced) settings.port = Number(answer(await text({ ...common, message: "HTTP-порт приложения (слушать 0.0.0.0)",
    placeholder: String(settings.port), defaultValue: String(settings.port),
    validate: (value) => {
      const port = value?.trim() || String(settings.port);
      return /^\d+$/.test(port) && Number(port) >= 1025 && Number(port) <= 65535 ? undefined : "Порт от 1025 до 65535.";
    } })));
  if (advanced) settings.healthPath = answer(await text({ ...common, message: "Путь HTTP-проверки (должен отвечать 2xx/3xx)",
    placeholder: "/ или /health", defaultValue: settings.healthPath,
    validate: (value) => {
      const route = value?.trim() || settings.healthPath;
      return /^\/[a-zA-Z0-9/_-]*$/.test(route) && !route.startsWith("//") ? undefined : "Например / или /health.";
    } }));
  if (advanced && analysis.testCommandDetected === false && !settings.testCommand) {
    const command = answer(await text({ ...common, message: "Команда тестов проекта (пусто — тесты не предоставлены)", placeholder: "Команда будет выполнена внутри сборочного контейнера",
      validate: (value) => !value || value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? undefined : "Однострочная команда до 300 символов." }));
    if (command) settings.testCommand = command;
  }
  let recommendation = settings.expectedRps !== null && settings.expectedRps > 10 ? "standard" as const : settings.profile;
  if (llm) {
    try {
      console.error(hint("Подбираем настройки приложения…"));
      const client = createLlmClient(loadLlmConfig());
      const advice = await client.requestDeploymentAdvice(analysis, settings.expectedRps);
      signal.throwIfAborted(); recommendation = advice.profile;
      console.error(advice.explanation);
      const questions = advice.questions?.length ? advice.questions : [
        { topic: "purpose", text: "Это тестовый запуск или рабочее приложение?" },
        { topic: "cold-start", text: "Важен ли быстрый ответ после долгого простоя?" },
      ];
      let freeformColdStart = false;
      for (const question of questions) {
        if (question.topic === "purpose") {
          const purpose = answer(await select({ ...common, message: question.text,
            initialValue: settings.purpose, options: [{ value: "test", label: "Тест / демо" }, { value: "production", label: "Рабочее приложение" },
              { value: "custom", label: "Описать задачу своими словами" }] }));
          if (purpose === "custom") {
            const preferences = await askDeploymentPreferences("Расскажите, для кого приложение и что важно при запуске", signal);
            if (preferences.purpose) settings.purpose = preferences.purpose;
            if (preferences.expectedRps !== null) settings.expectedRps = preferences.expectedRps;
            if (preferences.keepWarm !== null && !settings.bot) { settings.keepWarm = preferences.keepWarm; freeformColdStart = true; }
          } else settings.purpose = purpose;
        }
        else {
          if (settings.bot) {
            settings.keepWarm = true;
            console.error(hint("Для Telegram-бота сохраняем один постоянно работающий экземпляр. Его время работы входит в смету."));
            continue;
          }
          if (freeformColdStart) continue;
          if (advanced) console.error(hint(question.text));
          const coldStart = answer(await select({ ...common, message: question.text,
            initialValue: settings.keepWarm ? "warm" : "sleep",
            options: [{ value: "sleep", label: "Допустим сон. Первое открытие после простоя может задержаться" },
              { value: "warm", label: "Держать постоянно готовым. Оплачивается и во время простоя" },
              { value: "custom", label: "Объяснить своими словами" }] }));
          if (coldStart === "custom") {
            const preferences = await askDeploymentPreferences("Опишите, насколько важен быстрый ответ после простоя", signal);
            if (preferences.keepWarm !== null) settings.keepWarm = preferences.keepWarm;
            if (preferences.purpose) settings.purpose = preferences.purpose;
            if (preferences.expectedRps !== null) settings.expectedRps = preferences.expectedRps;
          } else settings.keepWarm = coldStart === "warm";
        }
      }
      if (questions.length) {
        console.error(hint("Уточняем настройки с учётом ответов…"));
        const updated = await client.requestDeploymentAdvice(analysis, settings.expectedRps, { purpose: settings.purpose, keepWarm: settings.keepWarm });
        signal.throwIfAborted(); recommendation = updated.profile;
        if (advanced) console.error(`Уточнённый план: ${updated.explanation}`);
      }
    } catch (error) { if (error instanceof DeploymentCancelledError) throw error; signal.throwIfAborted(); if (advanced && error instanceof SafeModelError) console.error(hint(error.message)); console.error(hint("Дополнительные рекомендации недоступны; продолжаем с базовыми настройками.")); }
  }
  if (experience.affordableProfiles && !experience.affordableProfiles.includes(recommendation)) recommendation = experience.affordableProfiles[0] ?? settings.profile;
  if (advanced) settings.profile = answer(await select({ ...common, message: "Ресурсы Container Service (начальная оценка, максимум 1 экземпляр)",
    initialValue: recommendation, options: [
      { value: "small" as const, label: "Тестовый: 0.2 vCPU / 512 МиБ" },
      { value: "standard" as const, label: "Стандартный: 1 vCPU / 2 ГиБ" },
    ] }));
  else settings.profile = recommendation;
  }
  if (settings.kind !== "frontend" && !settings.startCommand && analysis.runtimeCommandCandidate) {
    console.error(hint("Проект повторяет сборку при старте. Можно настроить запуск уже собранного сервера, сохранив исходники."));
    if (answer(await confirm({ ...common, message: advanced ? `Запускать готовый сервер командой ${analysis.runtimeCommandCandidate}?` : "Настроить запуск готового сервера без повторной сборки?", initialValue: true }))) {
      settings.startCommand = analysis.runtimeCommandCandidate;
    }
  }
  if (settings.kind !== "frontend" && !analysis.hasStartCommand && !analysis.isStaticFrontend && !settings.startCommand) {
    settings.startCommand = answer(await text({ ...common, message: "Railpack не нашёл запуск. Как запускать сервер?",
      placeholder: "Команда HTTP-сервера, слушающего 0.0.0.0 и выбранный PORT",
      validate: (value) => value?.trim() && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? undefined : "Укажите команду запуска." }));
  }
  if (analysis.databaseHints.length && !settings.database) console.error(hint(`Найдены библиотеки внешних сервисов ${analysis.databaseHints.join(", ")}. При необходимости укажите подключения в переменных приложения.`));
  const canReference = experience.allowSecretRefs && settings.kind !== "frontend" && !analysis.isStaticFrontend &&
    settings.compute === "container" && settings.staticHosting !== "s3" && !settings.bot && !settings.database;
  const secretOption = { value: "secret", label: "Cloud.ru Secret Management — указать ссылку без значения" };
  async function bindSecret(name: string) {
    const ref = answer(await text({ ...common, message: `${name} — ссылка на секрет в Cloud.ru. Не вводите сам ключ.`,
      placeholder: "scsm://my-api-key", validate: value => SecretReference.safeParse(value).success ? undefined : "Введите scsm://имя-секрета без пути к папке." }));
    (settings.secretRefs ??= {})[name] = SecretReference.parse(ref);
  }
  for (const variable of analysis.environmentVariables ?? []) {
    if (Object.hasOwn(settings.secretRefs ?? {}, variable.name)) {
      if (variable.phase === "build") throw new Error("Секрет нельзя передать в публичную сборку.");
      continue;
    }
    if(settings.database?.mode==='managed'&&variable.name===settings.database.connectionVariable)continue;
    const target = variable.phase === "build" ? settings.buildEnv : settings.env;
    if (Object.hasOwn(target, variable.name)) continue;
    try { deploymentSettings(variable.phase === "build" ? { buildEnv: { [variable.name]: "" } } : { env: { [variable.name]: "" } }); }
    catch { console.error(hint("В исходниках найдена служебная переменная; ключи агента приложению не передаются.")); continue; }
    if (canReference && variable.phase !== "build") {
      const mode = answer(await select({ ...common, message: `Как передать ${variable.name}?`,
        options: [secretOption, { value: "runtime", label: "Обычное значение — сохранится локально" }, { value: "skip", label: "Пропустить" }] }));
      if (mode === "skip") continue;
      if (mode === "secret") { await bindSecret(variable.name); continue; }
    }
    const value = variable.phase === "build"
      ? answer(await text({ ...common, message: `В коде найдена ${variable.name}. Публичное значение сборки (пусто — пропустить)`, placeholder: "Значение будет видно в браузере" }))
      : answer(await password({ ...common, message: `В коде найдена ${variable.name}. Значение runtime (пусто — пропустить)` }));
    if (value) target[variable.name] = value;
  }
  if(settings.database?.mode==='existing'&&!settings.env[settings.database.connectionVariable]){
    settings.env[settings.database.connectionVariable]=answer(await password({...common,message:'Строка подключения существующей PostgreSQL (скрыто)'}));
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
        initialValue: /^(VITE_|REACT_APP_)/.test(name) && canBuild ? "build" : canReference ? "secret" : "runtime",
        options: [...(canReference ? [secretOption] : []), { value: "runtime", label: "Обычное значение при запуске — сохранится локально" },
          ...(canBuild ? [{ value: "build", label: "Сборка: публичное значение, может попасть в образ и браузер" }] : [])] }));
      delete settings.env[name]; delete settings.buildEnv[name];
      if (settings.secretRefs) delete settings.secretRefs[name];
      if (phase === "secret") { await bindSecret(name); continue; }
      if (phase === "build") settings.buildEnv[name] = answer(await text({ ...common, message: `${name}: публичное значение сборки`, placeholder: "https://api.example.com" }));
      else settings.env[name] = answer(await password({ ...common, message: `${name}: значение runtime (скрыто)` }));
    }
  }
  if(settings.database&&!settings.database.migrationCommand&&analysis.availableScripts.includes('migrate')){
    const runMigration=answer(await confirm({...common,message:settings.database.mode==='existing'
      ?'В проекте есть миграции. Разрешить подготовку таблиц в существующей БД перед запуском?'
      :'В проекте есть миграции. Подготовить таблицы перед первым запуском?',initialValue:false}));
    if(runMigration){
      settings.database.migrationCommand=answer(await text({...common,message:'Команда подготовки базы из документации проекта',
        placeholder:'Например npm run migrate up',validate:value=>value?.trim()&&value.length<=300&&!/[\x00-\x1f\x7f]/.test(value)?undefined:'Укажите однострочную команду до 300 символов.'}));
    }
  }
  return deploymentSettings(settings);
}
