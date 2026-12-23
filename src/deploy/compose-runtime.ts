import { randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { WORKER_IMAGE } from "../sandbox/local-docker.js";
import { fileURLToPath } from "node:url";
import { deploymentSettings } from "./settings.js";
import { type ComposeApplicationPlan } from "./compose-plan.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { inspectRuntimeIdentity, type RuntimeIdentity } from "../sandbox/runtime-identity.js";
import { trackProgress } from "../sandbox/progress.js";
import { telegramEgress } from "../sandbox/telegram-egress.js";
import { componentCommand } from "./component-command.js";
import { COMPONENT_RESOURCES } from "./component-resources.js";
import type { ServiceEnvironment } from "./compose-local.js";

/** Only agent-owned network/volumes and a single loopback port survive normalization. */
type LocalRuntimeService = Record<string, unknown> & { networks: string[] | Record<string, unknown> };
export function renderLocalCompose(plan: ComposeApplicationPlan, images: Record<string, string>, environments: ServiceEnvironment,
  jobId: string, entryService: string, entryPort: number, users: Record<string, string> = {}, identities: Record<string, RuntimeIdentity> = {}): {
    services: Record<string, LocalRuntimeService>; configs: Record<string, unknown>; networks: Record<string, unknown>; volumes: Record<string, unknown>;
  } {
  z.uuid().parse(jobId);
  if (!plan.services[entryService]) throw new Error("HTTP-сервис отсутствует в плане.");
  const services: Record<string, LocalRuntimeService> = {};
  const labels = { "deploy-agent.compose-job": jobId };
  const configs: Record<string, unknown> = {};
  if (plan.services["agent-gateway"]) throw new Error("Имя agent-gateway зарезервировано для локального входа.");
  for (const [name, service] of Object.entries(plan.services)) {
    if (!images[name]) throw new Error(`Нет образа сервиса ${name}.`);
    const identity = identities[name];
    const startup = componentCommand(service);
    const resources = COMPONENT_RESOURCES[service.resourceProfile ?? "small"];
    if (identity) {
      configs[`${name}-passwd`] = { file: `./identity-${name}-passwd` };
      configs[`${name}-group`] = { file: `./identity-${name}-group` };
    }
    services[name] = {
      image: images[name], pull_policy: "never", platform: "linux/amd64",
      labels, init: true, restart: "unless-stopped", read_only: true,
      user: users[name] ?? "1000:1000",
      ...(identity ? { configs: [{ source: `${name}-passwd`, target: "/etc/passwd" },
        { source: `${name}-group`, target: "/etc/group" }] } : {}),
      cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
      cpus: resources.cpu, mem_limit: `${resources.memoryMiB}m`, memswap_limit: `${resources.memoryMiB}m`, pids_limit: 128,
      tmpfs: ["/tmp:rw,nosuid,nodev,size=67108864,mode=1777", "/run:rw,nosuid,nodev,size=16777216,mode=1777",
        "/var/cache/nginx:rw,nosuid,nodev,size=67108864,mode=1777"],
      environment: Object.fromEntries(Object.entries(environments[name] ?? {}).map(([key, value]) => [key, value.replace(/\$/g, () => "$$")])),
      ...(service.command === undefined ? {} : { command: service.command }),
      ...(service.entrypoint === undefined ? {} : { entrypoint: service.entrypoint }),
      ...(service.workingDir === undefined ? {} : { working_dir: service.workingDir }),
      ...startup,
      ...(startup.command ? { command: startup.command.map(part => part.replace(/\$/g, () => "$$")) } : {}),
      ...(service.healthcheck === undefined ? {} : { healthcheck: { ...service.healthcheck,
        test: typeof service.healthcheck.test === "string" ? service.healthcheck.test.replace(/\$/g, () => "$$") :
          service.healthcheck.test.map((part) => part.replace(/\$/g, () => "$$")) } }),
      ...(service.dependsOn.length ? { depends_on: Object.fromEntries(service.dependsOn.map((dependency) => [dependency,
        { condition: service.dependencyConditions[dependency] ?? "service_started" }])) } : {}),
      volumes: (service.volumes ?? []).map((volume) => ({ type: "volume", source: volume.name, target: volume.target, read_only: volume.readOnly ?? false })),
      logging: { driver: "local", options: { "max-size": "1m", "max-file": "2" } },
      networks: service.aliases ? { application: { aliases: service.aliases } } : ["application"],
    };
    if (service.egressDestinations?.length) {
      if (name !== "agent-api-egress") throw new Error("Внешняя сеть доступна только шлюзу API.");
      services[name]!.networks = ["application", "api-egress"];
    }
  }
  // Internal Docker networks intentionally suppress published ports. Only this trusted
  // fixed-target relay joins the ingress network. Project containers retain no egress.
  const relay = `const http=require('node:http');http.createServer((req,res)=>{
    if(!req.url.startsWith('/')||req.url.startsWith('//')){res.writeHead(400);res.end();return;}
    const upstream=http.request({hostname:${JSON.stringify(entryService)},port:${entryPort},path:req.url,method:req.method,
      headers:{...req.headers,host:${JSON.stringify(entryService)}}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
    upstream.setTimeout(30000,()=>upstream.destroy());upstream.on('error',()=>{res.writeHead(502);res.end();});
    req.on('aborted',()=>upstream.destroy());req.pipe(upstream);
  }).listen(8080,'0.0.0.0');`;
  services["agent-gateway"] = { image: WORKER_IMAGE, pull_policy: "never", labels,
    user: "1000:1000", command: ["node", "-e", relay], entrypoint: [], read_only: true,
    cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"], cpus: 0.2, mem_limit: "128m", pids_limit: 64,
    ports: [{ target: 8080, published: "0", host_ip: "127.0.0.1", protocol: "tcp" }],
    depends_on: [entryService], networks: ["application", "ingress"], restart: "unless-stopped",
    logging: { driver: "local", options: { "max-size": "1m", "max-file": "2" } } };
  return { services, configs, networks: { application: { internal: true, labels }, ingress: { labels },
    ...(plan.services["agent-api-egress"] ? { "api-egress": { labels } } : {}) },
    volumes: Object.fromEntries(plan.volumes.map((name) => [name, { labels }])) };
}

export async function startComposeRuntime(input: {
  id: string; directory: string; plan: ComposeApplicationPlan; images: Record<string, string>;
  environments: ServiceEnvironment; users: Record<string, string>; entryService: string; entryPort: number;
  signal: AbortSignal; progress: (message: string) => void; migrationCommand?: string; telegram?: boolean; publicPort?: number;
}): Promise<string> {
  const { id, directory, signal, progress } = input;
  await runProcess("docker", ["build", "--platform", "linux/amd64", "--tag", WORKER_IMAGE,
    fileURLToPath(new URL("../../docker/worker", import.meta.url))], { signal, timeoutMs: 8 * 60_000, label: "Подготовка входа приложения" });
  const runtimeFile = path.join(directory, "compose.runtime.json");
  const identities: Record<string, RuntimeIdentity> = {};
  for (const name of Object.keys(input.plan.services)) {
    const identity = await inspectRuntimeIdentity(input.images[name]!, input.users[name] ?? "1000:1000", id, directory, name, signal);
    if (identity) {
      identities[name] = identity;
      for (const [suffix, contents] of [["passwd", identity.passwd], ["group", identity.group]] as const) {
        const filename = path.join(directory, `identity-${name}-${suffix}`);
        const temporary = `${filename}.${randomUUID()}`;
        await writeFile(temporary, contents, { flag: "wx", mode: 0o444 });
        // Windows prevents replacing a read-only config file during an update.
        await chmod(filename, 0o600).catch(error => { if (error.code !== "ENOENT") throw error; });
        await rename(temporary, filename);
      }
    }
  }
  const document = renderLocalCompose(input.plan, input.images, input.environments, id, input.entryService, input.entryPort, input.users, identities);
  for (const volume of input.plan.volumes) {
    const owner = Object.entries(input.plan.services).find(([, service]) => service.volumes.some(mount => mount.name === volume && !mount.readOnly));
    if (!owner) continue;
    const name = `agent-${id}_${volume}`;
    const existing = await runProcess("docker", ["volume", "inspect", name], { signal }).then(value => JSON.parse(value)[0]).catch(() => undefined);
    if (existing) {
      if (existing.Labels?.["deploy-agent.compose-job"] !== id) throw new Error("Том принадлежит другому приложению.");
      continue;
    }
    const [uidText, gidText = uidText] = (input.users[owner[0]] ?? "1000:1000").split(":");
    const uid = z.coerce.number().int().positive().parse(uidText), gid = z.coerce.number().int().positive().parse(gidText);
    await runProcess("docker", ["volume", "create", "--label", `deploy-agent.compose-job=${id}`, "--label", `com.docker.compose.project=agent-${id}`,
      "--label", `com.docker.compose.volume=${volume}`, name], { signal });
    await trackProgress("Подготавливаем том приложения", () => runProcess("docker", ["run", "--rm",
      "--label", `deploy-agent.compose-job=${id}`, "--network", "none", "--read-only", "--cap-drop", "ALL", "--cap-add", "CHOWN",
      "--user", "0:0", "--security-opt", "no-new-privileges:true", "--memory", "128m", "--pids-limit", "32",
      "--mount", `type=volume,source=${name},target=/data,volume-nocopy`, "--entrypoint", "node", WORKER_IMAGE,
      "-e", `require('node:fs').chownSync('/data',${uid},${gid})`], { signal, timeoutMs: 120_000, label: "Подготовка нового хранилища" }),
      ({ elapsedSeconds }) => progress(`Подготавливаем том приложения · ${elapsedSeconds} с`));
  }
  if (input.publicPort !== undefined) {
    const port = z.number().int().min(1025).max(65535).parse(input.publicPort);
    document.services["agent-gateway"]!.ports = [`127.0.0.1:${port}:8080`];
  }
  if (input.telegram) {
    const egress = await telegramEgress(id, signal);
    Object.assign(document.networks, { telegram: { external: true, name: egress.network } });
    const service = document.services[input.entryService]!;
    Object.assign(service, { extra_hosts: [`api.telegram.org:${egress.address}`] });
    if (Array.isArray(service.networks)) service.networks.push("telegram");
    else Object.assign(service.networks!, { telegram: {} });
  }
  await writeFile(runtimeFile, JSON.stringify(document), { flag: "wx", mode: 0o600 });
  const args = ["compose", "--project-name", `agent-${id}`, "--file", runtimeFile];
  try {
    if (process.platform === "win32") await runProcess("icacls", [runtimeFile, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { signal, label: "Защита runtime-переменных" });
    if (input.migrationCommand) {
      progress("Подготавливаем тестовую базу данных");
      await runProcess("docker", [...args, "up", "-d", "--no-build", "--wait", "--wait-timeout", "120", "database"], { signal, timeoutMs: 180_000, label: "Запуск PostgreSQL" });
      await runProcess("docker", [...args, "run", "--rm", "--no-deps", "--entrypoint", "/bin/sh", input.entryService, "-c", input.migrationCommand],
        { signal, timeoutMs: 180_000, label: "Подготовка таблиц PostgreSQL", stderrFile: path.join(directory, "migration.log") });
    }
    progress("Запускаем компоненты приложения");
    try {
      await trackProgress("Ожидаем компоненты приложения", () => runProcess("docker", [...args, "up", "-d", "--no-build", "--remove-orphans", "--wait", "--wait-timeout", "120"],
        { signal, timeoutMs: 180_000, label: "Запуск приложения", stderrFile: path.join(directory, "compose-start.log") }),
        ({ elapsedSeconds }) => progress(`Ожидаем готовности компонентов · ${elapsedSeconds} с`));
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Приложение не смогло запуститься. Проверяем настройки компонентов и сохраняем диагностику. Откройте отчёт командой npm run dev -- history ${id}.`, { cause: error });
    }
  } finally { await rm(runtimeFile, { force: true }); }
  const endpoint = await runProcess("docker", ["port", `agent-${id}-agent-gateway-1`, "8080/tcp"], { signal, label: "Получение URL" });
  const match = /^127\.0\.0\.1:(\d+)$/.exec(endpoint);
  if (!match) throw new Error("Не удалось определить ссылку приложения.");
  return `http://127.0.0.1:${match[1]}`;
}

export async function captureComposeFailure(jobId: string, directory: string, environments: ServiceEnvironment): Promise<string[]> {
  const rows = await runProcess("docker", ["ps", "-a", "--filter", `label=deploy-agent.compose-job=${jobId}`,
    "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}'], { timeoutMs: 10_000 });
  const reports = [];
  const privateValues = Object.fromEntries(Object.values(environments).flatMap((values, index) =>
    Object.values(values).map((value, number) => [`VALUE_${index}_${number}`, value])));
  const settings = { ...deploymentSettings(), env: privateValues };
  for (const row of rows.split("\n").filter(Boolean)) {
    const [id, service] = row.split(" ");
    if (!id || !/^[a-f0-9]{12,64}$/.test(id) || !service || !/^[a-z][a-z0-9_-]{0,62}$/.test(service)) continue;
    const state = JSON.parse(await runProcess("docker", ["inspect", "--format", "{{json .State}}", id], { timeoutMs: 10_000 }));
    let stderr = "";
    const stdout = await runProcess("docker", ["logs", "--tail", "60", id], { timeoutMs: 10_000,
      onStderrLine: (line) => { stderr = (stderr + "\n" + line).slice(-8000); } });
    reports.push({ service, status: state.Status, health: state.Health?.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled,
      logExcerpt: redactDiagnosticLog(stdout + "\n" + stderr, settings) });
  }
  await writeFile(path.join(directory, "components-failure.json"), JSON.stringify(reports, null, 2), { mode: 0o600 });
  return reports.filter(item => item.health === "unhealthy").map(item => item.service);
}
