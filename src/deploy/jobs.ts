import { open, mkdir, readFile, writeFile, rename, rm, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { runProcess } from "../sandbox/process.js";
import { requireLinuxDocker } from "../sandbox/docker-availability.js";
import { UserBudgetSchema } from "./user-budget.js";

export const JobSchema = z.object({
  budget: UserBudgetSchema.optional(),
  id: z.uuid(), status: z.enum(["preparing", "analyzing", "dependencies", "building", "awaiting-approval", "publishing", "starting", "completed", "failed", "cancelled", "cleanup-required", "built"]),
  createdAt: z.number(), expiresAt: z.number(), sourceIdentity: z.string().optional(), snapshotHash: z.string().optional(),
  image: z.string().optional(), service: z.string().optional(), projectId: z.uuid().optional(), registry: z.string().optional(),
  createAttempted: z.boolean().default(false), url: z.string().optional(), error: z.string().optional(),
  deployed: z.boolean().default(false),
  publishAttempted: z.boolean().default(false),
  deploymentTarget: z.enum(["container-apps", "vm", "local-compose", "local-kubernetes", "managed-kubernetes", "s3"]).optional(),
  deploymentId: z.uuid().optional(), previousJobId: z.uuid().optional(),
  serviceOwnerId: z.uuid().optional(),
  replacedBy: z.uuid().optional(),
  botUrl: z.string().regex(/^https:\/\/t\.me\/[a-zA-Z0-9_]{5,64}$/).optional(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  monthlyInfrastructureKopecks: z.number().int().nonnegative().optional(),
  projectKey: z.string().regex(/^[a-f0-9]{64}$/).optional(), projectName: z.string().max(150).optional(),
  monthlyBudgetRub: z.number().int().positive().optional(),
});
export type DeploymentJob = z.infer<typeof JobSchema>;
export const JOBS_ROOT = path.resolve(".deploy-agent", "jobs");
export async function saveJob(directory: string, job: DeploymentJob): Promise<void> {
  JobSchema.parse(job);
  await writeJournal(path.join(directory, "job.json"), job);
}
export async function writeJournal(filename: string, value: unknown): Promise<void> {
  const parsed = path.parse(filename);
  const temporary = path.join(parsed.dir, `${parsed.name}.next${parsed.ext}`);
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try { await rename(temporary, filename); break; }
    catch (error) {
      if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}
export async function acquireDeployLock(root = JOBS_ROOT): Promise<() => Promise<void>> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = path.join(root, "active.lock");
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; return true; }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(String(process.pid)); await handle.close();
      return () => rm(lock, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(await readFile(lock, "utf8").catch(() => ""));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Блокировка задания ещё создаётся или повреждена. Повторите запуск; при аварии проверьте active.lock.");
      if (alive(pid)) throw new Error("Другое задание деплоя уже работает.");
      // Serialize stale-lock recovery, then re-read ownership. Never unlink a new owner's lock.
      const recovery = path.join(root, "recovery.lock");
      let guard;
      try { guard = await open(recovery, "wx", 0o600); }
      catch { throw new Error("Восстановление блокировки уже выполняется. Повторите запуск."); }
      try {
        const current = Number(await readFile(lock, "utf8").catch(() => ""));
        if (current !== pid || alive(current)) throw new Error("Владелец блокировки изменился. Повторите запуск.");
        await rm(lock);
      } finally { await guard.close(); await rm(recovery, { force: true }); }
    }
  }
  throw new Error("Не удалось заблокировать очередь деплоя.");
}
export async function cleanupExpiredContainers(): Promise<void> {
  await requireLinuxDocker();
  const ids = await runProcess("docker", ["ps", "-aq", "--filter", "label=deploy-agent.managed=true"], { timeoutMs: 15_000, label: "Проверка временных контейнеров Docker" });
  for (const id of ids.split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error("Недопустимый ID Docker.");
    const value = await runProcess("docker", ["inspect", "--format", '{{index .Config.Labels "deploy-agent.expires"}}', id]);
    if (Number(value) > 0 && Number(value) < Date.now()) await runProcess("docker", ["rm", "-fv", id], { timeoutMs: 30_000 });
  }
}
export async function loadJobs(root = JOBS_ROOT): Promise<{ directory: string; job: DeploymentJob }[]> {
  await mkdir(root, { recursive: true });
  const jobs: { directory: string; job: DeploymentJob }[] = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !z.uuid().safeParse(item.name).success) continue;
    const directory = path.join(root, item.name);
    let raw: string;
    try { raw = await readFile(path.join(directory, "job.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const result = JobSchema.safeParse(JSON.parse(raw));
    if (!result.success || result.data.id !== item.name) throw new Error("Недопустимый журнал задания.");
    jobs.push({ directory, job: result.data });
  }
  return jobs;
}

export async function cleanupWorkspace(directory: string, id: string, root = JOBS_ROOT): Promise<void> {
  if (path.dirname(directory) !== root || path.basename(directory) !== id || !z.uuid().safeParse(id).success) throw new Error("Недопустимый путь очистки задания.");
  for (const name of ["source", "context", "docker-auth", "source.tar.gz", "snapshot.tar", "artifacts.tar", "build-source.tar", "railpack-plan.json", "image.tar", "runtime.env", "runtime-stdout.log", "runtime-stderr.log"]) {
    await rm(path.join(directory, name), { recursive: true, force: true });
  }
}
