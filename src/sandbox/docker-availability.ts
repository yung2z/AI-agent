import { runProcess } from "./process.js";

export async function requireLinuxDocker(signal?: AbortSignal): Promise<void> {
  let operatingSystem: string;
  try {
    operatingSystem = await runProcess("docker", ["info", "--format", "{{.OSType}}"], {
      timeoutMs: 30_000, label: "Проверка Docker", ...(signal ? { signal } : {}),
    });
    // Some Docker CLI versions print a connection error but exit 0 with empty stdout.
    if (!["linux", "windows"].includes(operatingSystem)) throw new Error("Docker did not report a server OS");
  } catch {
    signal?.throwIfAborted();
    throw new Error("Docker недоступен. Запустите Docker Desktop и дождитесь запуска движка (Engine running), затем повторите деплой. Если Docker уже открыт, проверьте подключение командой docker info.");
  }
  if (operatingSystem !== "linux") throw new Error("Для сборки нужны Linux-контейнеры. Переключите Docker Desktop в режим Linux containers и повторите деплой.");
}
