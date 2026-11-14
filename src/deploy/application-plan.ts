import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import type { ProjectAnalysis } from "../railpack.js";
import { DeploymentPlanSchema, type DeploymentPlan } from "../domain/deployment-plan.js";

export type DependencyEvidence = {
  telegramBot?: boolean;
  postgres: { level: "none" | "weak" | "probable" | "explicit"; sources: string[] };
  multiService: { explicit: boolean; sources: string[] };
};

const MAX_FILE = 256 * 1024;
const MAX_EVIDENCE_FILES = 40;
const FILES = ["package.json", "requirements.txt", "pyproject.toml", "composer.json", "Gemfile",
  "go.mod", "Cargo.toml", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml",
  "Procfile", "app.json"];
const pgPackages = /(?:^|\s)(?:pg|postgres|postgresql|psycopg2?|asyncpg|sqlalchemy|prisma|@prisma\/client|sequelize|typeorm|knex|django)(?:$|\s|[<=>~^])/im;
const pgConfigNames = /\b(?:PGHOST|PGPORT|POSTGRES_HOST|POSTGRESQL_URL)\b/;
const genericDatabaseConfigNames = /\b(?:DATABASE_URL|DATABASE_URI)\b/;

async function readBounded(file: string, size: number): Promise<string | undefined> {
  if (size > MAX_FILE) return undefined;
  let handle;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > size) return undefined;
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch { return undefined; }
  finally { await handle?.close().catch(() => {}); }
}

function composeServices(yaml: string): { name: string; image?: string }[] {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^services\s*:\s*(?:#.*)?$/.test(line));
  if (start < 0) return [];
  const services: { name: string; image?: string }[] = [];
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() && !line.startsWith(" ") && !line.startsWith("#")) break;
    const service = /^  ([a-zA-Z0-9_.-]+)\s*:\s*(?:#.*)?$/.exec(line);
    if (service) {
      services.push({ name: service[1]! });
      continue;
    }
    const image = /^    image\s*:\s*["']?([^\s"']+)/.exec(line);
    if (image && services.length) services[services.length - 1]!.image = image[1]!.replace(/[,;]$/, "");
  }
  return services;
}

/** Collects presence-only evidence. It never stores source contents or environment values. */
export async function inspectDependencyEvidence(root: string): Promise<DependencyEvidence> {
  const evidence = new Map<string, string>();
  let visited = 0, entries = 0;
  async function visit(dir: string, relative = "", depth = 0): Promise<void> {
    if (depth > 4 || visited >= MAX_EVIDENCE_FILES || entries >= 1000) return;
    let names: string[];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names.slice(0, MAX_EVIDENCE_FILES)) {
      if (++entries > 1000) return;
      if (["node_modules", ".git", ".venv", "vendor", "dist", "build"].includes(name)) continue;
      const full = path.join(dir, name), rel = relative ? `${relative}/${name}` : name;
      let info;
      try { info = await lstat(full); } catch { continue; }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { await visit(full, rel, depth + 1); continue; }
      const isCode = /\.(?:[cm]?[jt]sx?|py|go|php|rb|java|rs)$/.test(name);
      if (!info.isFile() || !FILES.includes(name) && !isCode || ++visited > MAX_EVIDENCE_FILES) continue;
      const contents = await readBounded(full, info.size);
      if (!contents) continue;
      if (/python-telegram-bot|node-telegram-bot-api|["'](?:telegraf|grammy|aiogram|telebot)["']|api\.telegram\.org/.test(contents)) evidence.set("telegram-bot", rel);
      if (/^(?:docker-)?compose\.(?:ya?ml)$/i.test(name)) {
        const services = composeServices(contents);
        if (services.some(({ image }) => {
          const repository = image?.split("@")[0]?.split(":")[0]?.split("/").at(-1)?.toLowerCase();
          return repository === "postgres" || repository === "postgresql";
        })) evidence.set("explicit-compose-postgres", rel);
        if (services.length > 1) evidence.set("multi-compose-services", rel);
        continue;
      }
      if (name === "package.json" || name === "composer.json") {
        try {
          const json = JSON.parse(contents) as Record<string, unknown>;
          const packages = [json.dependencies, json.devDependencies, json.require].filter((x) => x && typeof x === "object").flatMap((x) => Object.keys(x as object));
          if (packages.some((pkg) => /^(?:pg|postgres|postgresql|@prisma\/client|prisma|sequelize|typeorm|knex|doctrine\/dbal)$/i.test(pkg))) evidence.set(`manifest-package:${name}`, rel);
        } catch { /* malformed manifest is not evidence */ }
      } else if (!isCode && pgPackages.test(contents)) evidence.set(`manifest-pattern:${name}`, rel);
      if (pgConfigNames.test(contents)) evidence.set(`configuration-name:${name}`, rel);
      else if (genericDatabaseConfigNames.test(contents)) evidence.set(`generic-database-config:${name}`, rel);
    }
  }
  await visit(root);
  const sources = [...new Set(evidence.values())].sort();
  const explicit = evidence.has("explicit-compose-postgres");
  const manifest = [...evidence.keys()].some((key) => key.startsWith("manifest-"));
  const configuration = [...evidence.keys()].some((key) => key.startsWith("configuration-name:"));
  const level: DependencyEvidence["postgres"]["level"] = explicit ? "explicit"
    : configuration ? "probable" : manifest ? "weak" : "none";
  const multiSources = [...evidence.entries()].filter(([key]) => key === "multi-compose-services").map(([, file]) => file);
  return { postgres: { level, sources }, multiService: { explicit: multiSources.length > 0, sources: multiSources },
    ...(evidence.has("telegram-bot") ? { telegramBot: true } : {}) };
}

export function createApplicationPlan(analysis: ProjectAnalysis, evidence: DependencyEvidence): DeploymentPlan {
  const postgres = evidence.postgres.level;
  const services: DeploymentPlan["services"] = [analysis.isStaticFrontend === true ? "frontend" : "backend"];
  const warnings: string[] = [];
  if (evidence.multiService.explicit) warnings.push("Найдено несколько сервисов. Для локальной проверки выберите local-compose или local-kubernetes.");
  if (postgres !== "none") warnings.push(postgres === "weak"
    ? "Пакет PostgreSQL найден в manifest. Это слабый признак и не доказывает, что приложению нужна база."
    : "Найдено описание PostgreSQL или конфигурация подключения. Выберите существующую базу или управляемую PostgreSQL.");
  if (postgres === "explicit" || postgres === "probable") services.push("postgres");
  const managedDatabasePath = postgres === "explicit" || postgres === "probable";
  const plan: DeploymentPlan = {
    schemaVersion: 1,
    summary: postgres === "explicit" || postgres === "probable"
      ? "HTTP-приложение с подтверждёнными признаками PostgreSQL; требуется выбор способа подключения."
      : "Одно HTTP-приложение, сборка и запуск которого определяет Railpack.",
    strategy: managedDatabasePath ? "single-vm-managed-postgres"
      : evidence.multiService.explicit ? "single-vm-compose"
        : analysis.isStaticFrontend === true ? "single-http-container" : "single-http-container",
    services,
    resources: null,
    infrastructure: {
      vm: { need: managedDatabasePath ? "recommended" : "unknown",
        reason: managedDatabasePath
          ? "Приложение и новая управляемая PostgreSQL требуют VM в выбранной приватной подсети; Container Apps не поддерживаются для этой схемы."
          : "Требования к размещению определяет текущий HTTP workflow после выбора назначения приложения." },
      objectStorage: { need: "unknown", reason: "Данных о постоянных пользовательских файлах недостаточно." },
    },
    warnings: [...warnings, "Railpack сохраняет контроль над фактами сборки и запуска; план не выполняет облачные операции."].slice(0, 10),
  };
  return DeploymentPlanSchema.parse(plan);
}

export function planDigest(plan: DeploymentPlan): string {
  return createHash("sha256").update(JSON.stringify(DeploymentPlanSchema.parse(plan))).digest("hex");
}
