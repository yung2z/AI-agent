import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { readLimitedBody } from "../security/boundaries.js";

class CloudHttpError extends Error {}

/** Fixed provider endpoints; response bodies and request credentials never enter errors. */
export class InfrastructureApi {
  private token = "";
  private expires = 0;
  constructor(private readonly config: CloudruConfig, private readonly service: "compute" | "postgresql" | "mk8s", private readonly request: typeof fetch = fetch) {}
  private async send(url: string, options: RequestInit, signal: AbortSignal, missing = false): Promise<unknown> {
    try {
      const response = await this.request(url, { ...options, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      if (missing && response.status === 404) { await response.body?.cancel(); return null; }
      if (!response.ok) {
        await response.body?.cancel();
        const hint = response.status === 401 ? " Проверьте локальные учётные данные сервисного аккаунта Cloud.ru."
          : response.status === 403 ? " Проверьте роли сервисного аккаунта в выбранном проекте Cloud.ru." : "";
        throw new CloudHttpError(`Cloud.ru ${this.service}: HTTP ${response.status}.${hint}`);
      }
      if (response.status === 204) return null;
      return JSON.parse(await readLimitedBody(response));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CloudHttpError) throw error;
      throw new Error(`Cloud.ru ${this.service}: соединение прервано или ответ недопустим. Проверьте состояние перед повтором создания.`);
    }
  }
  async accessToken(signal: AbortSignal): Promise<string> {
    if (!this.token || Date.now() >= this.expires) {
      const auth = z.object({ access_token: z.string().min(1).max(32768) }).safeParse(await this.send("https://iam.api.cloud.ru/api/v1/auth/token", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keyId: this.config.keyId, secret: this.config.keySecret }),
      }, signal));
      if (!auth.success) throw new Error("Cloud.ru: недопустимый ответ IAM.");
      this.token = auth.data.access_token; this.expires = Date.now() + 45 * 60_000;
    }
    return this.token;
  }
  async call(method: "GET" | "POST" | "PUT" | "DELETE", pathname: string, signal: AbortSignal, body?: unknown, missing = false) {
    if (!pathname.startsWith("/") || pathname.startsWith("//") || /[\\\r\n]/.test(pathname)) throw new Error("Недопустимый путь API.");
    const token = await this.accessToken(signal);
    return this.send(`https://${this.service}.api.cloud.ru${pathname}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, signal, missing);
  }
}
