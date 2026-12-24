import { Command, Option } from "commander";
import { runDeploymentCommand, type DeployCommandOptions } from "../ui/deploy-command.js";
import { promptProject } from "../ui/project-prompt.js";

export function registerDeployCommands(program: Command): void {
  program.command("deploy")
    .addOption(new Option("--target <target>", "Исполнитель разработчика").hideHelp())
    .option("--compose-file <file>", "Compose-файл приложения")
    .option("--service <name>", "Сервис, который должен открыть сайт")
    .option("--runtime-env-file <file>", "JSON с runtime-переменными по именам сервисов")
    .option("--resume <jobId>", "Продолжить облачное Kubernetes-задание с тем же снимком проекта")
    .option("--advanced", "Показать порты, команды, ресурсы и подробную диагностику")
    .option("--budget <rub>", "Бюджет размещения. Число за месяц или текст с суммой и сроком")
    .option("--budget-days <days>", "Срок бюджета в днях для числового --budget")
    .option("--budget-file <path>", "Текстовая смета TXT, MD или JSON")
    .option("--available-rub <rub>", "Доступный остаток Cloud.ru для этого запуска в рублях")
    .argument("[repository]", "Локальная папка или публичный GitHub URL")
    .option("--entrypoint <file>", "Относительный путь к JS-файлу запуска")
    .option("--health-path <path>", "HTTP-путь проверки приложения, по умолчанию /")
    .option("--build-only", "Собрать и проверить локально без обращения к Cloud.ru")
    .option("--yes", "Подтвердить запуск по плану, включая платные ресурсы при облачном размещении")
    .option("--no-llm", "Не запрашивать рекомендации LLM в интерактивном диалоге")
    .option("--port <number>", "HTTP-порт приложения (по умолчанию 8080)")
    .option("--profile <name>", "Начальный профиль ресурсов: small или standard")
    .option("--start-command <command>", "Команда запуска, если Railpack не определил её")
    .option("--test-command <command>", "Команда тестов проекта внутри изолированной сборки")
    .option("--app-directory <path>", "Каталог приложения внутри репозитория, по умолчанию .")
    .option("--settings-file <path>", "JSON с port, profile, env, secretRefs (Container Apps) и публичными buildEnv. Храните вне Git")
    .option("--kind <type>", "Тип приложения: frontend, backend или auto")
    .option("--static-directory <path>", "Каталог статики для frontend, по умолчанию dist")
    .option("--hosting <type>", "Размещение статического frontend: s3 или container")
    .option("--bot-mode <mode>", "Telegram-бот: webhook или polling")
    .option("--bot-token-file <path>", "Файл с токеном BotFather для runtime-переменной бота")
    .option("--proxy-file <path>", "Файл с HTTP(S)-прокси для исходящих запросов приложения")
    .option("--keep-warm", "Держать 1 экземпляр постоянно; оплачивается и без запросов")
    .option("--json", "Печатать итоговый результат в JSON")
    .description("Собрать проект и получить ссылку на приложение")
    .action(async (repository: string | undefined, options: DeployCommandOptions) => {
      const source = repository ?? await promptProject(); if (!source) return;
      await runDeploymentCommand(source, options);
    });
}
