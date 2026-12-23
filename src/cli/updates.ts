import { Command } from "commander";
import { type DeployCommandOptions } from "../ui/deploy-command.js";
import { runUpdateCommand } from "../ui/update-command.js";
import { recoverUpdate } from "../deploy/update-recovery.js";
import { resolveDeployment } from "../deploy/deployment-spec.js";
import { confirm, isCancel } from "@clack/prompts";

export function registerUpdateCommands(program: Command): void {
  program.command("update-recover").argument("<jobId>", "UUID прерванного обновления")
    .description("Восстановить предыдущую версию после прерванного обновления")
    .action(async (jobId: string) => { await recoverUpdate(jobId); console.log("Предыдущая версия восстановлена и проверена."); });
  program.command("rollback").argument("<deployment>", "URL или UUID приложения")
    .option("--yes", "Восстановить предыдущую версию и её настройки")
    .description("Вернуть предыдущую рабочую версию приложения, сохранив данные")
    .action(async (reference, options) => {
      const current = await resolveDeployment(reference);
      if (!current.job.previousJobId) throw new Error("У приложения ещё нет предыдущей версии.");
      if (!options.yes) {
        if (!process.stdin.isTTY) throw new Error("Подтвердите откат параметром --yes.");
        const choice = await confirm({ message: "Восстановить предыдущую версию и её настройки размещения? Данные БД сохраняются.", initialValue: false });
        if (isCancel(choice) || !choice) return;
      }
      await recoverUpdate(current.job.id, true);
      console.log("Предыдущая версия восстановлена и проверена.");
    });
  program.command("update")
    .option("--available-rub <rub>", "Доступный остаток Cloud.ru для этого обновления в рублях")
    .argument("<deployment>", "Ссылка приложения или UUID деплоя")
    .option("--yes", "Подтвердить обновление по показанной смете")
    .option("--budget <rub>", "Бюджет размещения, число или текст с суммой и сроком")
    .option("--budget-days <days>", "Срок бюджета в днях")
    .option("--budget-file <path>", "Текстовая смета TXT, MD или JSON")
    .option("--advanced", "Показать технические параметры")
    .option("--no-llm", "Отключить рекомендации модели")
    .option("--settings-file <file>", "Уточнённые настройки и runtime-переменные приложения")
    .option("--proxy-file <path>", "Файл с HTTP(S)-прокси для исходящих запросов приложения")
    .option("--runtime-env-file <file>", "Обновлённые runtime-переменные нескольких сервисов")
    .option("--service <name>", "Входной сервис Compose-приложения")
    .option("--port <number>", "Обновлённый внутренний порт входного сервиса")
    .description("Получить изменения из исходного репозитория и обновить приложение")
    .action((reference: string, options: DeployCommandOptions) => runUpdateCommand(reference, options));
}
