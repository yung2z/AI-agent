import { randomUUID } from "node:crypto";
import { request } from "node:https";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import type { GigaChatConfig } from "../config.js";
import { SafeModelError } from "../domain/errors.js";
import { MAX_API_RESPONSE_BYTES } from "../security/boundaries.js";
import { llmRequestSignal } from "./budget.js";
import { recordModelUsage } from "./usage.js";

const TokenSchema = z.object({ access_token: z.string().min(1), expires_at: z.number().positive() });
const CompletionSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string(),
    message: z.object({ content: z.string() }),
  })).min(1),
});

class HttpError extends Error {
  constructor(readonly status: number) { super(); }
}

// TLS-настройка применяется только к запросам этого клиента, без изменения окружения Node.
export function createGigaChatRequester(config: GigaChatConfig) {
  if (!config.verifySslCerts) throw new SafeModelError("GigaChat: отключение проверки TLS-сертификатов запрещено.");
  let ca: string[] | undefined;
  if (config.caBundleFile) {
    try { ca = [...rootCertificates, readFileSync(config.caBundleFile, "utf8")]; }
    catch { throw new SafeModelError("GigaChat: не удалось прочитать GIGACHAT_CA_BUNDLE_FILE."); }
  }
  let token: z.infer<typeof TokenSchema> | undefined;
  let pendingToken: Promise<z.infer<typeof TokenSchema>> | undefined;

  function post(url: string, headers: Record<string, string>, body: string, timeoutMs = 30_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method: "POST", rejectUnauthorized: true,
        ...(ca ? { ca } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(llmRequestSignal() ? [llmRequestSignal()!] : [])]),
        headers: { Accept: "application/json", ...headers },
      }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new HttpError(res.statusCode ?? 0));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_API_RESPONSE_BYTES) {
            res.destroy(new Error("Response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
          catch { reject(new SafeModelError("GigaChat: API вернул некорректный JSON.")); }
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  async function getToken() {
    if (token && token.expires_at > Date.now() + 60_000) return token;
    pendingToken ??= post("https://ngw.devices.sberbank.ru:9443/api/v2/oauth", {
      Authorization: `Basic ${config.credentials}`,
      RqUID: randomUUID(),
      "Content-Type": "application/x-www-form-urlencoded",
    }, new URLSearchParams({ scope: config.scope }).toString())
      .then((response) => {
        token = TokenSchema.parse(response);
        return token;
      }).finally(() => { pendingToken = undefined; });
    return pendingToken;
  }

  return async function requestText(system: string, input: string, timeoutMs = 30_000, responseSchema?: Record<string, unknown>): Promise<string> {
    try {
      const body = JSON.stringify({
        model: config.model, max_tokens: 2000, stream: false,
        ...(responseSchema ? { response_format: { type: "json_schema", schema: responseSchema, strict: true } } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content: input }],
      });
      async function complete() {
        const current = await getToken();
        return post(`${config.baseURL.replace(/\/+$/, "")}/chat/completions`, {
          Authorization: `Bearer ${current.access_token}`, "Content-Type": "application/json",
        }, body, timeoutMs);
      }
      let response;
      try { response = await complete(); }
      catch (error) {
        if (!(error instanceof HttpError) || error.status !== 401 || !token) throw error;
        token = undefined;
        response = await complete();
      }
      recordModelUsage(response);
      const choice = CompletionSchema.parse(response).choices[0]!;
      if (choice.finish_reason === "length") {
        throw new SafeModelError("GigaChat: ответ обрезан по лимиту токенов.");
      }
      if (choice.finish_reason !== "stop" || !choice.message.content.trim()) {
        throw new SafeModelError("GigaChat: API ответил, но завершённого текстового ответа нет.");
      }
      return choice.message.content;
    } catch (error) {
      if (error instanceof SafeModelError) throw error;
      if (error instanceof HttpError) {
        const hints: Record<number, string> = {
          400: "Проверьте модель, scope и параметры запроса.",
          401: "Проверьте ключ авторизации GIGACHAT_CREDENTIALS и scope.",
          402: "Проверьте баланс и оплату сервиса.",
          403: "Проверьте права ключа и доступ к модели.",
          404: "Проверьте GIGACHAT_MODEL и GIGACHAT_BASE_URL.",
          429: "Достигнут лимит запросов или квота. Повторите позже.",
        };
        throw new SafeModelError(`GigaChat: HTTP ${error.status} — ${hints[error.status] ?? "Ошибка API. Повторите позже."}`);
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new SafeModelError(`GigaChat: истекло время ожидания ответа (${timeoutMs / 1000} секунд).`);
      }
      if (error instanceof z.ZodError) {
        throw new SafeModelError("GigaChat: неожиданный формат ответа API.");
      }
      throw new SafeModelError("GigaChat: не удалось установить соединение. Проверьте сеть, DNS и сертификаты TLS.");
    }
  };
}
