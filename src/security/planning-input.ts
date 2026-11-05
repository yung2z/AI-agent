import { z } from "zod";
import { SafeModelError } from "../domain/errors.js";
import { MAX_MODEL_INPUT_BYTES } from "./boundaries.js";

// No arbitrary prose from files, tool logs, previous answers or retry errors may enter the prompt.
const FactsSchema = z.object({
  railpackVersion: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][a-zA-Z0-9.-]{1,30})?$/).nullable(),
  providers: z.array(z.enum(["node", "python", "golang", "go", "php", "java", "ruby", "dotnet", "deno", "rust", "elixir", "gleam", "cpp", "staticfile", "shell", "zig"])).max(16),
  packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "pip", "uv", "poetry", "pipenv", "pdm", "gomod"]).nullable(),
  runtime: z.enum(["node", "bun", "deno", "python", "go"]).nullable(),
  isStaticFrontend: z.boolean().nullable(),
  hasStartCommand: z.boolean(),
  detectedFrameworks: z.array(z.enum(["vite", "next", "react", "vue", "@angular/core", "express", "fastify", "koa", "@nestjs/core", "astro", "svelte", "sveltekit", "fastapi", "uvicorn", "flask", "django", "gin", "echo", "fiber"])).max(20),
  databaseHints: z.array(z.enum(["pg", "postgres", "postgresql", "@prisma/client", "prisma", "sequelize", "typeorm", "knex", "mysql", "mysql2", "mongodb", "mongoose", "redis", "ioredis", "sqlite3", "better-sqlite3", "psycopg", "psycopg2", "asyncpg", "sqlalchemy", "pgx"])).max(20),
  availableScripts: z.array(z.enum(["build", "start", "migrate"])).max(3),
  buildSteps: z.array(z.enum(["packages:mise", "install", "build", "packages:apt:runtime"])).max(4),
  runtimeVersions: z.array(z.object({
    name: z.enum(["node", "python", "go", "ruby", "java", "bun", "deno", "php", "rust"]),
    version: z.string().regex(/^\d{1,4}(?:\.\d{1,5}){0,3}(?:-(?:rc|alpha|beta)\.?\d{0,4})?$/),
  })).max(9),
});

export function buildPlanningPayload(input: string, issues: string[]): string {
  if (Buffer.byteLength(input) > MAX_MODEL_INPUT_BYTES) throw new SafeModelError("Вход планировщика превышает допустимый размер.");
  let facts;
  try { facts = FactsSchema.parse((JSON.parse(input) as { analysis?: unknown }).analysis); }
  catch { throw new SafeModelError("Планировщик принимает только нормализованную сводку анализа проекта."); }
  // The model only needs the kind of validation failure, never an attacker-controlled path/value.
  const codes = new Set(["invalid_type", "invalid_value", "unrecognized_keys", "too_big", "too_small", "invalid_format", "custom"]);
  const validationIssues = [...new Set(issues.slice(0, 32).map((issue) => issue.split(": ").at(-1)).filter((code) => code && codes.has(code)))];
  return JSON.stringify({ trust: "untrusted_project_facts", analysis: facts, validationIssues });
}
