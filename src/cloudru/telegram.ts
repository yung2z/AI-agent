import { z } from "zod";
import { readLimitedBody } from "../security/boundaries.js";

const tokenSchema = z.string().regex(/^\d{5,20}:[a-zA-Z0-9_-]{20,100}$/);

/** Tokens are used only by this fixed-endpoint executor and never enter error text. */
export class TelegramBot {
  private readonly token: string;
  constructor(token: string, private readonly request: typeof fetch = fetch) {
    const parsed = tokenSchema.safeParse(token);
    if (!parsed.success) throw new Error("Проверьте токен, полученный от BotFather.");
    this.token = parsed.data;
  }
  private async call(method: "getMe" | "setWebhook" | "getWebhookInfo" | "deleteWebhook", body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    try {
      const response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      const result = z.object({ ok: z.boolean(), result: z.unknown() }).parse(JSON.parse(await readLimitedBody(response)));
      if (!response.ok || !result.ok) throw new Error();
      return result.result;
    } catch { throw new Error(`Telegram не подтвердил операцию ${method}. Проверьте токен и доступность Telegram API.`); }
  }
  async identity(signal: AbortSignal) {
    return z.object({ id: z.number().int(), is_bot: z.literal(true), username: z.string().regex(/^[a-zA-Z0-9_]{5,64}$/) })
      .parse(await this.call("getMe", {}, signal));
  }
  async webhookInfo(signal: AbortSignal) {
    return z.object({ url: z.string(), pending_update_count: z.number().int(), last_error_message: z.string().optional() })
      .parse(await this.call("getWebhookInfo", {}, signal));
  }
  async setWebhook(url: string, secret: string, signal: AbortSignal): Promise<void> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !/^[a-z0-9-]+\.containerapps\.ru$/.test(parsed.hostname) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("Недопустимый адрес webhook.");
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(secret)) throw new Error("Недопустимый секрет проверки webhook.");
    await this.call("setWebhook", { url, secret_token: secret, drop_pending_updates: false }, signal);
    if ((await this.webhookInfo(signal)).url !== url) throw new Error("Telegram не подтвердил новый webhook.");
  }
  async enablePolling(signal: AbortSignal): Promise<void> {
    await this.call("deleteWebhook", { drop_pending_updates: false }, signal);
  }
  async removeOwnedWebhook(url: string, signal: AbortSignal): Promise<void> {
    if ((await this.webhookInfo(signal)).url === url) await this.enablePolling(signal);
  }
}
