import { Command } from "commander";
import { hint } from "../ui/project-prompt.js";
import { buildCiArtifacts, ciWorkflow } from "../deploy/ci-artifacts.js";
import { writeFile } from "node:fs/promises";

export function registerCiCommands(program: Command): void {
  const ci = program.command("ci").description("Сборки desktop, mobile и CLI с выдачей артефактов");
  ci.command("build").argument("<repository>", "GitHub URL или локальная папка")
    .requiredOption("--artifact <path>", "Путь результата внутри образа, например /app/dist или /app/out")
    .option("--dockerfile <path>", "Существующий Dockerfile сборки")
    .option("--image <image>", "Базовый Linux-образ собственного CI-шага")
    .option("--command <command>", "Команда собственного CI-шага внутри контейнера")
    .option("--output-dir <path>", "Новый каталог для готовых файлов")
    .action(async (repository, options) => {
      console.log(JSON.stringify(await buildCiArtifacts(repository, { artifact: options.artifact,
        ...(options.outputDir ? { outputDirectory: options.outputDir } : {}), ...(options.dockerfile ? { dockerfile: options.dockerfile } : {}),
        ...(options.image ? { image: options.image } : {}), ...(options.command ? { command: options.command } : {}),
        progress: message => console.error(hint(`[ci] ${message}`)) }), null, 2));
    });
  ci.command("workflow").requiredOption("--artifact <path>", "Путь результата внутри сборочного образа")
    .option("--image <image>", "Базовый Linux-образ CI")
    .option("--command <command>", "Команда сборки внутри образа")
    .option("--agent-ref <ref>", "Опубликованная версия deployment-agent")
    .option("--agent-repository <owner/name>", "Репозиторий deployment-agent")
    .option("--application-repository <owner/name>", "Другой репозиторий собираемого приложения")
    .option("--application-ref <ref>", "Ветка, тег или коммит собираемого приложения")
    .option("--output <path>", "Сохранить workflow в новый файл")
    .action(async options => {
      const workflow = ciWorkflow(options);
      if (options.output) { await writeFile(options.output, workflow, { flag: "wx" }); console.log(`Workflow сохранён ${options.output}`); }
      else console.log(workflow);
    });
}
