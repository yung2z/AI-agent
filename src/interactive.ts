import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { inspectProject } from "./bootstrap.js";

export async function runInteractive(): Promise<void> {
  const terminal = createInterface({ input: stdin, output: stdout });
  const wsl = process.platform === "win32" ? "Ubuntu" : undefined;
  try {
    console.log("\nAI Deployment Agent — анализ локального проекта");
    console.log("Введите путь к папке проекта. Для выхода введите q.\n");
    if (wsl) console.log("Railpack будет запущен через WSL: Ubuntu.\n");

    while (true) {
      const input = (await terminal.question("Путь к проекту: ")).trim();
      if (input.toLowerCase() === "q") break;
      if (!input) {
        console.log("Введите путь к папке или q для выхода.\n");
        continue;
      }
      const project = input.replace(/^"(.*)"$/, "$1");
      try {
        console.log("\nАнализируем проект через Railpack...\n");
        const { analysis, infrastructure } = await inspectProject(project, wsl ? { wsl } : {});
        const list = (items: string[]) => items.length ? items.join(", ") : "не определено";
        console.log(`Railpack: ${analysis.railpackVersion ?? "версия неизвестна"}`);
        console.log(`Технологии: ${list(analysis.providers)}`);
        console.log(`Framework / библиотеки: ${list(analysis.detectedFrameworks)}`);
        console.log(`Package manager: ${analysis.packageManager ?? "не определён"}`);
        console.log(`Runtime: ${analysis.runtime ?? "не определён"}`);
        console.log(`Версии runtime: ${list(analysis.runtimeVersions.map((item) => `${item.name} ${item.version}`))}`);
        console.log(`Этапы сборки: ${list(analysis.buildSteps)}`);
        console.log(`Скрипты: ${list(analysis.availableScripts)}`);
        console.log(`Признаки базы данных: ${list(analysis.databaseHints)}`);
        console.log(`Статический frontend: ${analysis.isStaticFrontend === null ? "не определено" : analysis.isStaticFrontend ? "возможно" : "не обнаружен"}`);
        console.log(`\nVM: ${infrastructure.vm.reason}`);
        console.log(`S3 / Object Storage: ${infrastructure.objectStorage.reason}`);
        console.log("\nЭто предварительный анализ. Проект не собирался; модель не вызывалась.\n");
      } catch (error) {
        console.error(`Ошибка: ${error instanceof Error ? error.message : "не удалось проанализировать проект."}\n`);
      }
    }
  } finally {
    terminal.close();
  }
}
