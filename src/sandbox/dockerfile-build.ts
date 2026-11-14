import path from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { buildkitCreateArgs } from "./railpack-runner.js";
import { removeSandboxContainer } from "./local-docker.js";
import { packSource } from "./archive.js";
import { runProcess } from "./process.js";
import { SANDBOX_LIMITS, type SandboxJob } from "./types.js";
import { trackProgress, type ProgressHandler } from "./progress.js";

/** Repository Dockerfiles run in a disposable rootless builder with no host mounts or credentials. */
export async function buildDockerfile(job: SandboxJob, dockerfile: string, signal: AbortSignal, progress?: ProgressHandler): Promise<string> {
  const builder = `agent-buildkit-${job.id}`;
  const docker = (args: string[], extra: Parameters<typeof runProcess>[2] = {}) =>
    runProcess("docker", args, { signal, timeoutMs: 120_000, ...extra });
  const image = `deploy-agent-local:${job.id}`;
  try {
    await docker(buildkitCreateArgs(job));
    await docker(["start", builder]);
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await docker(["exec", builder, "buildctl", "debug", "workers"], { timeoutMs: 5000 }); ready = true; break; }
      catch { signal.throwIfAborted(); await delay(500, undefined, { signal }); }
    }
    if (!ready) {
      await docker(["logs", "--tail", "100", builder], { stdoutFile: path.join(job.directory, "builder.log"),
        stderrFile: path.join(job.directory, "builder-stderr.log") }).catch(() => {});
      throw new Error("Изолированный сборщик Dockerfile не запустился. Подробности сохранены в builder.log и builder-stderr.log задания.");
    }
    await docker(["exec", builder, "mkdir", "-p", "/home/user/context", "/home/user/plan"]);
    const archive = path.join(job.directory, "context.tar");
    await packSource(job.source, archive, new Set(job.executablePaths ?? []));
    await docker(["exec", "-i", builder, "tar", "-xf", "-", "-C", "/home/user/context"], { stdinFile: archive });
    // An ordinary leading comment terminates Dockerfile parser-directive discovery.
    // Keep project code intact while preventing a repository-selected build frontend.
    const contents = await readFile(path.join(job.source, dockerfile), "utf8");
    await docker(["exec", "-i", builder, "sh", "-c", "cat > /home/user/plan/Dockerfile"],
      { stdin: `# deploy-agent bundled Dockerfile frontend\n${contents}` });
    const output = path.join(job.directory, "image.tar");
    await trackProgress("BuildKit собирает Dockerfile", () => docker([
      "exec", builder, "buildctl", "build", "--frontend=dockerfile.v0",
      "--local", "context=/home/user/context", "--local", "dockerfile=/home/user/plan",
      "--opt", "filename=Dockerfile",
      "--opt", "platform=linux/amd64", "--output", `type=docker,name=${image},compression-level=1`, "--progress=plain",
    ], { timeoutMs: 10 * 60_000, stdoutFile: output, maxBytes: 1024 * 1024 * 1024,
      stderrFile: path.join(job.directory, "build.log"), label: "Сборка Dockerfile" }), progress);
    await trackProgress("Загружаем собранный образ", () => docker(["load", "--input", output],
      { timeoutMs: 5 * 60_000, label: "Загрузка собранного Docker-образа" }), progress);
    return image;
  } finally { await removeSandboxContainer(builder); }
}
