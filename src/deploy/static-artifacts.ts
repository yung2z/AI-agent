import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { runProcess } from "../sandbox/process.js";
import { extractArchive, safeRelativePath } from "../sandbox/archive.js";
import { SANDBOX_LIMITS } from "../sandbox/types.js";

export interface StaticFile { key: string; filename: string; bytes: number; sha256: string }

export async function staticFiles(directory: string): Promise<StaticFile[]> {
  const files: StaticFile[] = [];
  let bytes = 0;
  async function walk(relative = ""): Promise<void> {
    for (const item of await readdir(path.join(directory, relative), { withFileTypes: true })) {
      const key = safeRelativePath(relative ? `${relative}/${item.name}` : item.name);
      if (key.startsWith("__deploy_agent/") || item.isSymbolicLink() || !item.isDirectory() && !item.isFile()) throw new Error("Недопустимый файл статического сайта.");
      if (item.isDirectory()) { await walk(key); continue; }
      if (/\.(?:map|key|pem|p12|pfx)$/i.test(key) || key.split("/").some(part => part.startsWith(".env"))) throw new Error("Статический сайт содержит чувствительный файл.");
      const filename = path.join(directory, ...key.split("/"));
      const info = await stat(filename);
      bytes += info.size;
      if (files.length >= 10000 || bytes > SANDBOX_LIMITS.artifactBytes) throw new Error("Статический сайт превышает лимит размера.");
      files.push({ key, filename, bytes: info.size, sha256: createHash("sha256").update(await readFile(filename)).digest("hex") });
    }
  }
  await walk();
  if (!files.some(file => file.key === "index.html")) throw new Error("В результате сборки отсутствует index.html.");
  return files.sort((a, b) => Number(a.key === "index.html") - Number(b.key === "index.html") || a.key.localeCompare(b.key));
}

/** Copy an archive from a stopped container, then apply the existing hostile-archive checks. */
export async function exportStaticArtifacts(image: string, output: string, directory: string, signal: AbortSignal): Promise<StaticFile[]> {
  if (!/^deploy-agent-local:[a-f0-9-]{36}$/.test(image) || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(output)) throw new Error("Недопустимый источник статики.");
  const name = `agent-static-${randomUUID()}`;
  const archive = path.join(directory, "static.tar");
  const destination = path.join(directory, "static");
  await mkdir(destination, { recursive: true, mode: 0o700 });
  try {
    await runProcess("docker", ["create", "--name", name, "--network", "none", "--read-only", "--entrypoint", "/bin/false", image], { signal });
    await runProcess("docker", ["cp", `${name}:/app/${output}`, "-"], {
      signal, stdoutFile: archive, maxBytes: SANDBOX_LIMITS.artifactBytes, label: "Получаем собранный frontend" });
    await extractArchive(archive, destination, { stripRoot: true, maxBytes: SANDBOX_LIMITS.artifactBytes });
    return await staticFiles(destination);
  } finally { await runProcess("docker", ["rm", "-fv", name], { timeoutMs: 30000 }).catch(() => {}); }
}

export function staticContentType(key: string): string {
  const types: Record<string,string> = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8",
    ".mjs":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".json":"application/json",
    ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp",
    ".gif":"image/gif", ".ico":"image/x-icon", ".woff":"font/woff", ".woff2":"font/woff2", ".txt":"text/plain; charset=utf-8", ".xml":"application/xml", ".wasm":"application/wasm" };
  return types[path.extname(key).toLowerCase()] ?? "application/octet-stream";
}
