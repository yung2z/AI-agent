import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { readLimitedBody } from "../security/boundaries.js";
import { setTimeout as delay } from "node:timers/promises";
import { deploymentSettings, RESOURCE_PROFILES, type DeploymentSettings } from "../deploy/settings.js";

export const SERVICE_RESOURCES = Object.freeze({ cpu: "0.2", memory: "512Mi", minInstances: 0, maxInstances: 1 });
export function containerPayload(config: CloudruConfig, name: string, image: string, jobId: string, input?: DeploymentSettings) {
  const settings = deploymentSettings(input);
  const resources = RESOURCE_PROFILES[settings.profile];
  if (!/^agent-[a-f0-9-]{36}$/.test(name) || name !== `agent-${jobId}`
    || !image.startsWith(`${config.registry}/agent-${jobId}@sha256:`) || !/sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Недопустимый объект публикации.");
  return {
    name, projectId: config.projectId, description: `deploy-agent-job:${jobId}`,
    configuration: { ingress: { publiclyAccessible: true }, autoDeployments: { enabled: false }, privileged: false },
    template: { timeout: "60s", idleTimeout: "300s", protocol: "http_1",
      scaling: { minInstanceCount: settings.keepWarm ? 1 : resources.minInstances, maxInstanceCount: resources.maxInstances },
      containers: [{ name: "main-app", image, containerPort: settings.port,
        resources: { cpu: resources.cpu, memory: resources.memory },
        env: [{ name: "NODE_ENV", value: "production" },
          ...Object.entries(settings.env).map(([name, value]) => ({ name, value })),
          ...Object.entries(settings.secretRefs ?? {}).map(([name, ref]) =>
            ({ name, type: "secret", value: ref.slice("scsm://".length) }))] }],
    },
  };
}

const AppSchema = z.object({ id: z.uuid(), name: z.string(), description: z.string(), status: z.string().optional(),
  configuration: z.object({ ingress: z.object({ publicUri: z.string().nullish() }) }),
  template: z.object({ containers: z.array(z.object({ image: z.string() })) }).optional(),
});
export interface CloudPublisher {
  revisionReady?(name: string, ownerId: string, image: string, signal: AbortSignal): Promise<boolean>;
  update?(name: string, image: string, ownerId: string, revisionId: string, signal: AbortSignal, settings: DeploymentSettings): Promise<void>;
  create(name: string, image: string, jobId: string, signal: AbortSignal, settings?: DeploymentSettings): Promise<void>;
  publicUrl(name: string, jobId: string, signal: AbortSignal): Promise<string | undefined>;
  removeOwned(name: string, jobId: string): Promise<void>;
}
export class CloudruPublisher implements CloudPublisher {
  private token = "";
  private expiry = 0;
  constructor(private readonly config: CloudruConfig) {}

  private async json(url: string, options: RequestInit, signal: AbortSignal, allow404 = false): Promise<unknown> {
    const operation = `${options.method} ${new URL(url).hostname}${new URL(url).pathname}`;
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error" });
      if (allow404 && response.status === 404) { await response.body?.cancel(); return null; }
      if (allow404 && response.status === 499) {
        const expectedName = decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "");
        const notFound = z.object({ details: z.array(z.object({ reason: z.string(), metadata: z.object({ name: z.string() }) }).passthrough()) })
          .safeParse(JSON.parse(await readLimitedBody(response)));
        if (notFound.success && notFound.data.details.some((detail) => detail.reason === "serverless.serverless_handler.serverless.not_found_by_name" && detail.metadata.name === expectedName)) return null;
        throw new Error("Cloud.ru: HTTP 499. Операция отменена или сервис недоступен.");
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Cloud.ru: HTTP ${response.status}. Проверьте права, квоты и доступную конфигурацию.`); }
      if (response.status === 204 || !response.body) return null;
      const body = await readLimitedBody(response);
      return body.trim() ? JSON.parse(body) as unknown : null;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message.startsWith("Cloud.ru: HTTP")) throw error;
      if (error instanceof SyntaxError) throw new Error(`Cloud.ru: некорректный JSON в ответе на ${operation}.`);
      if (error instanceof Error && error.message === "API response too large") throw new Error(`Cloud.ru: слишком большой ответ на ${operation}.`);
      throw new Error(`Cloud.ru: ошибка соединения при ${operation}. Проверьте доступность API.`);
    }
  }
  private async api(method: string, path: string, signal: AbortSignal, body?: unknown, allow404 = false): Promise<unknown> {
    if (!this.token || Date.now() >= this.expiry) {
      const response = await this.json("https://iam.api.cloud.ru/api/v1/auth/token", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyId: this.config.keyId, secret: this.config.keySecret }),
      }, signal);
      const auth = z.object({ access_token: z.string().min(1).max(32768) }).safeParse(response);
      if (!auth.success) throw new Error("Cloud.ru: недопустимый ответ IAM.");
      this.token = auth.data.access_token; this.expiry = Date.now() + 50 * 60_000;
    }
    const url = new URL(path, "https://containers.api.cloud.ru");
    url.searchParams.set("projectId", this.config.projectId);
    const request = { method, headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    };
    try { return await this.json(url.toString(), request, signal, allow404); }
    catch (error) {
      if (method !== "GET" || !(error instanceof Error) || !error.message.includes("ошибка соединения")) throw error;
      await delay(1000, undefined, { signal });
      return this.json(url.toString(), request, signal, allow404);
    }
  }
  async create(name: string, image: string, jobId: string, signal: AbortSignal, settings?: DeploymentSettings): Promise<void> {
    const existing = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
    if (existing) throw new Error("Сервис с таким именем уже существует; обновление запрещено.");
    const payload = containerPayload(this.config, name, image, jobId, settings);
    for (let attempt = 0; ; attempt++) {
      try { await this.api("POST", "/v2/containers/", signal, payload); return; }
      catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error) || !/HTTP (429|50[0234])\.|ошибка соединения|некорректный JSON|слишком большой ответ/.test(error.message)) throw error;
        const found = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
        if (found) {
          const owned = AppSchema.parse(found);
          if (owned.name !== name || owned.description !== `deploy-agent-job:${jobId}` ||
            owned.template && !owned.template.containers.some(container => container.image === image))
            throw new Error("Результат создания не совпадает с подтверждённым приложением.");
          return;
        }
        if (attempt >= 1) throw error;
      }
    }
  }
  async update(name: string, image: string, ownerId: string, revisionId: string, signal: AbortSignal, settings: DeploymentSettings): Promise<void> {
    const existing = AppSchema.parse(await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal));
    if (existing.name !== `agent-${ownerId}` || name !== existing.name || existing.description !== `deploy-agent-job:${ownerId}`) {
      throw new Error("Сервис для обновления не принадлежит этому деплою.");
    }
    const payload = containerPayload(this.config, `agent-${revisionId}`, image, revisionId, settings);
    await this.api("PATCH", `/v2/containers/${encodeURIComponent(name)}`, signal, {
      template: payload.template,
    });
  }
  async publicUrl(name: string, jobId: string, signal: AbortSignal): Promise<string | undefined> {
    const response = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
    if (!response) return undefined;
    const result = AppSchema.safeParse(response);
    if (!result.success || result.data.name !== name || result.data.description !== `deploy-agent-job:${jobId}`) throw new Error("Cloud.ru: сервис не принадлежит этому заданию или формат API изменился.");
    if (["error", "failed", "deleted"].includes(result.data.status?.toLowerCase() ?? "")) throw new Error("Cloud.ru: сервис завершился с ошибкой или был удалён.");
    const uri = result.data.configuration.ingress.publicUri;
    if (!uri) return undefined;
    if (/^[a-z0-9-]+\.containerapps\.ru$/.test(uri)) return `https://${uri}`;
    if (!uri.startsWith("https://")) throw new Error("Cloud.ru: недопустимый публичный адрес сервиса.");
    return uri;
  }
  async status(name: string, jobId: string, signal: AbortSignal): Promise<{ exists: boolean; status?: string }> {
    const response = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
    if (!response) return { exists: false };
    const result = AppSchema.parse(response);
    if (result.name !== name || result.description !== `deploy-agent-job:${jobId}`) throw new Error("Сервис не принадлежит этому приложению.");
    return { exists: true, status: result.status ?? "unknown" };
  }
  async logs(name: string, ownerId: string, signal: AbortSignal) {
    if (!await this.publicUrl(name, ownerId, signal)) throw new Error("Облачное приложение не найдено.");
    const response = await this.api("GET", `/v2/containers/${encodeURIComponent(name)}/logs`, signal);
    return z.object({ data: z.array(z.object({ timestamp: z.string().max(100), message: z.string().max(65536),
      level: z.string().max(50).optional(), podName: z.string().max(253).optional() })).max(1000) }).parse(response).data;
  }
  async revisionReady(name: string, ownerId: string, image: string, signal: AbortSignal): Promise<boolean> {
    const result = AppSchema.parse(await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal));
    if (result.name !== name || result.description !== `deploy-agent-job:${ownerId}`) throw new Error("Сервис не принадлежит этому приложению.");
    return result.status?.toLowerCase() === "running" && Boolean(result.template?.containers.some(container => container.image === image));
  }
  async removeOwned(name: string, jobId: string): Promise<void> {
    const signal = AbortSignal.timeout(90_000);
    const response = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
    if (!response) return;
    const result = AppSchema.safeParse(response);
    if (!result.success || result.data.name !== name || result.data.description !== `deploy-agent-job:${jobId}`) throw new Error("Отказ удаления: сервис не принадлежит заданию.");
    if (result.data.status?.toLowerCase() === "deleted") return;
    await this.api("DELETE", `/v2/containers/${encodeURIComponent(name)}`, signal, undefined, true);
    while (!signal.aborted) {
      const current = await this.api("GET", `/v1/containers/${encodeURIComponent(name)}`, signal, undefined, true);
      if (!current) return;
      const state = AppSchema.safeParse(current);
      if (!state.success || state.data.name !== name || state.data.id !== result.data.id || state.data.description !== `deploy-agent-job:${jobId}`) throw new Error("Владелец сервиса изменился во время очистки.");
      if (state.data.status?.toLowerCase() === "deleted") return;
      await delay(2000, undefined, { signal }).catch((error) => { if (!signal.aborted) throw error; });
    }
    throw new Error("Cloud.ru: удаление сервиса не подтверждено; требуется повторная очистка.");
  }
}
