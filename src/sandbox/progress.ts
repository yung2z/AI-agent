export interface ProgressUpdate { message: string; elapsedSeconds: number }
export type ProgressHandler = (update: ProgressUpdate) => void;

/** Emits only agent-authored labels, never raw subprocess output or credentials. */
export async function trackProgress<T>(message: string, action: () => Promise<T>, emit?: ProgressHandler): Promise<T> {
  if (!emit) return action();
  const started = Date.now();
  const report = () => emit({ message, elapsedSeconds: Math.floor((Date.now() - started) / 1000) });
  report();
  const timer = setInterval(report, 10_000); timer.unref();
  try { return await action(); } finally { clearInterval(timer); }
}

/** BuildKit output is untrusted. Match known phases and return fixed labels only. */
export function buildProgressMessage(line: string, planCommands?: ReadonlyMap<string, string>): string | undefined {
  const heading = /^#\d+ (.{1,4096})$/.exec(line)?.[1];
  if (heading && planCommands?.has(heading)) return planCommands.get(heading);
  if (/^#\d+ \[(?:install)(?: \d+\/\d+)?\]/.test(line)) return "Устанавливаем зависимости проекта";
  if (/^#\d+ \[build(?: \d+\/\d+)?\]/.test(line)) return "Выполняем сборку проекта";
  if (/^#\d+ \[agent-tests(?: \d+\/\d+)?\]/.test(line) || /^#\d+ \[.*\] run project tests$/.test(line)) return "Запускаем тесты проекта";
  if (/^#\d+ \[packages:/.test(line) || /^#\d+ (?:resolve image config|extracting sha256:)/.test(line)) return "Подготавливаем образы и инструменты сборки";
  if (/^#\d+ exporting (?:to |layers)/.test(line)) return "Экспортируем собранный Docker-образ";
  return undefined;
}

export function railpackProgressMessages(plan: { steps: { name: string; commands?: Record<string, unknown>[] | undefined }[] }): Map<string, string> {
  const messages = new Map<string, string>();
  for (const step of plan.steps) for (const command of step.commands ?? []) {
    const message = command.customName === "prepare project tests" ? "Подготавливаем окружение тестов проекта"
      : command.customName === "run project tests" ? "Запускаем тесты проекта"
      : step.name === "install" ? "Устанавливаем зависимости проекта"
      : step.name.startsWith("packages:") ? "Подготавливаем образы и инструменты сборки"
      : "Выполняем сборку проекта";
    for (const key of [command.cmd, command.customName]) if (typeof key === "string" && key.length <= 4096) messages.set(key, message);
  }
  return messages;
}
