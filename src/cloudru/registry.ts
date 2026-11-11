import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runProcess } from "../sandbox/process.js";
import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { readLimitedBody } from "../security/boundaries.js";
import { setTimeout as delay } from "node:timers/promises";
import { redactDiagnosticLog } from "../deploy/diagnostics.js";
import { deploymentSettings } from "../deploy/settings.js";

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

export async function publishDockerImage(image: string, target: string, config: CloudruConfig, directory: string, signal: AbortSignal): Promise<string> {
  const dockerConfig = path.join(directory, "docker-auth");
  await mkdir(dockerConfig, { mode: 0o700 });
  await writeFile(path.join(dockerConfig, "config.json"), "{}", { mode: 0o600 });
  const command = async (args: string[], stdin?: string) => {
    for (let attempt = 0; ; attempt++) {
      let diagnostic = "";
      try {
        return await runProcess("docker", ["--config", dockerConfig, ...args], {
          signal, timeoutMs: 5 * 60_000, label: "Публикация образа", ...(stdin ? { stdin } : {}),
          onStderrLine: line => { diagnostic = (diagnostic + "\n" + line).slice(-8000); },
        });
      } catch (error) {
        const failure = diagnostic || (error instanceof Error ? error.message : "Ошибка реестра");
        if (attempt < 2 && ["login", "push"].includes(args[0]!) &&
          /\b(?:429|502|503|504)\b|connection reset|i\/o timeout|TLS handshake timeout|temporary failure in name resolution/i.test(failure)) {
          await delay((attempt + 1) * 1000, undefined, { signal });
          continue;
        }
        const settings = deploymentSettings({ env: { REGISTRY_ID: config.keyId, REGISTRY_SECRET: config.keySecret } });
        const message = redactDiagnosticLog(failure, settings);
        await writeFile(path.join(directory, "registry-push.log"), message, { mode: 0o600 }).catch(() => {});
        throw new Error(`Не удалось завершить публикацию образа в Cloud.ru (${args[0]}). Диагностика сохранена в registry-push.log.`, { cause: error });
      }
    }
  };
  try {
    await command(["login", config.registry, "--username", config.keyId, "--password-stdin"], `${config.keySecret}\n`);
    await command(["tag", image, target]);
    await command(["push", target]);
    const digests: unknown = JSON.parse(await command(["image", "inspect", "--format", "{{json .RepoDigests}}", target]));
    const repository = target.slice(0, target.lastIndexOf(":"));
    const digest = Array.isArray(digests) && digests.find((entry: unknown) => typeof entry === "string"
      && entry.startsWith(`${repository}@sha256:`) && /@sha256:[a-f0-9]{64}$/.test(entry));
    if (typeof digest !== "string") throw new Error("Не удалось подтвердить digest опубликованного образа.");
    return digest;
  } finally { await rm(dockerConfig, { recursive: true, force: true }); }
}
