import { z } from "zod";
import { readLimitedBody } from "../security/boundaries.js";

export async function resolveGitHubHead(owner: string, repo: string, signal: AbortSignal): Promise<string> {
  if (![owner, repo].every((part) => /^[a-zA-Z0-9_.-]+$/.test(part))) throw new Error("Недопустимый GitHub репозиторий.");
  const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits/HEAD`, {
    headers: { Accept: "application/vnd.github+json" }, redirect: "error", signal,
  });
  if (response.ok) return z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }).parse(JSON.parse(await readLimitedBody(response))).sha;
  await response.body?.cancel();
  if (response.status === 404) throw new Error("GitHub не нашёл публичный репозиторий. Проверьте владельца, название и доступность ссылки без авторизации.");
  if (![403, 429].includes(response.status)) throw new Error(`GitHub: HTTP ${response.status}. Проверьте публичную ссылку на корень репозитория.`);
  // Public GitHub pages do not consume the unauthenticated REST quota. Read only the
  // server-generated commit header, never a revision supplied by repository content.
  let url = new URL(`https://github.com/${owner}/${repo}/commit/HEAD.patch`);
  for (let attempt = 0; attempt < 4; attempt++) {
    const patch = await fetch(url, { redirect: "manual", signal });
    if ([301, 302, 307, 308].includes(patch.status)) {
      const location = patch.headers.get("location"); await patch.body?.cancel();
      if (!location) break;
      const next = new URL(location, url);
      const prefix = `/${owner}/${repo}/commit/`;
      if (next.origin !== "https://github.com" || next.username || next.password || next.search || next.hash
        || !next.pathname.startsWith(prefix) || !/^(?:HEAD|[a-f0-9]{40})\.patch$/.test(next.pathname.slice(prefix.length))) break;
      url = next; continue;
    }
    if (!patch.ok || !patch.body) { await patch.body?.cancel(); break; }
    const reader = patch.body.getReader(); let header = "";
    try {
      while (header.length < 256 && !header.includes("\n")) {
        const chunk = await reader.read(); if (chunk.done) break;
        header += new TextDecoder().decode(chunk.value.subarray(0, 256 - header.length));
      }
    } finally { await reader.cancel().catch(() => {}); }
    const sha = header.split("\n")[0]?.match(/^From ([a-f0-9]{40}) /)?.[1];
    if (sha) return sha;
    break;
  }
  throw new Error("GitHub временно ограничил запросы. Не удалось подтвердить commit; повторите позже или используйте локальную папку.");
}
