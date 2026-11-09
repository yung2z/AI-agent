import { execFile as execFileCallback } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { assertSafeProject, readProjectManifest } from "./security/project-files.js";

const execFile = promisify(execFileCallback);
const MAX_OUTPUT = 2 * 1024 * 1024;

export interface RailpackOptions {
  executable?: string;
  wsl?: string;
}

export interface ProjectAnalysis {
  runtimeCommandCandidate?: string;
  testCommandDetected?: boolean;
  portHints?: number[];
  environmentVariables?: { name: string; phase: "build" | "runtime" }[];
  railpackVersion: string | null;
  providers: string[];
  packageManager: string | null;
  runtime: string | null;
  isStaticFrontend: boolean | null;
  detectedFrameworks: string[];
  databaseHints: string[];
  availableScripts: string[];
  hasStartCommand: boolean;
  buildSteps: string[];
  runtimeVersions: { name: string; version: string }[];
  limitations: string[];
}

// Only standard operating-system variables are inherited; not LLM or cloud credentials.
function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "LANG"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.MISE_PARANOID = "1";
  if (process.platform !== "win32") {
    env.MISE_GLOBAL_CONFIG_FILE = "/dev/null";
    env.MISE_SYSTEM_CONFIG_DIR = "/nonexistent";
  }
  return env;
}

async function run(executable: string, args: string[], timeout = 60_000): Promise<string> {
  try {
    const result = await execFile(executable, args, {
      shell: false, windowsHide: true, timeout, maxBuffer: MAX_OUTPUT,
      env: childEnvironment(), encoding: "utf8",
      cwd: tmpdir(),
    });
    return result.stdout;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("Railpack не найден. Установите его или укажите --railpack-path; в Windows рекомендуется WSL. См. README.");
    }
    throw new Error("Не удалось выполнить Railpack: проверьте установку, путь проекта и доступность зависимостей. Подробности: README.");
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function known(value: unknown, choices: readonly string[]): string | null {
  return typeof value === "string" && choices.includes(value.toLowerCase()) ? value.toLowerCase() : null;
}

const providers = ["node", "python", "golang", "go", "php", "java", "ruby", "dotnet", "deno", "rust", "elixir", "gleam", "cpp", "staticfile", "shell", "zig"];
const frameworks = ["vite", "next", "react", "vue", "@angular/core", "express", "fastify", "koa", "@nestjs/core", "astro", "svelte", "sveltekit"];
const databasePackages = ["pg", "postgres", "postgresql", "@prisma/client", "prisma", "sequelize", "typeorm", "knex"];

async function inspectManifest(root: string) {
  try {
    const manifest = record(await readProjectManifest(root));
    const deps = { ...record(manifest.dependencies), ...record(manifest.devDependencies) };
    const scripts = record(manifest.scripts);
    return {
      detectedFrameworks: frameworks.filter((name) => Object.hasOwn(deps, name)),
      databaseHints: databasePackages.filter((name) => Object.hasOwn(deps, name)),
      availableScripts: ["build", "start", "migrate"].filter((name) => Object.hasOwn(scripts, name)),
    };
  } catch {
    return null;
  }
}

/** Extract a small allowlisted summary; raw commands, logs, env and file contents never leave this function. */
export function summarizeRailpack(raw: unknown): Omit<ProjectAnalysis, "detectedFrameworks" | "databaseHints" | "availableScripts"> {
  const result = record(raw);
  if (result.success !== true) {
    throw new Error("Railpack не смог определить план для проекта. Проверьте, что стек поддерживается и зависимости Railpack доступны.");
  }
  const metadata = record(result.metadata);
  const plan = record(result.plan);
  const deploy = record(plan.deploy);
  const detected = Array.isArray(result.detectedProviders) ? result.detectedProviders : [];
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const buildSteps = [...new Set(steps.map((step) => known(record(step).name, ["packages:mise", "install", "build", "packages:apt:runtime"]))
    .filter((step): step is string => step !== null))];
  const packages = record(result.resolvedPackages);
  const runtimeVersions = ["node", "python", "go", "ruby", "java", "bun", "deno", "php", "rust"]
    .flatMap((name) => {
      const version = record(packages[name]).resolvedVersion;
      return typeof version === "string" && /^\d{1,4}(?:\.\d{1,5}){0,3}(?:-(?:rc|alpha|beta)\.?\d{0,4})?$/.test(version)
        ? [{ name, version }] : [];
    });
  const spa = metadata.nodeIsSPA;
  const version = typeof result.railpackVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][\w.-]{1,30})?$/.test(result.railpackVersion)
    ? result.railpackVersion : null;
  return {
    railpackVersion: version,
    providers: [...new Set(detected.map((v) => known(v, providers)).filter((v): v is string => v !== null))],
    packageManager: known(metadata.nodePackageManager ?? metadata.pythonPackageManager, ["npm", "pnpm", "yarn", "bun", "pip", "uv", "poetry", "pipenv", "pdm"])
      ?? (detected.some((name) => name === "go" || name === "golang") ? "gomod" : null),
    runtime: known(metadata.nodeRuntime, ["node", "bun", "deno"])
      ?? (detected.includes("python") ? "python" : detected.some((name) => name === "go" || name === "golang") ? "go" : null),
    isStaticFrontend: spa === true || spa === "true" ? true : spa === false || spa === "false" ? false : null,
    hasStartCommand: typeof deploy.startCommand === "string" && deploy.startCommand.length > 0,
    buildSteps,
    runtimeVersions,
    limitations: [
      "Определение технологий не гарантирует корректность сборки или безопасность проекта.",
      "Зависимости являются признаками, а не подтверждением необходимых сервисов.",
      "Точный подбор ресурсов требует данных о нагрузке, бюджете и измерений.",
    ],
  };
}

export async function analyzeProject(projectPath: string, options: RailpackOptions = {}): Promise<ProjectAnalysis> {
  let root: string;
  try {
    root = await realpath(projectPath);
    if (!(await stat(root)).isDirectory()) throw new Error();
  } catch {
    throw new Error("Укажите существующую локальную директорию проекта. GitHub-ссылки и ZIP пока не поддерживаются.");
  }
  if (options.wsl && process.platform !== "win32") throw new Error("--wsl доступен только при запуске CLI из Windows.");
  await assertSafeProject(root);
  let output: string;
  if (options.wsl) {
    const prefix = ["-d", options.wsl, "--cd", "/", "--exec"];
    const linuxPath = (await run("wsl.exe", [...prefix, "wslpath", "-a", root], 10_000)).trim();
    const linuxHome = (await run("wsl.exe", [...prefix, "printenv", "HOME"], 10_000)).trim();
    const linuxPathEnv = (await run("wsl.exe", [...prefix, "printenv", "PATH"], 10_000)).trim();
    const cleanEnv = ["/usr/bin/env", "-i", `HOME=${linuxHome}`, `PATH=${linuxHome}/.local/bin:${linuxPathEnv}`,
      "MISE_PARANOID=1", "MISE_GLOBAL_CONFIG_FILE=/dev/null", "MISE_SYSTEM_CONFIG_DIR=/nonexistent"];
    if (options.executable) {
      output = await run("wsl.exe", [...prefix, ...cleanEnv, options.executable, "info", "--format", "json", linuxPath]);
    } else {
      // WSL's non-interactive PATH may omit the recommended ~/.local/bin.
      output = await run("wsl.exe", [...prefix, ...cleanEnv, "railpack", "info", "--format", "json", linuxPath]);
    }
  } else {
    output = await run(options.executable ?? "railpack", ["info", "--format", "json", root]);
  }
  let raw: unknown;
  try { raw = JSON.parse(output) as unknown; }
  catch { throw new Error("Railpack вернул некорректный JSON. Проверьте установленную версию Railpack."); }
  const info = summarizeRailpack(raw);
  const manifest = await inspectManifest(root);
  return { ...info, ...manifest ?? { detectedFrameworks: [], databaseHints: [], availableScripts: [] } };
}

export function preliminaryInfrastructure(analysis: ProjectAnalysis) {
  const backendHint = analysis.detectedFrameworks.some((name) => ["express", "fastify", "koa", "@nestjs/core"].includes(name));
  return {
    vm: {
      need: backendHint ? "recommended" : analysis.isStaticFrontend === true ? "optional" : "unknown",
      reason: backendHint
        ? "Обнаружена зависимость backend-фреймворка: VM подходит для запуска сервера, но назначение проекта нужно подтвердить; есть и другие варианты размещения."
        : analysis.isStaticFrontend === true
          ? "Для статического frontend VM может не понадобиться, если подтверждено отсутствие серверной части."
          : "Без требований к запуску и выбранной среды нельзя уверенно определить необходимость VM.",
      cpuCores: null, memoryGiB: null, diskGiB: null,
    },
    objectStorage: {
      need: analysis.isStaticFrontend === true ? "optional" : "unknown",
      reason: analysis.isStaticFrontend === true
        ? "Railpack определил SPA: статическую сборку можно рассмотреть для Object Storage, если не нужен серверный рендеринг."
        : "Недостаточно сведений о статических файлах и потребности в объектном хранилище.",
    },
    questions: ["Какая ожидается нагрузка и бюджет?", "Есть ли отдельный backend, worker или база данных?", "Нужно ли хранить загружаемые файлы или резервные копии?"],
    confidence: "low",
  };
}
