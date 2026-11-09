import { createHash } from "node:crypto";
import { z } from "zod";
import type { LlmConfig } from "../config.js";
import { readLimitedBody } from "../security/boundaries.js";
import { SafeModelError } from "../domain/errors.js";
export const LLM_RATE_SOURCES = {
  cloudru: "https://cloud.ru/documents/tariffs/evolution/foundation-models",
  gigachat: "https://developers.sber.ru/docs/ru/gigachat/tariffs/individual-tariffs",
  ultra: "https://developers.sber.ru/docs/ru/gigachat/models/gigachat-3-ultra",
} as const;
/** Positive paid rates must be verified by the owner; chat/model inputs cannot set them. */
export const OwnerLlmTariffSchema = z.strictObject({ provider: z.enum(["cloudru", "gigachat"]), model: z.string().regex(/^[A-Za-z0-9_/.:+-]{1,150}$/),
  inputNanoRublesPerMillion: z.string().regex(/^[1-9]\d{0,17}$/), outputNanoRublesPerMillion: z.string().regex(/^[1-9]\d{0,17}$/),
  source: z.enum([LLM_RATE_SOURCES.cloudru, LLM_RATE_SOURCES.gigachat]), checkedAt: z.iso.datetime() });
export type OwnerLlmTariff = z.infer<typeof OwnerLlmTariffSchema>;
export interface LlmTariff { provider: string; model: string; mode: "owner-verified-paid" | "freemium-only";
  inputNanoRublesPerMillion: string; outputNanoRublesPerMillion: string; source: string; checkedAt: string; sourceHash?: string }
export function verifyUltraFreemium(modelHtml: string, tariffsHtml: string): void {
  const text = (html: string) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;|\u00a0/g, " ").replace(/\s+/g, " ");
  const model = text(modelHtml), tariffs = text(tariffsHtml);
  if (!/GigaChat-3-Ultra/.test(model) || !/доступная физическим лицам в рамках Freemium/.test(model)
    || !/Физлица и юрлица на платных тарифах доступа к Ultra пока не имеют/.test(model)
    || !/Freemium/.test(tariffs) || !/50 000 000/.test(tariffs) || !/GigaChat-3-Ultra/.test(tariffs)) {
    throw new SafeModelError("Не подтверждён бесплатный тариф Ultra. Нужна проверенная владельцем цена; платный запрос не отправлен.");
  }
}
export async function resolveLlmTariff(config: LlmConfig, owner: OwnerLlmTariff | undefined, signal: AbortSignal): Promise<LlmTariff> {
  const provider = config.provider === "gigachat" ? "gigachat" : "cloudru";
  if (owner) {
    const rate = OwnerLlmTariffSchema.parse(owner);
    const age = Date.now() - Date.parse(rate.checkedAt);
    if (rate.provider !== provider || rate.model !== config.model || rate.source !== LLM_RATE_SOURCES[provider] || age < -60000 || age > 86400000
      || config.provider === "gigachat" && config.scope !== "GIGACHAT_API_PERS") {
      throw new SafeModelError("Тариф LLM не соответствует провайдеру/модели или устарел. Запрос не отправлен.");
    }
    return { ...rate, mode: "owner-verified-paid" };
  }
  if (config.provider !== "gigachat" || config.model !== "GigaChat-3-Ultra" || config.scope !== "GIGACHAT_API_PERS") {
    throw new SafeModelError("Цена LLM неизвестна. Владелец должен подтвердить тариф для денежного лимита; запрос не отправлен.");
  }
  const read = async (url: string) => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
    if (!response.ok) { await response.body?.cancel(); throw new SafeModelError("Официальные условия LLM недоступны. Запрос не отправлен."); }
    return readLimitedBody(response);
  };
  const [model, tariffs] = await Promise.all([read(LLM_RATE_SOURCES.ultra), read(LLM_RATE_SOURCES.gigachat)]);
  verifyUltraFreemium(model, tariffs);
  return { provider, model: config.model, mode: "freemium-only", inputNanoRublesPerMillion: "0", outputNanoRublesPerMillion: "0",
    source: LLM_RATE_SOURCES.ultra, checkedAt: new Date().toISOString(), sourceHash: createHash("sha256").update(model).update(tariffs).digest("hex") };
}
