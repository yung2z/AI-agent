import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { readLimitedBody } from "../security/boundaries.js";
import { setTimeout as delay } from "node:timers/promises";

// Only this task's unique repository can be removed. Credentials go to a fixed Cloud.ru identity endpoint.
export async function removeRegistryArtifact(config: CloudruConfig, jobId: string): Promise<void> {
  if (!z.uuid().safeParse(jobId).success || !/^[a-z0-9-]+\.cr\.cloud\.ru$/.test(config.registry)) throw new Error("Недопустимая область очистки реестра.");
  const signal = AbortSignal.timeout(60_000), repo = `agent-${jobId}`;
  async function call(url: string | URL, options: RequestInit = {}) {
    try { return await fetch(url, { ...options, signal, redirect: "error" }); }
    catch { throw new Error("Artifact Registry: ошибка соединения при очистке."); }
  }
  const probe = await call(`https://${config.registry}/v2/`);
  const challenge = probe.headers.get("www-authenticate") ?? "";
  await probe.body?.cancel();
  const realm = challenge.match(/realm="([^"]+)"/)?.[1], registryId = challenge.match(/service="([^"]+)"/)?.[1];
  if (realm !== "https://id.cloud.ru/auth/system/docker/token" || !z.uuid().safeParse(registryId).success) throw new Error("Artifact Registry: неизвестный протокол авторизации очистки.");
  const authUrl = new URL(realm);
  authUrl.searchParams.set("service", "");
  authUrl.searchParams.append("scope", "ar.product.info");
  authUrl.searchParams.append("scope", `repository:${registryId}/${repo}:pull,push,delete`);
  const auth = await call(authUrl, { headers: { Authorization: `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}` } });
  if (!auth.ok) { await auth.body?.cancel(); throw new Error(`Artifact Registry: HTTP ${auth.status} при авторизации очистки.`); }
  let data: unknown;
  try { data = JSON.parse(await readLimitedBody(auth)); }
  catch { throw new Error("Artifact Registry: недопустимый ответ авторизации."); }
  const parsed = z.object({ token: z.string().max(32768).optional(), access_token: z.string().max(32768).optional() }).safeParse(data);
  const token = parsed.success ? parsed.data.token ?? parsed.data.access_token : undefined;
  if (!token) throw new Error("Artifact Registry: токен очистки не получен.");
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.oci.image.index.v1+json" };
  const manifestUrl = `https://${config.registry}/v2/${repo}/manifests/snapshot`;
  const head = await call(manifestUrl, { method: "HEAD", headers });
  await head.body?.cancel();
  if (head.status === 404) return;
  const digest = head.headers.get("docker-content-digest");
  if (!head.ok || !digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`Artifact Registry: не удалось проверить образ для очистки (HTTP ${head.status}).`);
  const deleted = await call(`https://${config.registry}/v2/${repo}/manifests/${digest}`, { method: "DELETE", headers });
  await deleted.body?.cancel();
  if ([401, 403].includes(deleted.status)) throw new Error("Artifact Registry: для удаления образа нужна роль ar.admin на исходный реестр; ar.registry.editor разрешает только push/pull.");
  if (![200, 202, 204, 404].includes(deleted.status)) throw new Error(`Artifact Registry: удаление образа не подтверждено (HTTP ${deleted.status}).`);
  if (deleted.status === 404) return;
  for (let attempt = 0; attempt < 5; attempt++) {
    const check = await call(`https://${config.registry}/v2/${repo}/manifests/${digest}`, { method: "HEAD", headers });
    await check.body?.cancel();
    if (check.status === 404) return;
    if (!check.ok) break;
    await delay(1000, undefined, { signal });
  }
  throw new Error("Artifact Registry: удаление ещё не подтверждено; повторите очистку.");
}
