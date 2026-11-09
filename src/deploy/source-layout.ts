import { lstat } from "node:fs/promises";
import path from "node:path";
import { resolveGitHubHead } from "./github.js";

const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

/** Read-only routing hint. The deployment executor validates its own immutable snapshot again. */
export async function hasComposeSource(source: string): Promise<boolean> {
  if (!source.startsWith("https://github.com/")) {
    const entries = await Promise.all(COMPOSE_FILES.map((name) => lstat(path.join(source, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    })));
    return entries.some((entry) => entry?.isFile());
  }
  const match = new URL(source).pathname.match(/^\/([\w.-]+)\/([\w.-]+?)\/?$/);
  if (!match) throw new Error("Укажите публичный GitHub-репозиторий.");
  const owner = match[1]!, repo = match[2]!.replace(/\.git$/, "");
  const signal = AbortSignal.timeout(30_000);
  const commit = await resolveGitHubHead(owner, repo, signal);
  const results = await Promise.all(COMPOSE_FILES.map(async (name) => {
    const response = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${name}`, { method: "HEAD", redirect: "error", signal });
    if (!response.ok && response.status !== 404) throw new Error(`GitHub: HTTP ${response.status} при проверке состава проекта.`);
    return response.ok;
  }));
  return results.some(Boolean);
}
