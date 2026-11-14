import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { acquireDeployLock, JOBS_ROOT, writeJournal, type DeploymentJob } from "./jobs.js";
import { loadDeploymentSpec, resolveDeployment } from "./deployment-spec.js";
import { loadComposeSnapshot } from "./compose-snapshot.js";
import { resolveGitHubHead } from "./github.js";
import { healthy } from "./health.js";
import { recoverUpdate } from "./update-recovery.js";
import { runUpdateCommand } from "../ui/update-command.js";

const State = z.strictObject({ failures: z.number().int().min(0), healthy: z.boolean().nullable(),
  attemptedSha: z.string().nullable(), rolledBackJobId: z.string().nullable() });
export type WatchState = z.infer<typeof State>;
export interface WatchEvent { at: string; jobId: string; type: string; message: string }
export interface WatchOptions { autoUpdate?: boolean; rollbackOnFailure?: boolean; intervalSeconds?: number; failureThreshold?: number;
  once?: boolean; signal?: AbortSignal; alertWebhook?: string }
interface CycleDependencies {
  check: () => Promise<boolean>; head: (owner: string, repo: string) => Promise<string>;
  update: () => Promise<void>; rollback: () => Promise<void>;
  emit: (type: string, message: string) => Promise<void>; save: () => Promise<void>;
  busy?: () => Promise<boolean>;
}

/** One bounded observation. Release IDs and commit SHAs prevent repeated paid actions on the same failure. */
export async function watchCycle(job: DeploymentJob, state: WatchState, options: WatchOptions, dependencies: CycleDependencies): Promise<void> {
  const source = /^github:([\w.-]+)\/([\w.-]+)@([a-f0-9]{40})$/.exec(job.sourceIdentity ?? "");
  const available = await dependencies.check();
  const wasHealthy = state.healthy;
  state.failures = available ? 0 : state.failures + 1;
  if (available) {
    if (wasHealthy === false) await dependencies.emit("recovered", "Приложение снова доступно.");
    state.healthy = true;
  } else if (state.failures >= (options.failureThreshold ?? 3)) {
    if (wasHealthy !== false) await dependencies.emit("unavailable", "Приложение не отвечает на проверку доступности.");
    state.healthy = false;
    if (options.rollbackOnFailure && job.previousJobId && state.rolledBackJobId !== job.id) {
      if (await dependencies.busy?.()) return;
      if (source) state.attemptedSha = source[3]!;
      state.rolledBackJobId = job.id; await dependencies.save();
      try { await dependencies.rollback(); await dependencies.emit("rollback-completed", "Восстановлена предыдущая версия приложения."); }
      catch { await dependencies.emit("rollback-failed", "Не удалось восстановить версию. Нужна проверка истории задания."); }
      return;
    }
  }
  if (!options.autoUpdate) return;
  if (!source) throw new Error("Обновление по коммиту требует деплоя из GitHub.");
  let head: string;
  try { head = await dependencies.head(source[1]!, source[2]!); }
  catch { await dependencies.emit("source-unavailable", "Не удалось проверить новые коммиты. Проверка повторится позже."); return; }
  if (head === source[3] || head === state.attemptedSha) return;
  if (await dependencies.busy?.()) return;
  state.attemptedSha = head; await dependencies.save();
  await dependencies.emit("update-started", "Найден новый коммит. Выполняем проверенное обновление в рамках сохранённого бюджета.");
  try { await dependencies.update(); await dependencies.emit("update-completed", "Новая версия приложения развёрнута."); }
  catch { await dependencies.emit("update-failed", "Коммит не удалось развернуть. Проверьте журнал обновления. Этот коммит автоматически повторяться не будет."); }
}

export async function watchDeployment(reference: string, options: WatchOptions = {}): Promise<void> {
  const interval = z.number().int().min(15).max(3600).parse(options.intervalSeconds ?? 60);
  const threshold = z.number().int().min(1).max(20).parse(options.failureThreshold ?? 3);
  if (options.alertWebhook) {
    const endpoint = new URL(options.alertWebhook);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error("Для уведомлений нужен HTTPS webhook без логина и пароля в адресе.");
  }
  const initial = await resolveDeployment(reference);
  const rootId = initial.job.deploymentId ?? initial.job.id;
  const directory = path.join(JOBS_ROOT, rootId, "watch");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = await acquireDeployLock(directory);
  const filename = path.join(directory, "state.json");
  try {
    const state = await readFile(filename, "utf8").then(text => State.parse(JSON.parse(text))).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return { failures: 0, healthy: null, attemptedSha: null, rolledBackJobId: null } satisfies WatchState;
    });
    const signal = options.signal ?? new AbortController().signal;
    do {
      signal.throwIfAborted();
      const current = await resolveDeployment(rootId);
      const emit = async (type: string, message: string) => {
        const event: WatchEvent = { at: new Date().toISOString(), jobId: current.job.id, type, message };
        await appendFile(path.join(directory, "events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
        console.error(`[${event.at}] ${message}`);
        if (options.alertWebhook && type !== "update-started") {
          try {
            const response = await fetch(options.alertWebhook, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(event), signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
            await response.body?.cancel();
            if (!response.ok) throw new Error();
          } catch { console.error("Не удалось доставить уведомление. Событие сохранено локально."); }
        }
      };
      const snapshot = await loadComposeSnapshot(current.directory);
      const healthPath = snapshot?.healthPath ?? (await loadDeploymentSpec(current.directory, current.job)).settings.healthPath;
      await watchCycle(current.job, state, { ...options, failureThreshold: threshold }, {
        check: async () => {
          const url = current.job.url!;
          if (url.startsWith("https://")) return healthy(url, healthPath, signal).catch(() => false);
          if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) return false;
          try {
            const response = await fetch(url + healthPath, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
            await response.body?.cancel(); return response.status >= 200 && response.status < 400;
          } catch { return false; }
        },
        head: (owner, repo) => resolveGitHubHead(owner, repo, signal),
        update: () => runUpdateCommand(rootId, { yes: true }),
        rollback: () => recoverUpdate(current.job.id, true), emit,
        save: () => writeJournal(filename, state),
        busy: async () => {
          const pid = await readFile(path.join(JOBS_ROOT, "active.lock"), "utf8").catch(error => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (pid === undefined) return false;
          if (!/^\d+$/.test(pid.trim())) return true;
          try { process.kill(Number(pid.trim()), 0); return true; } catch { return false; }
        },
      });
      await writeJournal(filename, state);
      if (!options.once) await delay(interval * 1000, undefined, { signal });
    } while (!options.once);
  } finally { await release(); }
}
