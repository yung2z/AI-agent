import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SandboxJob } from "../sandbox/types.js";
import { TEST_POSTGRES_IMAGE } from "../sandbox/postgres-check.js";
import { runProcess } from "../sandbox/process.js";
import type { DeploymentSettings } from "./settings.js";
import type { ComposeApplicationPlan } from "./compose-plan.js";
import { captureComposeFailure, cleanupLocalCompose, startComposeRuntime } from "./compose-local.js";

/** Temporary development executor for the same analyzed and tested application image. */
export async function startApplicationPreview(job: SandboxJob, image: string, settings: DeploymentSettings,
  signal: AbortSignal, progress: (message: string) => void, existing?: { id: string; directory: string; url: string }): Promise<string> {
  const runtime = existing ? { ...job, id: existing.id, directory: existing.directory } : job;
  const plan: ComposeApplicationPlan = { services: { app: { image, environment: {}, dependsOn: [], dependencyConditions: {},
    ports: [settings.port], volumes: [] } }, volumes: [] };
  const images: Record<string, string> = { app: image };
  const users: Record<string, string> = { app: "1000:1000" };
  const environments: Record<string, Record<string, string>> = { app: { ...settings.env, PORT: String(settings.port), NODE_ENV: "production" } };
  if (settings.database) {
    if (settings.database.mode !== "managed") throw new Error("Для этой проверки выберите новую тестовую PostgreSQL. Подключение внешней БД требует отдельного доступа к сети.");
    const previousConnection = settings.env[settings.database.connectionVariable];
    let password = randomBytes(24).toString("hex");
    if (previousConnection) {
      const connection = new URL(previousConnection);
      if (connection.hostname !== "database" || connection.port !== "5432" || connection.username !== "app" ||
        connection.pathname !== "/app" || !/^[a-f0-9]{48}$/.test(connection.password)) throw new Error("Сохранённое подключение локальной БД не соответствует этому приложению.");
      password = connection.password;
    }
    environments.app![settings.database.connectionVariable] = `postgresql://app:${password}@database:5432/app`;
    settings.env[settings.database.connectionVariable] = environments.app![settings.database.connectionVariable]!;
    environments.database = { POSTGRES_USER: "app", POSTGRES_PASSWORD: password, POSTGRES_DB: "app" };
    plan.services.database = { image: TEST_POSTGRES_IMAGE, environment: {}, dependsOn: [], dependencyConditions: {}, ports: [],
      volumes: [{ name: "database-data", target: "/var/lib/postgresql/data" }],
      healthcheck: { test: ["CMD", "pg_isready", "-U", "app", "-d", "app"], interval: "2s", timeout: "2s", retries: 20 } };
    plan.services.app!.dependsOn = ["database"];
    plan.services.app!.dependencyConditions.database = "service_healthy";
    plan.volumes.push("database-data");
    progress("Подготавливаем PostgreSQL для проверки приложения");
    await runProcess("docker", ["pull", TEST_POSTGRES_IMAGE], { signal, timeoutMs: 180_000, label: "Загрузка PostgreSQL" });
    images.database = TEST_POSTGRES_IMAGE; users.database = "999:999";
  }
  const services = Object.keys(plan.services);
  await writeFile(path.join(runtime.directory, "application.json"), JSON.stringify({ services, entryService: "app", entryPort: settings.port,
    components: services.map((name) => ({ name, dependencies: plan.services[name]!.dependsOn, image: images[name],
      environmentNames: Object.keys(environments[name] ?? {}) })) }, null, 2), { mode: 0o600 });
  await writeFile(path.join(runtime.directory, "compose-state.json"), JSON.stringify({ jobId: runtime.id, services,
    entryService: "app", entryPort: settings.port, volumes: plan.volumes, images: Object.values(images) }, null, 2), { mode: 0o600 });
  try {
    const publicPort = existing ? Number(new URL(existing.url).port) : undefined;
    const url = await startComposeRuntime({ id: runtime.id, directory: runtime.directory, plan, images, environments, users,
      entryService: "app", entryPort: settings.port, signal, progress,
      telegram: Boolean(settings.bot),
      ...(publicPort ? { publicPort } : {}),
      ...(!existing && settings.database?.migrationCommand ? { migrationCommand: settings.database.migrationCommand } : {}) });
    for (let attempt = 0; attempt < 60; attempt++) {
      if (attempt % 10 === 0) progress("Ожидаем ответ сайта после запуска");
      try {
        const response = await fetch(url + settings.healthPath, { redirect: "manual", signal: AbortSignal.timeout(2000) });
        await response.body?.cancel();
        if (response.status >= 200 && response.status < 400) return url;
      } catch { signal.throwIfAborted(); }
      await delay(1000, undefined, { signal });
    }
    throw new Error("Запущенное приложение не ответило на HTTP-проверку.");
  } catch (error) {
    await captureComposeFailure(runtime.id, runtime.directory, environments).catch(() => {});
    await cleanupLocalCompose(runtime.id);
    throw error;
  }
}
