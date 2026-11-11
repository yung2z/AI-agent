import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, opendir, stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import path from "node:path";
import tar from "tar-stream";

export function safeRelativePath(name: string): string {
  if (!name || name.length > 240 || /[\\:\x00-\x1f\x7f]/.test(name) || name.startsWith("/")) throw new Error("Небезопасный путь в архиве.");
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) throw new Error("Небезопасное имя файла в архиве.");
  return parts.join("/");
}
export function excludedSource(name: string, dependencies = true): boolean {
  return name.split("/").some((part) => [".git", ".deploy-agent", ".agents", ".claude", ".codex", ".ssh", ".aws", "coverage", "__pycache__", ".pytest_cache", ...(dependencies ? ["node_modules", ".venv", "venv"] : [])].includes(part)
    || /^\.env(?:\.|$)/i.test(part) || /^(?:\.npmrc|\.yarnrc.*|id_rsa|id_ed25519)$/i.test(part)
    || /\.(?:key|pem|p12|pfx)$/i.test(part));
}

// Never call tar's filesystem extractor on untrusted output. Only create fresh regular files.
export async function extractArchive(archive: string, destination: string, options: {
  maxBytes: number; gzip?: boolean; stripRoot?: boolean; source?: boolean;
  executablePaths?: Set<string>;
  sourcePaths?: ReadonlySet<string>;
  maxFileBytes?: number;
  allowNative?: boolean;
}): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const extract = tar.extract();
  const seen = new Set<string>();
  let bytes = 0, count = 0, expanded = 0;
  let rootName: string | undefined;
  extract.on("entry", (header, stream, next) => {
    void (async () => {
      if (++count > 20_000) throw new Error("Слишком много файлов в архиве.");
      let name = safeRelativePath(header.name);
      if (options.stripRoot) {
        const parts = name.split("/"); rootName ??= parts[0];
        if (parts[0] !== rootName) throw new Error("Архив содержит несколько корневых каталогов.");
        name = parts.slice(1).join("/");
        if (!name && header.type === "directory") { stream.resume(); next(); return; }
      }
      if (options.source && options.sourcePaths && ![...options.sourcePaths].some(selected => selected === name || selected.startsWith(`${name}/`))) { stream.resume(); next(); return; }
      if (options.source && excludedSource(name)) { stream.resume(); next(); return; }
      if (!name || !["file", "directory"].includes(header.type ?? "")) throw new Error("Ссылки и специальные файлы в архиве запрещены.");
      if (!options.source && (excludedSource(name, false) || !options.allowNative && /\.node$/i.test(name))) {
        throw new Error("Артефакт содержит запрещённый файл или нативную зависимость.");
      }
      const key = name.toLowerCase();
      if (seen.has(key)) throw new Error("Повторяющийся путь в архиве.");
      seen.add(key);
      const target = path.join(destination, ...name.split("/"));
      if (header.type === "directory") { await mkdir(target, { recursive: true }); stream.resume(); next(); return; }
      bytes += header.size ?? 0;
      if ((header.size ?? 0) > (options.maxFileBytes ?? 16 * 1024 * 1024) || bytes > options.maxBytes) throw new Error("Архив превышает лимит размера.");
      await mkdir(path.dirname(target), { recursive: true });
      await pipeline(stream, createWriteStream(target, { flags: "wx", mode: options.allowNative && ((header.mode ?? 0) & 0o111) ? 0o755 : 0o644 }));
      if (options.source && ((header.mode ?? 0) & 0o111)) options.executablePaths?.add(name);
      next();
    })().catch((error: Error) => extract.destroy(error));
  });
  const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    expanded += chunk.length;
    callback(expanded > options.maxBytes + 32 * 1024 * 1024 ? new Error("Распакованный архив превышает лимит.") : null, chunk);
  } });
  const source = createReadStream(archive);
  if (options.gzip) await pipeline(source, createGunzip(), limit, extract);
  else await pipeline(source, limit, extract);
}

export async function packSource(directory: string, archive: string, executablePaths?: ReadonlySet<string>): Promise<void> {
  const pack = tar.pack();
  const finished = pipeline(pack, createWriteStream(archive, { flags: "wx", mode: 0o600 }));
  async function walk(root: string, prefix = ""): Promise<void> {
    for await (const item of await opendir(root)) {
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (excludedSource(name)) continue;
      if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) throw new Error("Ссылки и специальные файлы в снимке запрещены.");
      const file = path.join(root, item.name);
      if (item.isDirectory()) {
        await new Promise<void>((resolve, reject) => pack.entry({ name, type: "directory", mode: 0o755, uid: 1000, gid: 1000 }, (e) => e ? reject(e) : resolve()));
        await walk(file, name);
      } else {
        const info = await stat(file);
        const executable = executablePaths ? executablePaths.has(name) : Boolean(info.mode & 0o111);
        const entry = pack.entry({ name, size: info.size, mode: executable ? 0o755 : 0o644, uid: 1000, gid: 1000 });
        await pipeline(createReadStream(file), entry);
      }
    }
  }
  try { await walk(directory); pack.finalize(); await finished; }
  catch (error) { pack.destroy(); await finished.catch(() => {}); throw error; }
}
