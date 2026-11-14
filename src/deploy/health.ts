import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { z } from "zod";
import { readLimitedBody } from "../security/boundaries.js";

export function validateHealthPath(path: string): string {
  if (!/^\/[a-zA-Z0-9/_-]*$/.test(path) || path.startsWith("//") || path.length > 200) throw new Error("Health path должен иметь вид / или /health.");
  return path;
}
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 6) {
    const groups = address.toLowerCase().split(":");
    return /^[23]/i.test(address) && groups[0] !== "2002" && groups[0] !== "3fff"
      && !(groups[0] === "2001" && (parseInt(groups[1] || "0", 16) < 0x200 || parseInt(groups[1]!, 16) === 0xdb8));
  }
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number) as [number, number, number];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254
    || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 2)
    || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)
    || a === 203 && b === 0 && c === 113);
}
export async function resolveHealthAddresses(hostname: string, signal: AbortSignal, resolver = lookup): Promise<{ address: string; family: number }[]> {
  let addresses;
  try { addresses = await resolver(hostname, { all: true }); }
  catch (error) {
    if (["ENOTFOUND", "EAI_AGAIN"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw new Error("Не удалось проверить DNS публичного адреса приложения.");
  }
  // VPN fake-IP ranges are not real destinations. Resolve only Cloud.ru's own public app domain
  // through a fixed HTTPS resolver, then apply the same public-IP checks and TLS pinning.
  const fake = (ip: string) => /^198\.(?:18|19)\./.test(ip) || /^2001:0*2:/i.test(ip);
  if ((/^[a-z0-9-]+\.(?:containerapps\.ru|s3-website\.cloud\.ru)$/.test(hostname) || hostname === "api.telegram.org") && addresses.length && addresses.every((entry) => fake(entry.address))) {
    try {
      const url = new URL("https://dns.google/resolve"); url.searchParams.set("name", hostname); url.searchParams.set("type", "A");
      url.searchParams.set("edns_client_subnet", "0.0.0.0/0");
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      if (!response.ok) { await response.body?.cancel(); return []; }
      const data = z.object({ Status: z.literal(0), Answer: z.array(z.object({ type: z.number(), data: z.string() })).max(32) })
        .safeParse(JSON.parse(await readLimitedBody(response)));
      if (!data.success) return [];
      addresses = data.data.Answer.filter((entry) => entry.type === 1 && isIP(entry.data) === 4).map((entry) => ({ address: entry.data, family: 4 }));
    } catch { signal.throwIfAborted(); return []; }
  }
  if (addresses.some((entry) => !isPublicAddress(entry.address))) throw new Error("Health check заблокировал внутренний или служебный IP.");
  return addresses;
}
export async function healthy(publicUrl: string, healthPath: string, signal: AbortSignal): Promise<boolean> {
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || isIP(url.hostname)) throw new Error("Cloud.ru вернул недопустимый публичный адрес.");
  const addresses = await resolveHealthAddresses(url.hostname, signal);
  if (!addresses.length) return false;
  const address = addresses[0]!;
  return new Promise((resolve) => {
    // Pin the resolved address while retaining TLS hostname verification; no redirects or credentials.
    const req = request({ hostname: address.address, family: address.family, servername: url.hostname,
      port: 443, path: validateHealthPath(healthPath), method: "GET", headers: { Host: url.hostname }, rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }, (res) => { const ok = Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 400); res.destroy(); resolve(ok); });
    req.on("error", () => resolve(false)); req.end();
  });
}

/** A harmless empty update checks both webhook authentication paths before registration. */
export async function verifyTelegramWebhook(publicUrl: string, route: string, secret: string, signal: AbortSignal): Promise<void> {
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.containerapps\.ru$/.test(url.hostname) || url.username || url.password || url.port || url.search || url.hash) throw new Error("Недопустимый адрес проверки webhook.");
  const addresses = await resolveHealthAddresses(url.hostname, signal);
  const address = addresses[0];
  if (!address) throw new Error("Webhook пока недоступен по DNS.");
  async function probe(value: string): Promise<number> {
    return new Promise(resolve => {
      const body = JSON.stringify({ update_id: 0 });
      const req = request({ hostname: address!.address, family: address!.family, servername: url.hostname, port: 443,
        path: validateHealthPath(route), method: "POST", rejectUnauthorized: true,
        headers: { Host: url.hostname, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
          "X-Telegram-Bot-Api-Secret-Token": value },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      }, response => { const status = response.statusCode ?? 0; response.destroy(); resolve(status); });
      req.on("error", () => resolve(0)); req.end(body);
    });
  }
  const refused = await probe("deployment-agent-invalid-webhook-secret");
  if (![401, 403].includes(refused)) throw new Error("Обработчик webhook должен отклонять запросы с неправильным X-Telegram-Bot-Api-Secret-Token кодом 401 или 403.");
  const accepted = await probe(secret);
  if (accepted < 200 || accepted >= 300) throw new Error("Обработчик webhook не принял проверочный запрос с правильным секретом.");
}

/** VM address comes from an ownership-checked provider response, not repository content. */
export async function healthyVm(address: string, healthPath: string, signal: AbortSignal): Promise<boolean> {
  if (!isPublicAddress(address) || isIP(address) !== 4) throw new Error("Проверка VM требует публичный IPv4.");
  const hostname = `${address}.sslip.io`;
  return new Promise(resolve => {
    const req = request({ hostname: address, servername: hostname, port: 443, path: validateHealthPath(healthPath),
      method: "GET", headers: { Host: hostname }, rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }, res => {
      const ok = Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 400); res.destroy(); resolve(ok);
    });
    req.on("error", () => resolve(false)); req.end();
  });
}
