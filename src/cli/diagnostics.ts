import { Command } from "commander";
import { loadCloudruConfig } from "../cloudru/config.js";
import { resolveDeployment, loadDeploymentSpec } from "../deploy/deployment-spec.js";
import { TelegramBot } from "../cloudru/telegram.js";
import { redactDiagnosticLog } from "../deploy/diagnostics.js";
import { CloudruPublisher } from "../cloudru/deploy.js";

export function registerDiagnosticCommands(program: Command): void {
  program.command("logs").argument("<deployment>", "Ссылка приложения или UUID деплоя Container Apps")
    .description("Показать последние облачные логи приложения")
    .action(async reference => {
      const deployment = await resolveDeployment(reference);
      if (!deployment.job.service) throw new Error("Для этого типа размещения используйте history с ID задания.");
      const spec = await loadDeploymentSpec(deployment.directory, deployment.job);
      const publisher = new CloudruPublisher(loadCloudruConfig());
      const logs = await publisher.logs(deployment.job.service, deployment.job.serviceOwnerId ?? deployment.job.id, AbortSignal.timeout(30000));
      console.log(JSON.stringify(logs.map(line => ({ ...line, message: redactDiagnosticLog(line.message, spec.settings) })), null, 2));
    });
  program.command("bot-status").argument("<deployment>", "Ссылка приложения или UUID Telegram-деплоя")
    .description("Проверить режим Telegram, очередь webhook и ошибку доставки")
    .action(async reference => {
      const deployment = await resolveDeployment(reference);
      const spec = await loadDeploymentSpec(deployment.directory, deployment.job);
      const bot = spec.settings.bot;
      if (!bot) throw new Error("В сохранённом плане этого приложения Telegram-бот не настроен.");
      const client = new TelegramBot(spec.settings.env[bot.tokenVariable] ?? "");
      const info = await client.webhookInfo(AbortSignal.timeout(20000));
      console.log(JSON.stringify({ jobId: deployment.job.id, botUrl: deployment.job.botUrl, mode: bot.mode,
        configurationMatches: bot.mode === "polling" ? info.url === "" : info.url === deployment.job.url + bot.webhookPath,
        webhookUrl: info.url || null, pendingUpdates: info.pending_update_count,
        deliveryError: info.url && info.last_error_message ? redactDiagnosticLog(info.last_error_message, spec.settings) : null,
        check: "Отправьте боту тестовое сообщение и проверьте ответ." }, null, 2));
    });
}
