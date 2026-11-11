import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { writeJournal } from "../deploy/jobs.js";

export function privateRecordPath(jobDirectory: string, kind: "settings" | "compose"): string {
  const id = z.uuid().parse(path.basename(jobDirectory));
  return path.resolve(path.dirname(jobDirectory), "..", "private", `${id}${kind === "compose" ? ".compose" : ""}.json`);
}

export async function writePrivateRecord(jobDirectory: string, kind: "settings" | "compose", value: unknown): Promise<void> {
  const filename = privateRecordPath(jobDirectory, kind);
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await runProcess("icacls", [directory, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)F`], { label: "Защита настроек приложения" });
  } else await chmod(directory, 0o700);
  await writeJournal(filename, value);
  if (process.platform === "win32") {
    await runProcess("icacls", [filename, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { label: "Защита секретов приложения" });
  } else await chmod(filename, 0o600);
}

export async function readPrivateRecord(jobDirectory: string, kind: "settings" | "compose"): Promise<unknown> {
  const filename = privateRecordPath(jobDirectory, kind);
  if ((await stat(filename)).size > 512 * 1024) throw new Error("Сохранённые настройки приложения превышают 512 КиБ.");
  return JSON.parse(await readFile(filename, "utf8"));
}
