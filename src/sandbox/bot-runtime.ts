import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runProcess } from "./process.js";
import type { SandboxJob } from "./types.js";
import { parse } from "shell-quote";

/** A trusted static supervisor adds an HTTP health endpoint to a polling process. */
export async function wrapPollingBot(image: string, job: SandboxJob, signal: AbortSignal,
  override: { command?: string | string[]; entrypoint?: string | string[] } = {}): Promise<string> {
  const metadata = JSON.parse(await runProcess("docker", ["image", "inspect", "--format", "{{json .Config}}", image], { signal }));
  const parsed = z.object({ Entrypoint: z.array(z.string()).nullish(), Cmd: z.array(z.string()).nullish(),
    OnBuild: z.array(z.string()).nullable().optional() }).parse(metadata);
  if (parsed.OnBuild?.length) throw new Error("Образ бота содержит неподдерживаемые ONBUILD-инструкции.");
  const argumentsOf = (value: string | string[] | undefined, fallback: string[] | null | undefined): string[] => {
    if (value === undefined) return fallback ?? [];
    const parts = typeof value === "string" ? parse(value, {}) : value;
    if (parts.some(part => typeof part !== "string")) throw new Error("Команду процесса задайте списком аргументов.");
    return parts as string[];
  };
  const command = [...argumentsOf(override.entrypoint, parsed.Entrypoint), ...argumentsOf(override.command, parsed.Cmd)];
  if (!command.length || command.length > 50 || command.some(arg => arg.length > 4096)) throw new Error("Не удалось определить команду polling-бота.");
  await runProcess("docker", ["build", "--platform", "linux/amd64", "--tag", "deploy-agent-bot-supervisor:v1",
    fileURLToPath(new URL("../../docker/bot-supervisor", import.meta.url))], { signal, timeoutMs: 300000, label: "Подготовка проверки процесса бота" });
  const context = path.join(job.directory, "bot-runtime");
  await mkdir(context, { recursive: true, mode: 0o700 });
  const dockerfile = path.join(context, "Dockerfile");
  if (!/^deploy-agent-local:[a-f0-9-]{36}$/.test(image)) throw new Error("Недопустимый образ бота.");
  const original = `deploy-agent-bot-source:${job.id}`;
  await runProcess("docker", ["tag", image, original], { signal });
  await writeFile(dockerfile, `FROM ${original}\nCOPY --from=deploy-agent-bot-supervisor:v1 /bot-supervisor /deploy-agent-supervisor\nENTRYPOINT ["/deploy-agent-supervisor"]\nCMD ${JSON.stringify(command)}\n`, { mode: 0o600 });
  try {
    await runProcess("docker", ["build", "--network", "none", "--file", dockerfile, "--tag", image, context],
      { signal, timeoutMs: 120000, label: "Добавляем проверку процесса бота" });
  } finally { await runProcess("docker", ["image", "rm", original], { timeoutMs: 15000 }).catch(() => {}); }
  return image;
}
