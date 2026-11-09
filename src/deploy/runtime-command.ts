/** Recognize only a simple build-then-Node command; never parse arbitrary shell. */
export function runtimeCommandAfterBuild(start: string): string | undefined {
  const match = /^(?:npm run build|pnpm (?:run )?build|yarn (?:run )?build|bun run build)\s*&&\s*(node ([a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)*\.(?:js|cjs|mjs)))$/.exec(start.trim());
  return match && !match[2]!.split("/").some((part) => part === "." || part === "..") ? match[1] : undefined;
}
