import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import tar from "tar-stream";
import { pipeline } from "node:stream/promises";
import { runProcess } from "./process.js";

export interface RuntimeIdentity { passwd: string; group: string }

export function runtimeIdentity(passwd: string, group: string, uid: number, gid: number): RuntimeIdentity | undefined {
  const hasUser = passwd.split("\n").some((line) => line.split(":")[2] === String(uid));
  const hasGroup = group.split("\n").some((line) => line.split(":")[2] === String(gid));
  if (hasUser && hasGroup) return undefined;
  return {
    passwd: hasUser ? passwd : passwd.trimEnd() + `\ndeployapp${uid}:!:${uid}:${gid}:Application:/tmp:/sbin/nologin\n`,
    group: hasGroup ? group : group.trimEnd() + `\ndeployapp${gid}:!:${gid}:\n`,
  };
}

async function readAccountArchive(filename: string): Promise<string> {
  const extract = tar.extract();
  const chunks: Buffer[] = [];
  let entries = 0;
  extract.on("entry", (header, stream, next) => {
    if (++entries > 1 || header.type !== "file" || (header.size ?? 0) > 65536) {
      extract.destroy(new Error("Некорректный файл учётных записей образа.")); return;
    }
    stream.on("data", (chunk) => {
      if (!Buffer.isBuffer(chunk)) { extract.destroy(new Error("Некорректный архив учётных записей.")); return; }
      chunks.push(chunk);
    });
    stream.on("end", next);
    stream.resume();
  });
  await pipeline(createReadStream(filename), extract);
  return Buffer.concat(chunks).toString("utf8");
}

/** Inspect a stopped image container. Project commands never run during account discovery. */
export async function inspectRuntimeIdentity(image: string, user: string, jobId: string, directory: string, service: string, signal: AbortSignal): Promise<RuntimeIdentity | undefined> {
  if (!/^[a-f0-9-]{36}$/.test(jobId) || !/^[a-z][a-z0-9_-]{0,62}$/.test(service) || !/^\d+(?::\d+)?$/.test(user)) throw new Error("Некорректная runtime-идентичность.");
  const [uid, gid = uid] = user.split(":").map(Number);
  if (!uid || !gid || uid > 2147483647 || gid > 2147483647) throw new Error("Приложению нужна непривилегированная runtime-идентичность.");
  const container = `agent-identity-${jobId}-${service}`;
  const archive = path.join(directory, `identity-${service}.tar`);
  let created = false;
  try {
    await runProcess("docker", ["create", "--name", container, "--network", "none", "--label", "deploy-agent.managed=true",
      "--label", `deploy-agent.expires=${Date.now() + 120_000}`, "--entrypoint", "/bin/true", image], { signal, timeoutMs: 30_000 });
    created = true;
    const files: Record<string, string> = {};
    for (const name of ["passwd", "group"]) {
      await runProcess("docker", ["cp", `${container}:/etc/${name}`, "-"], { signal, timeoutMs: 30_000,
        stdoutFile: archive, maxBytes: 128 * 1024 });
      files[name] = await readAccountArchive(archive);
      await rm(archive, { force: true });
    }
    return runtimeIdentity(files.passwd!, files.group!, uid!, gid!);
  } finally {
    if (created) await runProcess("docker", ["rm", "-fv", container], { timeoutMs: 30_000 }).catch(() => {});
    await rm(archive, { force: true });
  }
}
