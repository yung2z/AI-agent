import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, opendir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { extractArchive, excludedSource, safeRelativePath } from "../sandbox/archive.js";
import { SANDBOX_LIMITS } from "../sandbox/types.js";
import { resolveGitHubHead } from "./github.js";
import { assertSafeProject } from "../security/project-files.js";

export interface PreparedSource { directory: string; identity: string; entrypoint: string; hash: string; environmentVariables: { name: string; phase: "build" | "runtime" }[]; portHints: number[] }
const ManifestSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}),
  dependencies: z.record(z.string(), z.string()).default({}), devDependencies: z.record(z.string(), z.string()).default({}) });

export function validateEntrypoint(entrypoint: string): string {
  const value = safeRelativePath(entrypoint.replace(/^\.\//, ""));
  if (value.startsWith("-") || !/^[a-zA-Z0-9_./-]+\.(?:js|mjs|cjs)$/.test(value) || excludedSource(value)) throw new Error("Entrypoint должен быть относительным путём к JS-файлу.");
  return value;
}
export function validateNodeProject(manifestValue: unknown, lockValue: unknown, entrypoint?: string) {
  const manifest = ManifestSchema.safeParse(manifestValue);
  if (!manifest.success) throw new Error("Недопустимый package.json для Node.js MVP.");
  const raw = manifestValue as Record<string, unknown>;
  if (raw.packageManager !== undefined && (typeof raw.packageManager !== "string" || !raw.packageManager.startsWith("npm@"))) throw new Error("В MVP поддерживается npm с package-lock.json.");
  if (["workspaces", "overrides", "bundledDependencies", "bundleDependencies"].some((name) => raw[name] !== undefined)) throw new Error("Workspaces, overrides и bundled-зависимости пока не поддерживаются.");
  const lock = z.object({ lockfileVersion: z.union([z.literal(2), z.literal(3)]),
    packages: z.record(z.string(), z.object({ resolved: z.string().optional(), integrity: z.string().optional(),
      link: z.boolean().optional(), hasInstallScript: z.boolean().optional(),
    }).passthrough()) }).safeParse(lockValue);
  if (!lock.success || !lock.data.packages[""]) throw new Error("Нужен package-lock.json версии 2 или 3.");
  for (const [name, item] of Object.entries(lock.data.packages)) {
    if (!name) continue;
    if (!safeRelativePath(name).startsWith("node_modules/")) throw new Error("Недопустимый путь зависимости в lockfile.");
    if (item.link) throw new Error("Workspace/link-зависимости пока не поддерживаются.");
    let url: URL;
    try { url = new URL(item.resolved ?? ""); } catch { throw new Error("Зависимость без URL npm registry не поддерживается."); }
    if (url.origin !== "https://registry.npmjs.org" || url.username || url.password || url.search || url.hash
      || !/^sha512-[A-Za-z0-9+/]+=*$/.test(item.integrity ?? "")) throw new Error("Разрешены только npm registry-зависимости с SHA-512 integrity.");
  }
  for (const version of Object.values({ ...manifest.data.dependencies, ...manifest.data.devDependencies })) {
    if (!/^[v\d.xX*<>=~^|+ -]+$/.test(version)) throw new Error("Git, URL, alias и локальные зависимости пока не поддерживаются.");
  }
  const start = manifest.data.scripts.start?.match(/^node\s+([a-zA-Z0-9_./-]+\.(?:js|mjs|cjs))$/);
  const resolvedEntry = entrypoint ?? start?.[1];
  const dependencies = { ...manifest.data.dependencies, ...manifest.data.devDependencies };
  const databaseDependencies = ["pg", "postgres", "@prisma/client", "prisma", "sequelize", "typeorm", "knex", "mysql", "mysql2", "mongodb", "mongoose", "redis", "ioredis", "sqlite3", "better-sqlite3"]
    .filter((name) => Object.hasOwn(dependencies, name));
  return { entrypoint: resolvedEntry ? validateEntrypoint(resolvedEntry) : "", hasTests: Boolean(manifest.data.scripts.test), databaseDependencies };
}

export async function prepareSource(source: string, jobDirectory: string, signal: AbortSignal, entrypoint?: string): Promise<PreparedSource> {
  const destination = path.join(jobDirectory, "source");
  await mkdir(destination, { recursive: true, mode: 0o700 });
  let root: string, identity: string;
  if (/^https?:\/\//i.test(source)) {
    const url = new URL(source);
    const match = url.pathname.match(/^\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/);
    if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash || !match) throw new Error("Нужна ссылка https://github.com/owner/repo на публичный репозиторий.");
    const [owner, repo] = [match[1]!, match[2]!];
    const sha = await resolveGitHubHead(owner, repo, signal);
    identity = `github:${owner}/${repo}@${sha}`;
    const archive = await fetch(`https://codeload.github.com/${owner}/${repo}/tar.gz/${sha}`, { redirect: "error", signal });
    if (!archive.ok || !archive.body) throw new Error("Не удалось скачать архив GitHub.");
    const file = path.join(jobDirectory, "source.tar.gz");
    const h = await open(file, "wx", 0o600);
    let size = 0;
    try { for await (const chunk of archive.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > SANDBOX_LIMITS.sourceBytes) throw new Error("Архив GitHub превышает 50 МиБ.");
      await h.write(chunk);
    } } finally { await h.close(); await archive.body.cancel().catch(() => {}); }
    await extractArchive(file, destination, { gzip: true, stripRoot: true, source: true, maxBytes: SANDBOX_LIMITS.sourceBytes });
    root = destination;
  } else {
    root = await realpath(source);
    if (!(await stat(root)).isDirectory()) throw new Error("Укажите папку проекта.");
    await assertSafeProject(root);
    let total = 0, files = 0;
    async function copy(directory: string, relative = "", depth = 0): Promise<void> {
      if (depth > 24) throw new Error("Слишком глубокое дерево проекта.");
      for await (const item of await opendir(directory)) {
        signal.throwIfAborted();
        const name = relative ? `${relative}/${item.name}` : item.name;
        safeRelativePath(name);
        if (excludedSource(name) || name.split("/").some((part) => ["dist", "build"].includes(part))) continue;
        if (++files > 10_000) throw new Error("Слишком много файлов проекта.");
        if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) throw new Error("Ссылки и специальные файлы запрещены.");
        const from = path.join(directory, item.name), to = path.join(destination, ...name.split("/"));
        if (item.isDirectory()) { await mkdir(to, { recursive: true }); await copy(from, name, depth + 1); continue; }
        const h = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const info = await h.stat();
          if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("Недопустимый файл проекта или файл больше 4 МиБ.");
          const buffer = Buffer.alloc(info.size + 1);
          const { bytesRead } = await h.read(buffer, 0, buffer.length, 0);
          if (bytesRead > info.size) throw new Error("Проект изменился во время копирования.");
          total += bytesRead; if (total > SANDBOX_LIMITS.sourceBytes) throw new Error("Проект превышает 50 МиБ.");
          await writeFile(to, buffer.subarray(0, bytesRead), { flag: "wx", mode: 0o644 });
        } finally { await h.close(); }
      }
    }
    await copy(root);
    identity = "local-snapshot";
  }
  await assertSafeProject(destination);
  for (const name of ["Dockerfile", "docker-compose.yml", "compose.yaml"]) {
    if (await stat(path.join(destination, name)).then(() => true, () => false)) throw new Error("Пользовательские Dockerfile/Compose пока не поддерживаются.");
  }
  // Hash the immutable snapshot, including source files, rather than only the manifest.
  const hash = createHash("sha256");
  const variables = new Map<string, "build" | "runtime">();
  const ports = new Set<number>();
  async function digest(directory: string, prefix = ""): Promise<void> {
    const names: string[] = []; for await (const item of await opendir(directory)) names.push(item.name);
    for (const name of names.sort()) {
      const p = path.join(directory, name), rel = `${prefix}${name}`;
      if ((await stat(p)).isDirectory()) await digest(p, `${rel}/`);
      else {
        const bytes = await readFile(p);
        hash.update(rel).update("\0").update(bytes).update("\0");
        if (/\.(?:[cm]?[jt]sx?|vue|svelte|py|go)$/.test(name)) {
          const code = bytes.toString("utf8");
          for (const match of code.matchAll(/(?:(?:const|let|var)\s+(?:PORT|port)\s*=\s*|\.listen\(\s*|process\.env\.PORT\s*(?:\|\||\?\?)\s*)(\d{4,5})\b/g)) {
            const port = Number(match[1]); if (port >= 1025 && port <= 65535) ports.add(port);
          }
          for (const match of code.matchAll(/(?:process\.env|import\.meta\.env)(?:\.([A-Z][A-Z0-9_]{0,63})|\[['"]([A-Z][A-Z0-9_]{0,63})['"]\])/g)) {
            const key = match[1] ?? match[2]!;
            if (!["PORT", "NODE_ENV", "MODE", "DEV", "PROD", "SSR", "BASE_URL"].includes(key)) variables.set(key, /^(?:VITE_|REACT_APP_)/.test(key) ? "build" : "runtime");
          }
          for (const match of code.matchAll(/(?:os\.(?:getenv|environ\.get)|os\.(?:Getenv|LookupEnv))\(\s*['"]([A-Z][A-Z0-9_]{0,63})['"]|os\.environ\[['"]([A-Z][A-Z0-9_]{0,63})['"]\]/g)) {
            const key = match[1] ?? match[2]!;
            if (!["PORT", "HOME", "PATH"].includes(key)) variables.set(key, "runtime");
          }
          for (const match of code.matchAll(/(?:port\s*=\s*|(?:PORT|port)\s*:?=\s*['"]?|['"]:)(\d{4,5})\b/g)) {
            const port = Number(match[1]); if (port >= 1025 && port <= 65535) ports.add(port);
          }
        }
      }
    }
  }
  await digest(destination);
  return { directory: destination, identity, entrypoint: entrypoint ?? "", hash: hash.digest("hex"),
    environmentVariables: [...variables].slice(0, 40).map(([name, phase]) => ({ name, phase })), portHints: [...ports].slice(0, 8) };
}
