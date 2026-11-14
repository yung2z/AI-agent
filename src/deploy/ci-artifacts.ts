import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify } from "yaml";
import { z } from "zod";
import { prepareSource } from "./source.js";
import { projectIdentity, recordEvent } from "./project-history.js";
import { acquireDeployLock, JOBS_ROOT, saveJob, type DeploymentJob } from "./jobs.js";
import { RailpackRunner } from "../sandbox/railpack-runner.js";
import { buildDockerfile } from "../sandbox/dockerfile-build.js";
import { runProcess } from "../sandbox/process.js";
import { extractArchive } from "../sandbox/archive.js";
import { deploymentSettings } from "./settings.js";
import { requireLinuxDocker } from "../sandbox/docker-availability.js";

const ArtifactPath = z.string().regex(/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/)
  .refine(value => !value.split("/").some(part => part === ".." || part === ".") && !/^\/(?:etc|proc|sys|dev|root|run)(?:\/|$)/.test(value));
export async function buildCiArtifacts(sourceInput: string, options: { artifact: string; outputDirectory?: string; dockerfile?: string;
  image?: string; command?: string; progress?: (message: string) => void }) {
  if (!ArtifactPath.safeParse(options.artifact).success) throw new Error("Укажите абсолютный путь артефакта внутри образа, например /app/out, без переходов в родительский каталог.");
  if (Boolean(options.image) !== Boolean(options.command)) throw new Error("Для собственного CI-шага задайте вместе --image и --command.");
  if (options.image && !/^[a-z0-9][a-zA-Z0-9._/:@-]{0,254}$/.test(options.image)) throw new Error("Недопустимый базовый образ CI.");
  if (options.command && (options.command.length > 2000 || /[\x00-\x1f]/.test(options.command))) throw new Error("Недопустимая команда CI.");
  const id = randomUUID(), directory = path.join(JOBS_ROOT, id);
  const destination = path.resolve(options.outputDirectory ?? path.join(".deploy-agent", "artifacts", id));
  if (await stat(destination).catch(() => undefined)) throw new Error("Каталог артефактов уже существует. Выберите новый каталог.");
  const unlock = await acquireDeployLock();
  const signal = AbortSignal.timeout(25 * 60000);
  let image: string | undefined;
  const container = `agent-artifacts-${id}`;
  const job: DeploymentJob = { id, status: "preparing", createdAt: Date.now(), expiresAt: Date.now() + 25 * 60000,
    createAttempted: false, publishAttempted: false, deployed: false, ...projectIdentity(sourceInput) };
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await saveJob(directory, job);
    await requireLinuxDocker(signal);
    options.progress?.("Получаем исходники для CI-сборки");
    const source = await prepareSource(sourceInput, directory, signal);
    job.sourceIdentity = source.identity; job.snapshotHash = source.hash; job.status = "building";
    await saveJob(directory, job); await recordEvent(directory, "ci-building");
    let dockerfile = options.dockerfile ?? "Dockerfile";
    if (options.image && options.command) {
      dockerfile = "Dockerfile.agent-ci";
      if (await stat(path.join(source.directory, dockerfile)).catch(() => undefined)) throw new Error("Имя Dockerfile.agent-ci зарезервировано.");
      await writeFile(path.join(source.directory, dockerfile), `FROM ${options.image}\nWORKDIR /app\nCOPY . .\nRUN ${options.command}\n`, { flag: "wx", mode: 0o600 });
    }
    if (!(await stat(path.join(source.directory, dockerfile)).catch(() => undefined))?.isFile() && options.dockerfile) throw new Error("Dockerfile CI-сборки не найден.");
    if (!(dockerfile === "Dockerfile" || /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(dockerfile)) || dockerfile.split("/").includes("..")) throw new Error("Небезопасный путь Dockerfile.");
    const sandbox = { id, directory, source: source.directory, entrypoint: "", expiresAt: job.expiresAt, executablePaths: source.executablePaths };
    if ((await stat(path.join(source.directory, dockerfile)).catch(() => undefined))?.isFile()) {
      image = await buildDockerfile(sandbox, dockerfile, signal, update => options.progress?.(`${update.message} · ${update.elapsedSeconds} с`));
    } else {
      const runner = new RailpackRunner(update => options.progress?.(`${update.message} · ${update.elapsedSeconds} с`));
      runner.configure(deploymentSettings());
      try {
        await runner.create(sandbox, signal);
        await runner.execute("analyze", signal); await runner.execute("dependencies", signal); await runner.execute("build-test", signal);
        image = (await runner.collect(signal)).image;
      } finally { await runner.cleanup(); }
    }
    options.progress?.("Извлекаем готовые артефакты");
    await runProcess("docker", ["create", "--name", container, "--label", `deploy-agent.ci-job=${id}`, "--network", "none", "--entrypoint", "/deploy-agent-not-executed", image], { signal });
    const archive = path.join(directory, "artifacts.tar");
    await runProcess("docker", ["cp", `${container}:${options.artifact}`, "-"], { signal, stdoutFile: archive, maxBytes: 1024 ** 3, timeoutMs: 120000 });
    await extractArchive(archive, destination, { maxBytes: 1024 ** 3, maxFileBytes: 1024 ** 3, allowNative: true });
    const files: { name: string; bytes: number; sha256: string }[] = [];
    async function list(root: string, prefix = ""): Promise<void> {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const name = prefix + entry.name, filename = path.join(root, entry.name);
        if (entry.isDirectory()) await list(filename, name + "/");
        else {
          const digest = createHash("sha256"); let bytes = 0;
          for await (const chunk of createReadStream(filename)) { digest.update(chunk); bytes += chunk.length; }
          files.push({ name, bytes, sha256: digest.digest("hex") });
        }
      }
    }
    await list(destination);
    if (!files.length) throw new Error("CI-сборка не создала файлов в выбранном пути.");
    const result = { jobId: id, status: "completed", sourceIdentity: source.identity, artifactDirectory: destination, files };
    await writeFile(path.join(directory, "ci-artifacts.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
    job.status = "completed"; await saveJob(directory, job); await recordEvent(directory, "ci-completed");
    return result;
  } catch (error) {
    job.status = "failed"; job.error = error instanceof Error ? error.message : "CI-сборка не выполнена.";
    await saveJob(directory, job);
    throw new Error(`Задание ${id}. ${job.error}`);
  } finally {
    await runProcess("docker", ["rm", "-f", container], { timeoutMs: 15000 }).catch(() => {});
    if (image) await runProcess("docker", ["image", "rm", image], { timeoutMs: 30000 }).catch(() => {});
    for (const file of ["image.tar", "context.tar", "snapshot.tar", "build-source.tar", "artifacts.tar"]) await rm(path.join(directory, file), { force: true });
    await rm(path.join(directory, "source"), { recursive: true, force: true });
    await unlock();
  }
}

export function ciWorkflow(options: { artifact: string; image?: string; command?: string; agentRef?: string;
  applicationRepository?: string; applicationRef?: string; agentRepository?: string }) {
  if (!ArtifactPath.safeParse(options.artifact).success) throw new Error("Укажите абсолютный путь артефакта внутри образа, например /app/out, без переходов в родительский каталог.");
  if (Boolean(options.image) !== Boolean(options.command)) throw new Error("Для собственного CI-шага задайте вместе --image и --command.");
  for (const repository of [options.applicationRepository, options.agentRepository]) {
    if (repository && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(repository)) throw new Error("Репозиторий CI задаётся в формате owner/name.");
  }
  const args = ["ci", "build", "../application", "--artifact", options.artifact, "--output-dir", "../build-artifacts",
    ...(options.image ? ["--image", options.image] : []), ...(options.command ? ["--command", options.command] : [])];
  const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return stringify({ name: "Build application artifacts", on: { push: {}, workflow_dispatch: {} }, permissions: { contents: "read" },
    jobs: { artifacts: { "runs-on": "ubuntu-latest", "timeout-minutes": 30, steps: [
      { uses: "actions/checkout@v4", with: { path: "application",
        ...(options.applicationRepository ? { repository: options.applicationRepository } : {}),
        ...(options.applicationRef ? { ref: options.applicationRef } : {}) } },
      { uses: "actions/checkout@v4", with: { repository: options.agentRepository ?? "yung2z/AI-agent", ref: options.agentRef ?? "main", path: "deployment-agent",
        token: "${{ secrets.AGENT_REPOSITORY_TOKEN || github.token }}" } },
      { uses: "actions/setup-node@v4", with: { "node-version": "24" } },
      { name: "Prepare rootless builder", run: [
        "if [ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ \"$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)\" = 1 ]; then",
        "  printf '%s\\n' 'abi <abi/4.0>,' 'profile deploy-agent-buildkit flags=(unconfined) {' '  userns,' '}' | sudo apparmor_parser -r",
        "  echo 'BUILDKIT_APPARMOR_PROFILE=deploy-agent-buildkit' >> \"$GITHUB_ENV\"",
        "fi",
      ].join("\n") },
      { name: "Install deployment agent", run: "npm ci", "working-directory": "deployment-agent" },
      { name: "Build", run: "node --import tsx src/main.ts " + args.map(shellQuote).join(" "), "working-directory": "deployment-agent" },
      { name: "Build diagnostics", if: "failure()", uses: "actions/upload-artifact@v4",
        with: { name: "build-diagnostics", path: "deployment-agent/.deploy-agent/jobs/**/*.log", "retention-days": 7 } },
      { uses: "actions/upload-artifact@v4", with: { name: "application-build", path: "build-artifacts/", "if-no-files-found": "error", "retention-days": 7 } },
    ] } } });
}
