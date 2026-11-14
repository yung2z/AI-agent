import { opendir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/** Conservative source hints for explicit startup guards. No source code is executed. */
export async function requiredRuntimeVariables(root: string): Promise<string[]> {
  const required = new Set<string>();
  let visited = 0;
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > 6 || visited >= 250) return;
    for await (const entry of await opendir(directory)) {
      if (++visited > 250) return;
      if (["node_modules", ".git", "dist", "build", ".venv"].includes(entry.name)) continue;
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename, depth + 1);
      else if (entry.isFile() && /(?:\.[cm]?[jt]s|\.py)$/.test(entry.name) && (await stat(filename)).size <= 256 * 1024) {
        const source = await readFile(filename, "utf8");
        for (const match of source.matchAll(/\bos\.environ\[\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*\]/g)) required.add(match[1]!);
        const references = new Map<string, string>();
        for (const match of source.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*process\.env\.([A-Z_][A-Z0-9_]*)\s*;/g)) references.set(match[1]!, match[2]!);
        for (const match of source.matchAll(/if\s*\(\s*!\s*(\w+)\s*\)\s*\{?\s*throw\b/g)) {
          const variable = references.get(match[1]!);
          if (variable) required.add(variable);
        }
      }
    }
  }
  await visit(root, 0);
  return [...required].sort();
}
