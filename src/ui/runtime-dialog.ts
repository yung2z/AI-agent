import { select, isCancel } from "@clack/prompts";
import type { RuntimeObservation } from "../deploy/observations.js";
import type { ProjectAnalysis } from "../railpack.js";
import type { DeploymentSettings } from "../deploy/settings.js";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { DeploymentCancelledError, SafeModelError } from "../domain/errors.js";
export async function reviewRuntime(observation: RuntimeObservation, analysis: ProjectAnalysis, settings: DeploymentSettings, signal: AbortSignal, advanced = true, affordableProfiles?: DeploymentSettings["profile"][]): Promise<DeploymentSettings["profile"]> {
  if (advanced) console.error(`\nЗамер после старта: память ${observation.memoryMiB?.toFixed(1) ?? "нет данных"} МиБ, CPU ${observation.cpuPercent ?? "нет данных"}%. Это не нагрузочный тест.`);
  if (Object.keys(settings.env).length) {
    if (advanced) console.error("При заданных runtime-переменных наблюдения приложения остаются локальными. Сохраняем выбранный профиль.");
    return settings.profile;
  }
  try {
    const advice = await createLlmClient(loadLlmConfig()).requestDeploymentAdvice(analysis, settings.expectedRps, { purpose: settings.purpose, keepWarm: settings.keepWarm }, observation);
    signal.throwIfAborted(); if (advanced) console.error(`Рекомендация после проверки: ${advice.explanation}`);
    if (!advanced) return affordableProfiles?.includes(advice.profile) ? advice.profile : settings.profile;
    if (advice.profile === settings.profile) return settings.profile;
    const profile = await select({ message: "Изменить профиль? Новые ресурсы пройдут HTTP-проверку и проверку стоимости.", output: process.stderr, signal,
      initialValue: settings.profile, options: [{ value: settings.profile, label: `Сохранить ${settings.profile}` }, { value: advice.profile, label: `Выбрать ${advice.profile}, предложенный моделью` }] });
    if (isCancel(profile)) throw new DeploymentCancelledError("Пересмотр ресурсов отменён.");
    return profile;
  } catch (error) { if (error instanceof DeploymentCancelledError) throw error; signal.throwIfAborted(); if (advanced && error instanceof SafeModelError) console.error(error.message); if (advanced) console.error("Рекомендация после замера недоступна; сохраняем выбранный профиль."); return settings.profile; }
}
