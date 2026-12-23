import { AsyncLocalStorage } from "node:async_hooks";
import { SafeModelError } from "../domain/errors.js";
import { resolveLlmTariff, type LlmTariff, type OwnerLlmTariff } from "./pricing.js";
import type { LlmConfig } from "../config.js";
import { chargeKopecks } from "../cloudru/pricing.js";
export interface LlmRequestBudget { maxRequests: number; requests: number; inputBytes: number; signal?: AbortSignal;
  maxKopecks?: number; reservedKopecks?: number; authorizedRequests?: number; ownerTariff?: OwnerLlmTariff; tariff?: LlmTariff }
const budgets = new AsyncLocalStorage<LlmRequestBudget>();
export function withLlmBudget<T>(budget: LlmRequestBudget, action: () => Promise<T>): Promise<T> { return budgets.run(budget, action); }
export function reserveLlmRequest(system: string, input: string): void {
  const budget = budgets.getStore(); if (!budget) return;
  budget.signal?.throwIfAborted();
  const bytes = Buffer.byteLength(system) + Buffer.byteLength(input);
  if (budget.requests >= budget.maxRequests) throw new SafeModelError("Исчерпан лимит обращений к модели для задания.");
  budget.requests++; budget.inputBytes += bytes;
}
export function llmRequestSignal(): AbortSignal | undefined { return budgets.getStore()?.signal; }
export async function authorizeLlmRequest(config: LlmConfig, system: string, input: string): Promise<void> {
  reserveLlmRequest(system, input);
  const budget = budgets.getStore(); if (!budget) return;
  if (!budget.tariff) budget.tariff = await resolveLlmTariff(config, budget.ownerTariff, budget.signal ?? AbortSignal.timeout(30000));
  const rate = budget.tariff;
  if (rate.model !== config.model || rate.provider !== (config.provider === "gigachat" ? "gigachat" : "cloudru")) throw new SafeModelError("Смена модели требует новой проверки тарифа.");
  if (rate.mode === "freemium-only" && (config.provider !== "gigachat" || config.scope !== "GIGACHAT_API_PERS")) throw new SafeModelError("Тариф Freemium не соответствует области доступа.");
  // Conservative byte-to-token bound plus message framing; output is capped at 2000 tokens.
  const inputBound = BigInt(Buffer.byteLength(system) + Buffer.byteLength(input) + 128);
  const reserve = chargeKopecks(rate.inputNanoRublesPerMillion, inputBound, 1_000_000n)
    + chargeKopecks(rate.outputNanoRublesPerMillion, 2000n, 1_000_000n);
  const total = (budget.reservedKopecks ?? 0) + reserve;
  if (total > Number.MAX_SAFE_INTEGER) throw new SafeModelError("Расчёт стоимости запросов к модели превысил безопасный предел.");
  if (budget.maxKopecks !== undefined && total > budget.maxKopecks) throw new SafeModelError("Исчерпан денежный лимит LLM для задания. Запрос не отправлен.");
  budget.reservedKopecks = total;
  budget.signal?.throwIfAborted();
  budget.authorizedRequests = (budget.authorizedRequests ?? 0) + 1;
}
