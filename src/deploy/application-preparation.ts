import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readComposePlan, parseComposeDocument, ComposePlanError } from "./compose-plan.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { deploymentSettings } from "./settings.js";
import { ComponentProfile, COMPONENT_RESOURCES } from "./component-resources.js";

const relative = z.string().max(240).refine(value => !path.posix.isAbsolute(value) && !value.includes("\\") && !value.split("/").some(part => !part || part === ".." || part === ".") && !/[\x00-\x1f]/.test(value));
const argumentsList = z.array(z.string().max(4096)).min(1).max(32).refine(
  args => !args.some(arg => ["&&", "||", ";", "|", ">", ">>", "<"].includes(arg)),
  "Список аргументов не выполняет операторы оболочки. Используй существующий скрипт или [sh, -c, одна строка команд].");
export const ApplicationPreparationSchema = z.strictObject({
  readFiles: z.array(relative).max(6).default([]),
  components: z.array(z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/), sourceService: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
    kind: z.enum(["http", "worker", "dependency"]), port: z.number().int().min(1).max(65535).nullable(),
    resourceProfile: ComponentProfile.default("small"),
    command: argumentsList.nullable(),
    initialization: argumentsList.nullable(),
    workingDirectory: z.string().max(200).nullable(),
    environmentNames: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)).max(40).default([]),
    egressHosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]$/)).max(12).default([]),
    dependsOn: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)).max(12).default([]),
    volumes: z.array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/), target: z.string().max(240) })).max(12).default([]),
  })).min(1).max(12).nullable(),
  entryService: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/).nullable(),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).default("/"),
  notes: z.array(z.string().max(400)).max(10),
  questions: z.array(z.string().max(300)).max(4).default([]),
});
export type ApplicationPreparation = z.infer<typeof ApplicationPreparationSchema>;
export interface PreparationEvidence { configuration: unknown; files: { name: string; text: string }[]; availableFiles: string[]; answers: string[];
  runtime?: { defaultProfile: string; profiles: typeof COMPONENT_RESOURCES; writableDirectories: string[] }; feedback?: string }
export type PrepareApplication = (evidence: PreparationEvidence) => Promise<ApplicationPreparation>;
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

/** The controller reads files. The model proposes a deployment document which the existing executor validates. */
export async function prepareApplication(root: string, composeFile: string | undefined, propose: PrepareApplication,
  ask?: (questions: string[]) => Promise<string[]>): Promise<{ plan: NonNullable<Awaited<ReturnType<typeof readComposePlan>>>; entryService?: string; healthPath?: string; notes: string[]; generated?: string }> {
  try {
    const plan = await readComposePlan(root, composeFile);
    if (plan && Object.values(plan.services).some(service => service.ports.length)) return { plan, notes: [] };
  } catch (error) { if (!(error instanceof ComposePlanError)) throw error; }
  const availableFiles: string[] = [];
  async function walk(directory: string, prefix = "", depth = 0): Promise<void> {
    if (depth > 5 || availableFiles.length >= 180) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if ([".git", "node_modules", ".venv", "dist", "build", "vendor"].includes(entry.name)) continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), name + "/", depth + 1);
      else if (entry.isFile() && /(?:Dockerfile[^/]*|\.(?:md|json|toml|ya?ml|py|[cm]?[jt]s|sh|go)|requirements.txt)$/.test(name)) availableFiles.push(name);
      if (availableFiles.length >= 180) return;
    }
  }
  await walk(root);
  const evidence: PreparationEvidence = { configuration: null, files: [], availableFiles, answers: [],
    runtime: { defaultProfile: "small", profiles: COMPONENT_RESOURCES, writableDirectories: ["/tmp", "/run"] } };
  const load = async (name: string) => {
    relative.parse(name);
    let current = root;
    for (const part of name.split("/")) {
      current = path.join(current, part);
      if ((await lstat(current)).isSymbolicLink()) throw new ComposePlanError("Планировщик запросил символическую ссылку.");
    }
    const info = await lstat(current);
    if (!info.isFile() || info.size > 128 * 1024) throw new ComposePlanError("Запрошенный файл слишком большой.");
    if (!evidence.files.some(file => file.name === name)) evidence.files.push({ name,
      text: redactDiagnosticLog((await readFile(current, "utf8")).slice(0, 5000), deploymentSettings()) });
    if (Buffer.byteLength(JSON.stringify(evidence)) > 30000) throw new ComposePlanError("Для плана нужно выбрать меньшую часть проекта.");
  };
  let result: ApplicationPreparation | undefined;
  let preparedInitializations: Record<string, string[]> = {};
  let preparedEgress: Record<string, string[]> = {};
  const plan = await readComposePlan(root, composeFile, async (document, selected) => {
    const originalEnvironment = new Map<string, Record<string, unknown>>();
    const masked = structuredClone(document);
    if (record(masked.services)) for (const [name, value] of Object.entries(masked.services)) {
      if (!record(value)) continue;
      const environment: Record<string, unknown> = Array.isArray(value.environment) ? Object.fromEntries(value.environment.map(line => {
        if (typeof line !== "string") throw new ComposePlanError("Некорректный environment.");
        const index = line.indexOf("=");
        return index < 0 ? [line, `\${${line}}`] : [line.slice(0, index), line.slice(index + 1)];
      })) : record(value.environment) ? value.environment : {};
      originalEnvironment.set(name, environment);
      value.environment = Object.fromEntries(Object.keys(environment).map(key => [key, `\${${key}}`]));
    }
    evidence.configuration = masked;
    for (const name of availableFiles.filter(name => /(?:^|\/)(?:README\.md|Dockerfile|package\.json|pyproject\.toml|requirements\.txt|(?:main|server)\.(?:py|[cm]?[jt]s|go))$/.test(name)).slice(0, 5)) await load(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      try { result = ApplicationPreparationSchema.parse(await propose(evidence)); }
      catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        evidence.feedback = "Исправь структуру ответа: " + error.issues.slice(0, 5).map(issue => `${issue.path.join(".")}: ${issue.message}`).join(". ");
        continue;
      }
      const requestedFiles = result.readFiles.filter(name => !evidence.files.some(file => file.name === name));
      if (requestedFiles.length) {
        for (const name of requestedFiles) { if (!availableFiles.includes(name)) throw new ComposePlanError("Планировщик запросил неизвестный файл."); await load(name); }
        evidence.feedback = "Запрошенные файлы переданы в files. Прочитай их и заверши components. Повторно запрашивать эти файлы не нужно.";
        continue;
      }
      if (result.questions.length) {
        if (!ask) throw new ComposePlanError(result.questions.join(" "));
        evidence.answers.push(...await ask(result.questions));
        continue;
      }
      if (!result.components) { evidence.feedback = "Все запрошенные файлы уже переданы. Верни components, readFiles=[] и questions=[]."; continue; }
      const proposed: { services: Record<string, unknown>; volumes: Record<string, unknown> } = { services: {}, volumes: {} };
      try {
        const sourceServices = record(document.services) ? document.services : {};
        const names = new Set(result.components.map(component => component.name));
        if (names.size !== result.components.length) throw new ComposePlanError("Имена компонентов повторяются.");
        for (const component of result.components) {
          if (component.name !== component.sourceService) throw new ComposePlanError("Сохраняйте исходные имена сервисов, чтобы не менять адреса во внутренних подключениях.");
          const original = sourceServices[component.sourceService];
          if (!record(original)) throw new ComposePlanError("Планировщик выбрал неизвестный исходный сервис.");
          const environment = { ...originalEnvironment.get(component.sourceService) };
          for (const variable of component.environmentNames) environment[variable] ??= `\${${variable}}`;
          const inheritedVolumes = Array.isArray(original.volumes) ? original.volumes.flatMap(mount => {
            if (typeof mount === "string" && record(document.volumes) && Object.hasOwn(document.volumes, mount.split(":")[0]!)) return [mount];
            if (record(mount) && (mount.type === undefined || mount.type === "volume") && typeof mount.source === "string" && typeof mount.target === "string"
              && record(document.volumes) && Object.hasOwn(document.volumes, mount.source)) {
              return [`${mount.source}:${mount.target}${mount.read_only === true ? ":ro" : ""}`];
            }
            return [];
          }) : [];
          const volumes = [...inheritedVolumes, ...component.volumes.map(volume => `${volume.name}:${volume.target}`)];
          for (const mount of volumes) proposed.volumes[mount.split(":")[0]!] = {};
          proposed.services[component.name] = {
            ...(original.build ? { build: original.build } : { image: original.image }), environment,
            ...(component.command ? { command: component.command } : original.command ? { command: original.command } : {}),
            ...(original.entrypoint ? { entrypoint: original.entrypoint } : {}),
            ...(original.container_name ? { container_name: original.container_name } : {}),
            ...(component.workingDirectory ? { working_dir: component.workingDirectory } : original.working_dir ? { working_dir: original.working_dir } : {}),
            depends_on: Object.fromEntries(component.dependsOn.map(name => [name,
              record(original.depends_on) && record(original.depends_on[name]) && original.depends_on[name].condition === "service_healthy"
                ? { condition: "service_healthy" } : { condition: "service_started" }])), volumes,
            ...(component.kind === "worker" ? { "x-agent-kind": "worker", expose: [8080] } : component.port ? { expose: [component.port] } : {}),
            ...(original.healthcheck ? { healthcheck: original.healthcheck } : {}),
          };
        }
        parseComposeDocument(proposed, selected);
      } catch (error) {
        if (!(error instanceof ComposePlanError)) throw error;
        evidence.feedback = error.message;
        continue;
      }
      const removed = record(document.services) ? Object.keys(document.services).filter(name => !Object.hasOwn(proposed.services, name)) : [];
      if (removed.length) result.notes.push(`Из плана исключены компоненты ${removed.join(", ")}.`);
      result.notes.push("Конфигурацию размещения подготовил агент. Каталоги компьютера и существующие данные автоматически не переносятся.");
      preparedInitializations = Object.fromEntries(result.components.filter(component => component.initialization).map(component => [component.name, component.initialization!]));
      preparedEgress = Object.fromEntries(result.components.filter(component => component.egressHosts.length).map(component => [component.name, component.egressHosts]));
      return proposed;
    }
    throw new ComposePlanError("Для подготовки плана нужны дополнительные уточнения. " + (evidence.feedback ?? "Укажите каталог или конфигурацию приложения."));
  });
  if (!plan || !result) throw new ComposePlanError("Не найден Compose-файл приложения.");
  for (const [name, command] of Object.entries(preparedInitializations)) plan.services[name]!.initialization = command;
  for (const [name, hosts] of Object.entries(preparedEgress)) plan.services[name]!.egressHosts = hosts;
  for (const component of result.components ?? []) plan.services[component.name]!.resourceProfile = component.resourceProfile;
  result.notes.push("Лимиты компонентов — " + Object.entries(plan.services).map(([name, service]) => {
    const resources = COMPONENT_RESOURCES[service.resourceProfile ?? "small"];
    return `${name} — ${resources.cpu} CPU / ${resources.memoryMiB} MiB`;
  }).join(", ") + ".");
  for (const service of Object.values(plan.services)) if (service.kind === "worker") service.ports = [8080];
  if (result.entryService && !plan.services[result.entryService]) throw new ComposePlanError("Входной сервис отсутствует в плане.");
  return { plan, notes: result.notes, ...(result.entryService ? { entryService: result.entryService } : {}), healthPath: result.healthPath,
    generated: JSON.stringify(result.components) };
}
