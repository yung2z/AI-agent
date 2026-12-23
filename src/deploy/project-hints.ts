import { opendir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProjectAnalysis } from "../railpack.js";
import { validateEntrypoint } from "./source.js";
import { runtimeCommandAfterBuild } from "./runtime-command.js";

// Optional metadata and test hints, never an admission policy or build provider.
export type Stack = string;
export interface StackProject {
  stack: Stack; detectedFrameworks: string[]; databaseHints: string[]; availableScripts: string[];
  testCommand?: string; testSetupCommand?: string; entrypoint?: string; runtimeCommandCandidate?: string;
  usesPlainViteBuild?: boolean;
}
async function text(root: string, name: string): Promise<string | undefined> {
  try {
    const file = path.join(root, name);
    if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error("Манифест превышает 4 МиБ.");
    return await readFile(file, "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
async function testFiles(root: string, stack: Stack, prefix = "", depth = 0): Promise<string[]> {
  const found: string[] = [];
  if (depth > 12) return found;
  for await (const item of await opendir(path.join(root, prefix))) {
    if (["node_modules", ".git", ".venv", "venv", "vendor", "dist", "build"].includes(item.name)) continue;
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) found.push(...await testFiles(root, stack, name, depth + 1));
    else if (stack === "go" ? item.name.endsWith("_test.go") : /^(?:test_.+|.+_test)\.py$/.test(item.name)) found.push(name);
  }
  return found;
}
export function detectedStack(analysis: Pick<ProjectAnalysis, "providers">): Stack | undefined {
  // Select only among providers actually detected by Railpack; no manifest-first admission gate.
  if (analysis.providers.includes("python")) return "python";
  if (analysis.providers.some((name) => ["go", "golang"].includes(name))) return "go";
  if (analysis.providers.includes("node")) return "node";
  return analysis.providers[0];
}
export async function inspectStack(root: string, analysis: Pick<ProjectAnalysis, "providers" | "packageManager">, entrypoint = ""): Promise<StackProject> {
  try { return await inspectMetadata(root, analysis, entrypoint); }
  catch { return { stack: detectedStack(analysis) ?? "unknown", detectedFrameworks: [], databaseHints: [], availableScripts: [] }; }
}
async function inspectMetadata(root: string, analysis: Pick<ProjectAnalysis, "providers" | "packageManager">, entrypoint = ""): Promise<StackProject> {
  const stack = detectedStack(analysis);
  // Optional hints only. Railpack, not this metadata extractor, admits a project.
  if (!stack || !["node", "python", "go"].includes(stack)) return { stack: stack ?? "unknown", detectedFrameworks: [], databaseHints: [], availableScripts: [] };
  if (stack === "node") {
    const raw = JSON.parse(await text(root, "package.json") ?? "null");
    const manifest = z.object({ scripts: z.record(z.string(), z.string()).default({}),
      dependencies: z.record(z.string(), z.string()).default({}), devDependencies: z.record(z.string(), z.string()).default({}) })
      .parse(raw);
    const deps = { ...manifest.dependencies, ...manifest.devDependencies };
    if (entrypoint) validateEntrypoint(entrypoint);
    const manager = analysis.packageManager;
    let runtimeCommandCandidate = runtimeCommandAfterBuild(manifest.scripts.start ?? "");
    if (runtimeCommandCandidate && !(await stat(path.join(root, runtimeCommandCandidate.slice(5))).catch(() => undefined))?.isFile()) runtimeCommandCandidate = undefined;
    const testCommand = manifest.scripts.test ? ({ npm: "npm test", pnpm: "pnpm test", yarn: "yarn test", bun: "bun run test" } as Record<string, string>)[manager ?? "npm"] : undefined;
    const setupScript = ["test:setup", "test:browser:install"].find(name => Object.hasOwn(manifest.scripts, name));
    const testSetupCommand = setupScript && testCommand ? `${manager ?? "npm"} run ${setupScript}` : undefined;
    return { stack, detectedFrameworks: ["express", "fastify", "koa", "@nestjs/core", "next", "react", "vite", "vue", "@angular/core", "astro", "svelte", "sveltekit"].filter((name) => Object.hasOwn(deps, name)),
      databaseHints: ["pg", "postgres", "@prisma/client", "prisma", "sequelize", "typeorm", "knex", "mysql", "mysql2", "mongodb", "mongoose", "redis", "ioredis", "sqlite3", "better-sqlite3"].filter((name) => Object.hasOwn(deps, name)),
      availableScripts: ["build", "start", "migrate"].filter((name) => Object.hasOwn(manifest.scripts, name)),
      ...(manifest.scripts.build?.trim() === "vite build" && Object.hasOwn(deps, "vite") ? { usesPlainViteBuild: true } : {}),
      ...(testCommand ? { testCommand } : {}), ...(testSetupCommand ? { testSetupCommand } : {}),
      ...(entrypoint ? { entrypoint } : {}), ...(runtimeCommandCandidate ? { runtimeCommandCandidate } : {}) };
  }
  if (entrypoint) throw new Error("--entrypoint предназначен для Node.js; для другого языка используйте --start-command.");
  if (stack === "python") {
    const declarations = (await Promise.all(["requirements.txt", "pyproject.toml", "Pipfile"].map((name) => text(root, name)))).filter(Boolean).join("\n").toLowerCase();
    const has = (name: string) => new RegExp(`(?:^|[\\s\\[\\\"'])${name}(?=[\\s\\[\\\"'=<>!~;,]|$)`, "m").test(declarations);
    const files = await testFiles(root, stack);
    const tests = files.length ? has("pytest") ? "python -m pytest" : files.some((file) => file.startsWith("tests/")) ? "python -m unittest discover -s tests" : "python -m unittest discover" : undefined;
    return { stack, detectedFrameworks: ["fastapi", "flask", "django", "uvicorn"].filter(has),
      databaseHints: ["psycopg", "psycopg2", "asyncpg", "sqlalchemy", "redis"].filter(has), availableScripts: [], ...(tests ? { testCommand: tests } : {}) };
  }
  const files = await testFiles(root, stack), mod = await text(root, "go.mod") ?? "";
  return { stack, detectedFrameworks: ["gin", "echo", "fiber"].filter((name) => ({ gin: /github\.com\/gin-gonic\/gin/, echo: /github\.com\/labstack\/echo/, fiber: /github\.com\/gofiber\/fiber/ }[name]!.test(mod))),
    databaseHints: ["pgx", "redis", "mysql"].filter((name) => ({ pgx: /github\.com\/jackc\/pgx/, redis: /github\.com\/(?:redis|go-redis)\//, mysql: /github\.com\/go-sql-driver\/mysql/ }[name]!.test(mod))),
    availableScripts: [], ...(files.length ? { testCommand: "go test ./..." } : {}) };
}
