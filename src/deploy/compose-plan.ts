import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import type { ComponentProfile } from "./component-resources.js";

const MAX_COMPOSE_BYTES = 256 * 1024;
export const COMPOSE_FILE_NAMES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

export interface ComposeServicePlan {
  resourceProfile?: ComponentProfile;
  kind?: "worker";
  initialization?: string[];
  imageCommand?: string[];
  imageEntrypoint?: string[];
  egressHosts?: string[];
  egressDestinations?: string[];
  image?: string;
  build?: { context: string; dockerfile?: string };
  command?: string | string[];
  entrypoint?: string | string[];
  workingDir?: string;
  aliases?: string[];
  environment: Record<string, string>;
  dependsOn: string[];
  ports: number[];
  volumes: { name: string; target: string; readOnly?: boolean }[];
  dependencyConditions: Record<string, "service_started" | "service_healthy">;
  healthcheck?: { test: string | string[]; interval?: string; timeout?: string; retries?: number; start_period?: string };
}
export interface ComposeApplicationPlan { services: Record<string, ComposeServicePlan>; volumes: string[] }

export class ComposePlanError extends Error {}
function fail(message: string): never { throw new ComposePlanError(`Конфигурация Docker Compose требует проверки. ${message}`); }
function plain(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} должен быть объектом.`);
  return value as Record<string, unknown>;
}
function safeText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value) || /\$\{?|\$[A-Za-z_]/.test(value)) fail(`${label} должен быть непустой строкой без подстановок переменных и управляющих символов.`);
  return value;
}
function safeRelative(value: string, label: string): string {
  if (value === ".") return ".";
  const normalized = value.replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.startsWith("\\") || /^[a-zA-Z]:/.test(normalized) || normalized.includes("\\") || normalized.split("/").some((part) => !part || part === "." || part === "..")) fail(`${label} должен оставаться внутри исходного проекта.`);
  return normalized;
}
function validName(value: string): boolean { return /^[a-z][a-z0-9_-]{0,62}$/.test(value); }
function composeDefaults(value: unknown): unknown {
  return typeof value === "string" ? value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^{}$]+)\}/g, "$1") : value;
}
function safeImage(value: unknown, label: string): string {
  const image = safeText(composeDefaults(value), label);
  if (image.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(image) || image.endsWith(":") || image.includes("..")) fail(`${label} имеет недопустимый формат.`);
  return image;
}
function safeContainerTarget(target: string): boolean {
  if (!target.startsWith("/") || target.includes("\\") || /[\u0000-\u001f\u007f]/.test(target)) return false;
  const parts = target.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) return false;
  const normalized = `/${parts.join("/")}`;
  return !["/", "/proc", "/sys", "/dev", "/etc", "/var/run", "/run", "/root", "/home"].some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}
function portNumber(value: unknown): number {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,5}$/.test(text)) fail("порт должен быть числом от 1 до 65535.");
  const port = Number(text); if (port < 1 || port > 65535) fail("порт должен быть числом от 1 до 65535."); return port;
}

export async function readComposePlan(sourceDirectory: string, composeFile?: string,
  prepare?: (document: Record<string, unknown>, filename: string) => Promise<Record<string, unknown>>): Promise<ComposeApplicationPlan | undefined> {
  const root = await realpath(sourceDirectory);
  let selected: string | undefined;
  if (composeFile !== undefined) {
    safeRelative(composeFile, "путь к Compose-файлу");
    if (!/\.ya?ml$/.test(composeFile)) fail("Compose-файл должен иметь расширение .yaml или .yml.");
    selected = composeFile;
  } else {
    for (const name of COMPOSE_FILE_NAMES) {
      try { await lstat(path.join(root, name)); selected = name; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  if (!selected) return undefined;
  const filename = path.join(root, selected), parent = await realpath(path.dirname(filename));
  const relativeParent = path.relative(root, parent);
  if (relativeParent === ".." || relativeParent.startsWith(`..${path.sep}`) || path.isAbsolute(relativeParent)) fail("Compose-файл должен находиться внутри проекта.");
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_COMPOSE_BYTES) fail("файл должен быть обычным файлом размером не более 256 КиБ.");
  const text = await readFile(filename, "utf8");
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length) fail("YAML содержит ошибку или повторяющийся ключ.");
  const document = plain(doc.toJS({ maxAliasCount: 20 }), "корень");
  const top = prepare ? await prepare(document, selected) : document;
  return parseComposeDocument(top, selected);
}

export function parseComposeDocument(input: unknown, selected = "compose.yaml"): ComposeApplicationPlan {
  const top = plain(input, "корень");
  if (Object.keys(top).some((key) => !["name", "services", "volumes", "networks", "version"].includes(key))) fail("обнаружен неподдерживаемый раздел верхнего уровня.");
  const declaredVolumes = plain(top.volumes ?? {}, "volumes");
  const volumeNames = Object.keys(declaredVolumes);
  if (volumeNames.length > 24) fail("разрешено не более 24 именованных томов.");
  for (const [name, raw] of Object.entries(declaredVolumes)) {
    if (!validName(name)) fail("недопустимое имя тома.");
    const config = plain(raw ?? {}, `том ${name}`);
    if (Object.keys(config).some((key) => key !== "labels") || config.external === true || config.name !== undefined || config.driver !== undefined) fail("внешние и настраиваемые тома запрещены.");
  }
  if (top.networks !== undefined) {
    const networks = plain(top.networks, "networks");
    for (const value of Object.values(networks)) if (Object.keys(plain(value ?? {}, "network")).length) fail("настраиваемые сети запрещены.");
  }
  const rawServices = plain(top.services, "services");
  if (Object.keys(rawServices).length > 12) fail("разрешено не более 12 сервисов.");
  const services: Record<string, ComposeServicePlan> = {};
  const allowed = new Set(["image", "build", "command", "environment", "depends_on", "ports", "expose", "volumes", "healthcheck", "networks", "working_dir", "entrypoint", "container_name", "restart", "x-agent-kind"]);
  const forbidden = new Set(["privileged", "devices", "cap_add", "network_mode", "pid", "ipc", "extra_hosts", "env_file", "secrets", "configs", "runtime", "security_opt", "volumes_from", "userns_mode", "build.secrets", "build.ssh", "build.args"]);
  for (const [name, value] of Object.entries(rawServices)) {
    if (!validName(name)) fail("недопустимое имя сервиса.");
    const config = plain(value, `сервис ${name}`);
    const containerName = composeDefaults(config.container_name);
    if (containerName !== undefined && (typeof containerName !== "string" || !validName(containerName))) fail(`сервис ${name}: недопустимый container_name.`);
    if (config.restart !== undefined && !["always", "unless-stopped"].includes(String(config.restart))) fail(`сервис ${name}: для постоянно работающего приложения требуется restart always или unless-stopped.`);
    for (const key of Object.keys(config)) if (forbidden.has(key) || !allowed.has(key)) fail(`сервис ${name}: параметр ${key} не поддерживается исполнителем деплоя.`);
    const service: ComposeServicePlan = { environment: {}, dependsOn: [], dependencyConditions: {}, ports: [], volumes: [] };
    if (config["x-agent-kind"] !== undefined) {
      if (config["x-agent-kind"] !== "worker") fail("x-agent-kind допускает только worker.");
      service.kind = "worker";
    }
    if (typeof containerName === "string" && containerName !== name) service.aliases = [containerName];
    if (config.image !== undefined) service.image = safeImage(config.image, `image сервиса ${name}`);
    if (config.build !== undefined) {
      const build = typeof config.build === "string" ? { context: config.build } : plain(config.build, `build сервиса ${name}`);
      if (Object.keys(build).some((key) => !["context", "dockerfile"].includes(key))) fail(`build сервиса ${name}: поддерживаются только context и dockerfile.`);
      const rawContext = build.context === undefined ? "." : safeText(build.context, "build context");
      if (rawContext.startsWith("/") || rawContext.includes("\\") || /^[a-zA-Z]:/.test(rawContext)) fail("build context должен оставаться внутри исходного проекта.");
      const context = safeRelative(path.posix.normalize(path.posix.join(path.posix.dirname(selected), rawContext)), "build context");
      service.build = { context };
      if (build.dockerfile !== undefined) service.build.dockerfile = safeRelative(safeText(build.dockerfile, "Dockerfile"), "Dockerfile");
    }
    if (!service.image && !service.build) fail(`сервис ${name} должен иметь image или build.`);
    if (config.command !== undefined) {
      if (typeof config.command === "string") service.command = safeText(config.command, "command");
      else if (Array.isArray(config.command) && config.command.length && config.command.length <= 64) service.command = config.command.map((part) => safeText(part, "command"));
      else fail("command должен быть строкой или непустым списком строк.");
    }
    if (config.entrypoint !== undefined) {
      if (typeof config.entrypoint === "string") service.entrypoint = safeText(config.entrypoint, "entrypoint");
      else if (Array.isArray(config.entrypoint) && config.entrypoint.length && config.entrypoint.length <= 64) service.entrypoint = config.entrypoint.map((part) => safeText(part, "entrypoint"));
      else fail("entrypoint должен быть строкой или непустым списком строк.");
    }
    if (config.working_dir !== undefined) {
      const dir = safeText(config.working_dir, "working_dir");
      if (!dir.startsWith("/") || dir.split("/").some((part) => part === "..") || dir.includes("\\")) fail("working_dir должен быть абсолютным безопасным путём.");
      service.workingDir = dir;
    }
    if (config.environment !== undefined) {
      const envValue = (value: unknown): string => {
        if (typeof value !== "string" || value.length > 8192 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail("environment принимает только безопасные строковые значения до 8192 символов.");
        // Keep simple Compose references intact for the executor to resolve from explicit runtime inputs.
        const stripped = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[-?]([^{}$]*))?\}/g, "");
        if (/[{}]/.test(stripped) || /\$(?!\{)/.test(stripped)) fail("environment поддерживает только ${VAR} и ${VAR:-default}.");
        return value;
      };
      if (Array.isArray(config.environment)) {
        if (config.environment.length > 80) fail("разрешено не более 80 переменных окружения на сервис.");
        for (const item of config.environment) {
          if (typeof item !== "string" || item.length > 4096 || !item.trim()) fail("environment должен содержать строки.");
          const line = item, index = line.indexOf("=");
          if (index < 1) fail("environment не может передавать переменные из окружения хоста.");
          const key = line.slice(0, index), val = line.slice(index + 1);
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) fail("недопустимая переменная окружения.");
          service.environment[key] = envValue(val);
        }
      } else {
        const values = plain(config.environment, "environment");
        if (Object.keys(values).length > 80) fail("разрешено не более 80 переменных окружения на сервис.");
        for (const [key, val] of Object.entries(values)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) fail("environment принимает только явные строковые значения.");
          service.environment[key] = envValue(val);
        }
      }
    }
    if (config.depends_on !== undefined) {
      if (Array.isArray(config.depends_on)) service.dependsOn = [...new Set(config.depends_on.map((dep) => safeText(dep, "depends_on")))];
      else {
        const deps = plain(config.depends_on, "depends_on");
        for (const [dep, rawCondition] of Object.entries(deps)) {
          const condition = plain(rawCondition, "depends_on condition");
          if (Object.keys(condition).some((key) => !["condition", "restart"].includes(key)) ||
            condition.restart !== undefined && typeof condition.restart !== "boolean") fail("depends_on поддерживает condition и restart.");
          const value = condition.condition ?? "service_started";
          if (value !== "service_started" && value !== "service_healthy") fail("depends_on допускает только service_started или service_healthy.");
          service.dependsOn.push(safeText(dep, "depends_on")); service.dependencyConditions[dep] = value;
        }
      }
    }
    if (config.ports !== undefined) {
      if (!Array.isArray(config.ports)) fail("ports должен быть списком.");
      for (const rawPort of config.ports) {
        let container: unknown;
        if (typeof rawPort === "number" || typeof rawPort === "string") {
          const rawText = String(rawPort);
          if (rawText.includes("/") && !/^\d{1,5}\/(?:tcp|udp)$/.test(rawText.split(":").at(-1)!)) fail("поддерживаются только протоколы tcp и udp.");
          const textPort = rawText.split("/")[0]!;
          const parts = textPort.split(":"); container = parts.at(-1);
          if (parts.length > 2) portNumber(parts.at(-2));
        } else {
          const port = plain(rawPort, "port mapping");
          if (Object.keys(port).some((key) => !["target", "published", "protocol", "host_ip", "mode", "name", "app_protocol"].includes(key))) fail("port mapping содержит неподдерживаемые параметры.");
          if (port.host_ip !== undefined) fail("привязка порта к интерфейсу хоста запрещена.");
          if (port.protocol !== undefined && port.protocol !== "tcp" && port.protocol !== "udp") fail("поддерживаются только протоколы tcp и udp.");
          container = port.target; if (port.published !== undefined) portNumber(port.published);
        }
        service.ports.push(portNumber(container));
      }
      service.ports = [...new Set(service.ports)];
    }
    if (config.expose !== undefined) {
      if (!Array.isArray(config.expose)) fail("expose должен быть списком.");
      service.ports.push(...config.expose.map((port) => portNumber(String(port).split("/")[0])));
      service.ports = [...new Set(service.ports)];
    }
    if (config.volumes !== undefined) {
      if (!Array.isArray(config.volumes)) fail("volumes должен быть списком.");
      for (const rawMount of config.volumes) {
        let source: string, target: string;
        let readOnly: boolean | undefined;
        if (typeof rawMount === "string") {
          const parts = rawMount.split(":");
          if (parts.length < 2 || parts.length > 3 || parts.length === 3 && !["ro", "rw"].includes(parts[2]!)) fail("Для именованных томов разрешены режимы ro и rw.");
          source = parts[0]!; target = parts[1]!;
          if (parts.length === 3) readOnly = parts[2] === "ro";
        } else {
          const mount = plain(rawMount, "volume mount");
          if (mount.type !== "volume" || mount.source === undefined || Object.keys(mount).some((key) => !["type", "source", "target", "read_only", "consistency"].includes(key))) fail("разрешены только именованные тома.");
          source = safeText(mount.source, "volume source"); target = safeText(mount.target, "volume target");
          if (mount.read_only !== undefined && typeof mount.read_only !== "boolean") fail("volume read_only должен быть булевым значением.");
          readOnly = mount.read_only as boolean | undefined;
        }
        if (/(?:^|\/)docker\.sock$/.test(source)) fail(`Сервис ${name} требует доступ к Docker-демону хоста. Подготовьте конфигурацию приложения с отдельным HTTP-входом для Kubernetes.`);
        if (!volumeNames.includes(source)) fail(`Сервис ${name} подключает каталог хоста или необъявленный том. Для новых данных задайте именованный том в volumes. Существующие данные требуют отдельного переноса.`);
        if (!safeContainerTarget(target)) fail("mount должен использовать безопасный путь назначения внутри контейнера.");
        service.volumes.push({ name: source, target, ...(readOnly === undefined ? {} : { readOnly }) });
      }
    }
    if (config.networks !== undefined) {
      const entries = Array.isArray(config.networks) ? config.networks : Object.keys(plain(config.networks, "service networks"));
      if (entries.some((network) => network !== "default")) fail("разрешена только стандартная сеть Compose.");
      if (!Array.isArray(config.networks)) for (const rawNetwork of Object.values(plain(config.networks, "service networks"))) if (Object.keys(plain(rawNetwork ?? {}, "service network")).length) fail("настройка стандартной сети не поддерживается.");
    }
    if (config.healthcheck !== undefined) {
      const health = plain(config.healthcheck, "healthcheck");
      if (Object.keys(health).some((key) => !["test", "interval", "timeout", "retries", "start_period", "disable"].includes(key)) || health.disable === true) fail("healthcheck содержит неподдерживаемые параметры.");
      if (typeof health.test !== "string" && (!Array.isArray(health.test) || !health.test.length || health.test.length > 32 || health.test.some((part) => typeof part !== "string" || part.length > 1024))) fail("healthcheck.test должен быть строкой или коротким списком строк.");
      const durations: Partial<NonNullable<ComposeServicePlan["healthcheck"]>> = {};
      for (const key of ["interval", "timeout", "start_period"] as const) if (health[key] !== undefined) durations[key] = safeText(health[key], `healthcheck.${key}`);
      if (health.retries !== undefined && (!Number.isInteger(health.retries) || (health.retries as number) < 1 || (health.retries as number) > 20)) fail("healthcheck.retries должен быть от 1 до 20.");
      service.healthcheck = { test: health.test as string | string[], ...durations, ...(health.retries === undefined ? {} : { retries: health.retries as number }) };
    }
    services[name] = service;
  }
  const addresses = new Set([...Object.keys(services), "agent-gateway"]);
  for (const service of Object.values(services)) for (const alias of service.aliases ?? []) {
    if (addresses.has(alias)) fail("имя контейнера конфликтует с адресом другого сервиса.");
    addresses.add(alias);
  }
  for (const [name, service] of Object.entries(services)) for (const dep of service.dependsOn) {
    if (!services[dep]) fail(`сервис ${name} зависит от неизвестного сервиса ${dep}.`);
    if (service.dependencyConditions[dep] === "service_healthy" && !services[dep]!.healthcheck) fail(`зависимость ${dep} использует service_healthy без healthcheck.`);
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(name: string): void { if (visiting.has(name)) fail("зависимости сервисов образуют цикл."); if (visited.has(name)) return; visiting.add(name); for (const dep of services[name]!.dependsOn) visit(dep); visiting.delete(name); visited.add(name); }
  for (const name of Object.keys(services)) visit(name);
  return { services, volumes: volumeNames };
}
