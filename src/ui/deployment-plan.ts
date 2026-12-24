import type { ProjectAnalysis } from "../railpack.js";
import { RESOURCE_PROFILES, type DeploymentSettings } from "../deploy/settings.js";
import type { DeploymentReview } from "../deploy/orchestrator.js";
import { rubles, table } from "./table.js";
import { budgetPeriod } from "../deploy/user-budget.js";

export function printDeploymentPlan(analysis: ProjectAnalysis, settings: DeploymentSettings, advanced = false, preview = false): void {
  const resource = RESOURCE_PROFILES[settings.profile];
  if (Object.keys(settings.secretRefs ?? {}).length) {
    console.error(`Secret Management при запуске в Cloud.ru: ${Object.keys(settings.secretRefs!).join(", ")}. Локальная проверка пройдёт без этих ключей. Доверяйте секреты только проверенному коду.`);
  }
  const frontend = settings.kind === "frontend" || settings.kind === "auto" && analysis.isStaticFrontend;
  if (!preview && frontend && settings.staticHosting === "s3") {
    console.error("\nПлан статического сайта");
    console.error(table(["Что", "Результат"], [
      ["Сборка", `Railpack → проверенный каталог ${settings.staticDirectory}`],
      ["Размещение", "Cloud.ru Object Storage → HTTPS"],
      ["Проверки", "Сборка, тесты при наличии, HTML и файлы сайта"],
    ]));
    console.error("Стоимость будет рассчитана по размеру бандла, запросам и выбранному трафику после сборки.\n");
    return;
  }
  if (preview) {
    console.error("\nПлан проверки приложения");
    console.error(table(["Что", "Результат"], [
      ["Приложение", analysis.detectedFrameworks.join(" + ") || analysis.providers.join(", ")],
      ["Запуск", settings.database ? "Приложение и отдельная тестовая PostgreSQL" : "Приложение с доступной ссылкой"],
      ["Проверки", "Сборка, тесты при наличии, доступность сайта"],
    ]));
    return;
  }
  if (!advanced) {
    console.error("\nВаше приложение");
    console.error(table(["Что", "Результат"], [["Приложение", analysis.detectedFrameworks.join(" + ") || analysis.providers.join(", ")],
      ["Размещение", settings.database ? "Cloud.ru VM + PostgreSQL · HTTPS" : settings.compute === "vm" ? "Cloud.ru VM · HTTPS" : "Cloud.ru · публичная HTTPS-ссылка"], ["Проверки", "Сборка, тесты при наличии, доступность сайта"],
      ["После простоя", settings.database || settings.compute === "vm" || settings.keepWarm ? "Сервер работает постоянно" : "Возможна задержка первого открытия"]]));
    console.error("Стоимость и окончательное подтверждение — после проверки сборки.\n"); return;
  }
  console.error(`\nПлан развёртывания\n  Приложение: ${frontend ? `статический фронтенд (${settings.staticDirectory})` : `${analysis.runtime ?? analysis.providers.join(", ")} HTTP-сервер`}`);
  console.error(`  Сборка: Railpack → отдельный BuildKit → Docker-образ`);
  console.error(`  Размещение: Cloud.ru ${settings.compute === "vm" || settings.database ? "VM" : "Container Service"}, публичный HTTPS URL`);
  console.error(`  Ресурсы: ${resource.cpu} vCPU / ${resource.memory}, экземпляры ${settings.keepWarm ? "1" : "0"}–1`);
  console.error(`  HTTP-порт: ${settings.port}; проверка: ${settings.healthPath}; после сборки — локальная проверка и проверка облачного URL`);
  console.error(`  Переменные: runtime ${Object.keys(settings.env).join(", ") || "нет"}; публичная сборка ${Object.keys(settings.buildEnv).join(", ") || "нет"}`);
  console.error(`  Публикация начнётся только после успешной сборки и проверки.\n`);
}
export function printDeploymentReview(review: DeploymentReview, advanced = false): void {
  console.error(`\nГотово к публикации · оценка на ${budgetPeriod(review.estimate.periodHours)}`);
  console.error(table(["Режим работы", "Работа сервера", "CPU, память и хранение образа"], [
    ["Редкие запуски", `${review.estimate.scenarios.demo.activeInstanceHours} ч`, rubles(review.estimate.scenarios.demo.totalKopecks)],
    ["Регулярное использование", `${review.estimate.scenarios.regular.activeInstanceHours} ч`, rubles(review.estimate.scenarios.regular.totalKopecks)],
    ["Круглосуточно", `${review.estimate.periodHours} ч`, rubles(review.estimate.scenarios.continuous.totalKopecks)],
  ]));
  if (review.monthlyBudgetRub !== undefined) console.error(`Ваш бюджет: ${rubles(review.monthlyBudgetRub * 100)} / месяц.`);
  if (review.estimate.budget) console.error(`Общий бюджет ${rubles(review.estimate.budget.amountRub * 100)} на ${budgetPeriod(review.estimate.budget.periodHours)}.`);
  console.error("Срок задаёт период сметы. Оплата продолжается, пока облачные ресурсы активны.");
  console.error(`Первое скачивание образа: до ${rubles(review.estimate.oneTime.registryInitialPullKopecks)} отдельно.`);
  console.error("Цены с опубликованным НДС. Это сценарии, а не прогноз расхода: дополнительные скачивания образа и внешние услуги отдельно. Бонусы и бесплатные квоты не вычтены.");
  console.error("Перед публикацией тарифы и соответствие бюджету проверяются повторно.");
  if (!advanced) return;
  console.error(`\nГотово к публикации\n  Источник: ${review.sourceIdentity}\n  Cloud.ru проект: ${review.projectId}\n  Сервис: ${review.service}\n  Образ: ${review.image}\n  Ресурсы: ${review.resources.cpu} vCPU / ${review.resources.memory}, экземпляры ${review.resources.minInstances}–${review.resources.maxInstances}\n  Порт: ${review.port}\n`);
  console.error(`  План: ${review.planDigest.slice(0, 16)}. Смета инфраструктуры, RUB с опубликованным НДС:`);
  for (const [name, scenario] of Object.entries(review.estimate.scenarios)) console.error(`    ${name}: ${scenario.activeInstanceHours} ч работы, ${(scenario.totalKopecks / 100).toFixed(2)} ₽ за ${budgetPeriod(review.estimate.periodHours)}`);
  console.error(`  Первое скачивание образа: до ${(review.estimate.oneTime.registryInitialPullKopecks / 100).toFixed(2)} ₽ без вычета free tier.`);
  for (const note of [...review.estimate.assumptions, ...review.estimate.unpriced.map((item) => `Не включено: ${item}`)]) console.error(`  ${note}`);
  console.error(`  Тарифы: редакция ${review.estimate.catalog.cpu.version}; проверены ${review.estimate.catalog.cpu.checkedAt}.\n`);
}
