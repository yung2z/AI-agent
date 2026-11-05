import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { hasUnsafeControls } from "./boundaries.js";

const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "coverage", ".deploy-agent"]);
const VERSION_FILES = new Set([".nvmrc", ".node-version", ".python-version", ".python-versions", ".go-version", ".bun-version", ".ruby-version", ".java-version", ".deno-version"]);
const MAX_MANIFEST_BYTES = 524_288;

// Bound the read through an opened file descriptor, not just a racy stat + readFile.
export async function readProjectManifest(root: string): Promise<unknown | null> {
  const file = path.join(root, "package.json");
  let before;
  try { before = await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("Не удалось прочитать манифест проекта."); }
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_MANIFEST_BYTES) {
    throw new Error("package.json должен быть обычным файлом размером не более 512 КиБ.");
  }
  const resolved = await realpath(file);
  if (path.dirname(resolved) !== root) throw new Error("Манифест выходит за пределы проекта.");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.size > MAX_MANIFEST_BYTES || before.ino !== current.ino || before.dev !== current.dev) {
      throw new Error("Манифест изменился во время проверки или превышает лимит.");
    }
    const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_MANIFEST_BYTES) throw new Error("Манифест превышает лимит 512 КиБ.");
    try { return JSON.parse(buffer.subarray(0, size).toString("utf8")) as unknown; }
    catch { throw new Error("package.json содержит некорректный JSON."); }
  } finally { await handle.close(); }
}

export async function assertSafeProject(root: string): Promise<void> {
  let entries = 0;
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > 24) throw new Error("Проект превышает допустимую глубину каталогов (24).");
    const dir = await opendir(directory);
    for await (const item of dir) {
      if (++entries > 10_000) throw new Error("Проект превышает лимит файлов для локального анализа (10000).");
      if (hasUnsafeControls(item.name) || /[\r\n\t]/.test(item.name)) throw new Error("Проект содержит недопустимые имена файлов.");
      const file = path.join(directory, item.name);
      if (item.isSymbolicLink()) throw new Error("Локальный анализ проекта с символическими ссылками запрещён. Используйте отдельную копию без ссылок.");
      if (item.isDirectory()) {
        if ([".mise", "mise"].includes(item.name)) throw new Error("Конфигурация mise в проекте запрещена для локального анализа.");
        if (!SKIP_DIRECTORIES.has(item.name)) await walk(file, depth + 1);
      } else if (!item.isFile()) {
        throw new Error("Проект содержит специальные файлы. Локальный анализ запрещён.");
      } else if (/^(?:\.?mise(?:\..+)?\.toml|\.miserc\.toml|\.tool-versions|railpack\.json|railpack\.jsonc)$/i.test(item.name)) {
        throw new Error("Пользовательские конфигурации mise/Railpack запрещены для локального анализа: они могут менять работу инструментов.");
      } else if (VERSION_FILES.has(item.name)) {
        const entry = await lstat(file);
        if (entry.size > 128) throw new Error("Файл версии runtime превышает допустимый размер.");
        const h = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (!(await h.stat()).isFile()) throw new Error("Недопустимый файл версии runtime.");
          const buffer = Buffer.alloc(129);
          const { bytesRead } = await h.read(buffer, 0, buffer.length, 0);
          if (bytesRead > 128 || !/^v?\d{1,4}(?:\.\d{1,5}){0,3}\s*$/.test(buffer.subarray(0, bytesRead).toString("utf8"))) {
            throw new Error("Файл версии runtime должен содержать только числовую версию.");
          }
        } finally { await h.close(); }
      }
    }
  }
  await walk(root, 0);
  const manifest = await readProjectManifest(root);
  if (manifest && typeof manifest === "object") {
    const { packageManager, engines } = manifest as Record<string, unknown>;
    if (packageManager !== undefined && (typeof packageManager !== "string" || !/^(?:npm|pnpm|yarn|bun)@\d{1,4}(?:\.\d{1,5}){1,2}(?:\+[a-z0-9.]{1,256})?$/.test(packageManager))) {
      throw new Error("Недопустимое значение packageManager в package.json.");
    }
    if (engines && typeof engines === "object") {
      for (const version of Object.values(engines)) {
        if (typeof version !== "string" || version.length > 100 || !/^[v\d.xX*<>=~^|+ -]+$/.test(version)) {
          throw new Error("Небезопасное ограничение версии engines в package.json.");
        }
      }
    }
  }
}
