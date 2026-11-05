import type { ProjectAnalysis } from "../railpack.js";
import { RESOURCE_PROFILES, type DeploymentSettings } from "../deploy/settings.js";
import type { DeploymentReview } from "../deploy/orchestrator.js";

export function printDeploymentPlan(analysis: ProjectAnalysis, settings: DeploymentSettings): void {
  const resource = RESOURCE_PROFILES[settings.profile];
  const frontend = settings.kind === "frontend" || settings.kind === "auto" && analysis.isStaticFrontend;
  console.error(`\nПлан развёртывания\n  Приложение: ${frontend ? `статический фронтенд (${settings.staticDirectory})` : `${analysis.runtime ?? analysis.providers.join(", ")} HTTP-сервер`}`);
  console.error(`  Сборка: Railpack → отдельный BuildKit → Docker-образ`);
  console.error(`  Размещение: Cloud.ru Container Service, публичный HTTPS URL`);
  console.error(`  Ресурсы: ${resource.cpu} vCPU / ${resource.memory}, экземпляры ${settings.keepWarm ? "1" : "0"}–1`);
  console.error(`  HTTP-порт: ${settings.port}; проверка: ${settings.healthPath}; после сборки — локальная проверка и проверка облачного URL`);
  console.error(`  Переменные: runtime ${Object.keys(settings.env).join(", ") || "нет"}; публичная сборка ${Object.keys(settings.buildEnv).join(", ") || "нет"}`);
  console.error(`  Публикация начнётся только после успешной сборки и проверки.\n`);
}
export function printDeploymentReview(review: DeploymentReview): void {
  console.error(`\nГотово к публикации\n  Источник: ${review.sourceIdentity}\n  Cloud.ru проект: ${review.projectId}\n  Сервис: ${review.service}\n  Образ: ${review.image}\n  Ресурсы: ${review.resources.cpu} vCPU / ${review.resources.memory}, экземпляры ${review.resources.minInstances}–${review.resources.maxInstances}\n  Порт: ${review.port}\n`);
}
