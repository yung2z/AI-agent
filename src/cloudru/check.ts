import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { readLimitedBody } from "../security/boundaries.js";

const TokenSchema = z.object({ access_token: z.string().min(1) });
const RegistriesSchema = z.object({
  registries: z.array(z.object({ name: z.string().min(1) })),
  nextPageToken: z.string().nullish(),
});
const ContainersSchema = z.object({ data: z.array(z.unknown()) });

// Только IAM-аутентификация и GET-запросы. Эта проверка не доказывает права на запись.
export async function checkCloudruAccess(config: CloudruConfig) {
  async function requestJson(service: string, url: string | URL, options: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...options, signal: AbortSignal.timeout(30_000), redirect: "error",
      });
    } catch (error) {
      const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
      throw new Error(timeout
        ? `Cloud.ru ${service}: истекло время ожидания (30 секунд).`
        : `Cloud.ru ${service}: ошибка соединения. Проверьте сеть, DNS и TLS.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hints: Record<number, string> = {
        401: "Проверьте Key ID, Key Secret и срок действия ключа доступа.",
        403: "Проверьте роли сервисного аккаунта в указанном проекте.",
        404: "Проверьте проект и доступность API сервиса.",
        429: "Достигнут лимит запросов. Повторите позже.",
      };
      throw new Error(`Cloud.ru ${service}: HTTP ${response.status}. ${hints[response.status] ?? "Ошибка API; повторите позже."}`);
    }
    try { return JSON.parse(await readLimitedBody(response)) as unknown; }
    catch { throw new Error(`Cloud.ru ${service}: не удалось прочитать JSON-ответ API.`); }
  }

  function parse<T>(schema: z.ZodType<T>, data: unknown, service: string): T {
    const result = schema.safeParse(data);
    if (!result.success) throw new Error(`Cloud.ru ${service}: неожиданный формат ответа API.`);
    return result.data;
  }

  const auth = parse(TokenSchema, await requestJson("IAM", "https://iam.api.cloud.ru/api/v1/auth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keyId: config.keyId, secret: config.keySecret }),
  }), "IAM");
  const headers = { Authorization: `Bearer ${auth.access_token}`, Accept: "application/json" };

  const appsUrl = new URL("https://containers.api.cloud.ru/v1/containers");
  appsUrl.searchParams.set("projectId", config.projectId);
  parse(ContainersSchema, await requestJson("Container Apps", appsUrl, { method: "GET", headers }), "Container Apps");

  let nextPageToken: string | undefined;
  const seenTokens = new Set<string>();
  for (let page = 0; page < 100; page++) {
    const url = new URL("https://ar.api.cloud.ru/v1/registries");
    url.searchParams.set("projectId", config.projectId);
    if (nextPageToken) url.searchParams.set("pageToken", nextPageToken);
    const result = parse(RegistriesSchema,
      await requestJson("Artifact Registry", url, { method: "GET", headers }), "Artifact Registry");
    if (result.registries.some((registry) => `${registry.name}.cr.cloud.ru` === config.registry)) {
      return {
        ok: true as const, authentication: true,
        containerApps: { readable: true },
        registry: { found: true, uri: config.registry },
        note: "Проверены авторизация и чтение. Права на загрузку образов и создание контейнеров этой командой не проверяются.",
      };
    }
    if (!result.nextPageToken) {
      throw new Error("Cloud.ru: реестр CLOUDRU_REGISTRY не найден среди доступных в CLOUDRU_PROJECT_ID. Проверьте адрес реестра, проект и роли.");
    }
    if (seenTokens.has(result.nextPageToken)) break;
    seenTokens.add(result.nextPageToken);
    nextPageToken = result.nextPageToken;
  }
  throw new Error("Cloud.ru: не удалось завершить просмотр страниц Artifact Registry.");
}
