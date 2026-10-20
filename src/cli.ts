import { readFileSync } from "node:fs";
import { Command } from "commander";
import { runDemo, runLlmCheck } from "./bootstrap.js";

export function createProgram(): Command {
  const metadata = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };

  const program = new Command()
    .name("deploy-agent")
    .description("Каркас AI Deployment Agent. Реальный деплой не реализован.")
    .version(metadata.version);

  program.command("demo")
    .description("Запустить LangGraph на тестовых данных без сети и API-ключа")
    .option("--verbose", "Показывать этапы графа в stderr")
    .action(async (options: { verbose?: boolean }) => {
      const result = await runDemo(options.verbose ?? false);
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "failed") process.exitCode = 1;
    });

  program.command("llm-check")
    .description("Сделать один запрос к Cloud.ru (расходует API-бюджет)")
    .action(async () => {
      console.log(JSON.stringify(await runLlmCheck(), null, 2));
    });

  program.command("plan")
    .argument("<repository>", "Путь или URL репозитория; пока не обрабатывается")
    .description("Будущая команда планирования: сейчас только заглушка")
    .action(() => {
      throw new Error("Анализ репозиториев ещё не реализован. Для проверки каркаса используйте demo.");
    });

  return program;
}
