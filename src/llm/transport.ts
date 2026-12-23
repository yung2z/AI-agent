import OpenAI from "openai";
import type { LlmConfig } from "../config.js";
import { InvalidModelJsonError, SafeModelError } from "../domain/errors.js";
import { createGigaChatRequester } from "./gigachat.js";
import { assertSafeModelOutput, MAX_MODEL_OUTPUT_BYTES, readLimitedBody } from "../security/boundaries.js";
import { authorizeLlmRequest, llmRequestSignal } from "./budget.js";
import { countModelRequest, recordModelUsage } from "./usage.js";

export function createLlmTransport(config: LlmConfig) {
  const providerName = config.provider === "gigachat" ? "GigaChat" : "Cloud.ru";
  const gigaChatRequest = config.provider === "gigachat" ? createGigaChatRequester(config) : undefined;
  const client = config.provider === "gigachat" ? undefined : new OpenAI({
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    timeout: 30_000,
    maxRetries: 0,
    fetch: async (url, options) => {
      const response = await fetch(url, { ...options, redirect: "error" });
      const body = await readLimitedBody(response);
      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(body, { status: response.status, statusText: response.statusText, headers });
    },
  });

  async function requestText(system: string, input: string, timeoutMs = 30_000, responseSchema?: Record<string, unknown>): Promise<string> {
    await authorizeLlmRequest(config, system + (responseSchema ? JSON.stringify(responseSchema) : ""), input);
    countModelRequest();
    if (gigaChatRequest) return gigaChatRequest(system, input, timeoutMs, responseSchema);
    let response;
    try {
      response = await client!.chat.completions.create({
        model: config.model,
        max_tokens: 2000,
        messages: [
          { role: "system", content: system },
          { role: "user", content: input },
        ],
      }, { timeout: timeoutMs, ...(llmRequestSignal() ? { signal: llmRequestSignal()! } : {}) });
    } catch (error) {
      // Не выводим тело ответа, headers и исходный message: там могут быть секреты.
      if (error instanceof OpenAI.APIConnectionTimeoutError) {
        throw new SafeModelError(`Cloud.ru: истекло время ожидания ответа (${timeoutMs / 1000} секунд). Повторите запрос позже.`);
      }
      if (error instanceof OpenAI.APIConnectionError) {
        throw new SafeModelError("Cloud.ru: не удалось установить соединение. Проверьте сеть, DNS, прокси и LLM_BASE_URL.");
      }
      if (error instanceof OpenAI.APIError) {
        const hints: Record<number, string> = {
          400: "API отклонил параметры запроса; проверьте идентификатор модели и поддерживаемые параметры.",
          401: "API не принял ключ. Проверьте LLM_API_KEY: нужен Key Secret для Foundation Models.",
          402: "проверьте баланс и оплату сервиса.",
          403: "доступ запрещён. Проверьте права ключа, срок действия и доступ к модели.",
          404: "модель или endpoint не найдены. Проверьте LLM_MODEL и LLM_BASE_URL.",
          429: "достигнут лимит запросов или квота; проверьте лимиты и повторите позже.",
        };
        const status = error.status;
        throw new SafeModelError(`Cloud.ru: HTTP ${status ?? "неизвестен"} — ${
          status === undefined ? "ошибка API." : hints[status] ?? "ошибка API; повторите позже или проверьте сервис в консоли Cloud.ru."
        }`);
      }
      throw new SafeModelError("Не удалось обработать ответ Cloud.ru.");
    }
    recordModelUsage(response);
    const choice = response.choices[0];
    if (choice?.finish_reason === "length") {
      throw new SafeModelError("Cloud.ru: ответ обрезан по лимиту токенов.");
    }
    if (choice?.finish_reason !== "stop" || !choice.message.content?.trim()) {
      throw new SafeModelError("Cloud.ru: API ответил, но завершённого текстового ответа нет.");
    }
    return choice.message.content;
  }

  async function requestJson(system: string, input: string, timeoutMs = 30_000, responseSchema?: Record<string, unknown>): Promise<unknown> {
    const text = await requestText(system, input, timeoutMs, responseSchema);
    if (Buffer.byteLength(text) > MAX_MODEL_OUTPUT_BYTES) throw new SafeModelError("Ответ модели превышает допустимый размер.");
    try {
      const candidate: unknown = JSON.parse(text);
      assertSafeModelOutput(candidate, [config.provider === "gigachat" ? config.credentials : config.apiKey]);
      return candidate;
    } catch (error) {
      if (error instanceof SafeModelError) throw error;
      throw new InvalidModelJsonError(`${providerName}: модель ответила, но вернула некорректный JSON.`);
    }
  }

  return { requestText, requestJson };
}

export type RequestJson = ReturnType<typeof createLlmTransport>["requestJson"];
