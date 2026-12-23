import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WORKER_IMAGE, workerCreateArgs, removeSandboxContainer } from "../sandbox/local-docker.js";
import { deploymentSettings, RESOURCE_PROFILES } from "./settings.js";
import { type SandboxJob } from "../sandbox/types.js";
import { runProcess } from "../sandbox/process.js";
import { parseRuntimeStats, type RuntimeObservation } from "./observations.js";
import { withTestPostgres } from "../sandbox/postgres-check.js";
import { telegramEgress, cleanupTelegramEgress } from "../sandbox/telegram-egress.js";

export async function localHealth(image: string, sandbox: SandboxJob, healthPath: string, signal: AbortSignal, settings = deploymentSettings(), databaseNetwork?: string): Promise<RuntimeObservation | void> {
  if (settings.database && !databaseNetwork) return withTestPostgres(image, sandbox, settings, signal,
    (testSettings, network) => localHealth(image, sandbox, healthPath, signal, testSettings, network));
  if (databaseNetwork && databaseNetwork !== `agent-dbnet-${sandbox.id}`) throw new Error("Недопустимая сеть проверки БД.");
  const name = `agent-check-${sandbox.id}`;
  // A polling preflight must never consume real updates or compete with the running release.
  const egress = settings.bot?.mode === "webhook" ? await telegramEgress(sandbox.id, signal) : undefined;
  const args = workerCreateArgs(sandbox);
  args[args.indexOf(`agent-job-${sandbox.id}`)] = name;
  args[args.indexOf("bridge")] = egress?.network ?? databaseNetwork ?? "none";
  args[args.indexOf("--cpus") + 1] = RESOURCE_PROFILES[settings.profile].cpu;
  args[args.indexOf("--memory") + 1] = settings.profile === "small" ? "512m" : "2048m";
  args[args.indexOf("--memory-swap") + 1] = args[args.indexOf("--memory") + 1]!;
  args[args.length - 1] = image;
  args[args.indexOf("--log-driver") + 1] = "local";
  args.splice(args.length - 1, 0, "--log-opt", "max-size=1m", "--log-opt", "max-file=1", "--log-opt", "compress=false");
  args.splice(args.length - 1, 0, "--env", `PORT=${settings.port}`, "--env", "NODE_ENV=production");
  if (egress) args.splice(args.length - 1, 0, "--add-host", `api.telegram.org:${egress.address}`);
  const envFile = path.join(sandbox.directory, "runtime.env");
  if (Object.keys(settings.env).length) {
    if (Object.values(settings.env).some((value) => /[\r\n]/.test(value))) throw new Error("Многострочные переменные runtime пока не поддерживаются.");
    await writeFile(envFile, Object.entries(settings.env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
    args.splice(args.length - 1, 0, "--env-file", envFile);
  }
  const command = (argv: string[]) => runProcess("docker", argv, { signal, timeoutMs: 30_000, label: "Локальная проверка приложения" });
  try {
    await command(args); await command(["start", name]);
    const startupDeadline = Date.now() + 90_000;
    const code = `const r=require('http').get({host:'127.0.0.1',port:${settings.port},path:${JSON.stringify(healthPath)}},s=>{s.destroy();process.exit(s.statusCode>=200&&s.statusCode<400?0:1)});r.setTimeout(2000,()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1));`;
    for (let attempt = 0; attempt < 60 && Date.now() < startupDeadline; attempt++) {
      try { await command(["run", "--rm", "--name", `agent-probe-${sandbox.id}`, "--label", "deploy-agent.managed=true", "--label", `deploy-agent.expires=${sandbox.expiresAt}`,
        "--network", `container:${name}`, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
        "--memory", "128m", "--pids-limit", "32", "--entrypoint", "node", WORKER_IMAGE, "-e", code]);
        try { return parseRuntimeStats(JSON.parse(await command(["stats", "--no-stream", "--format", "{{json .}}", name]))); }
        catch { signal.throwIfAborted(); return parseRuntimeStats({}); }
      }
      catch {
        signal.throwIfAborted();
        const running = await command(["inspect", "--format", "{{.State.Running}}", name]);
        if (running === "false") break;
        await delay(1000, undefined, { signal });
      }
    }
    throw new Error(`Приложение не прошло локальный health check на порту ${settings.port}. Проверьте запуск, переменные и привязку к 0.0.0.0.`);
  } catch (error) {
    try {
      const state = JSON.parse(await command(["inspect", "--format", "{{json .State}}", name]));
      await writeFile(path.join(sandbox.directory, "runtime-state.json"), JSON.stringify({
        containerStatus: state.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled,
      }), { mode: 0o600 });
    } catch { /* Failure to inspect is not evidence of an application exit. */ }
    await runProcess("docker", ["logs", "--tail", "100", name], { signal, timeoutMs: 10_000, label: "Диагностика запуска",
      stdoutFile: path.join(sandbox.directory, "runtime-stdout.log"), stderrFile: path.join(sandbox.directory, "runtime-stderr.log") }).catch(() => {});
    throw error;
  } finally {
    await removeSandboxContainer(`agent-probe-${sandbox.id}`); await removeSandboxContainer(name); await rm(envFile, { force: true });
    if (egress) await cleanupTelegramEgress(sandbox.id);
  }
}
