import { Command } from "commander";
import { watchDeployment } from "../deploy/watch.js";

export function registerWatchCommands(program: Command): void {
  program.command("watch").argument("<deployment>", "URL или UUID размещённого приложения")
    .option("--auto-update", "Автоматически обновлять новые коммиты с сохранённым бюджетом")
    .option("--rollback-on-failure", "Возвращать предыдущую версию после повторных ошибок доступности")
    .option("--interval <seconds>", "Период проверки, от 15 секунд", "60")
    .option("--alert-webhook <url>", "HTTPS webhook для уведомлений")
    .option("--once", "Выполнить одну проверку и завершиться")
    .description("Наблюдать за приложением и сохранять уведомления об ошибках")
    .action(async (reference, options) => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop); process.once("SIGTERM", stop);
      try { await watchDeployment(reference, { autoUpdate: options.autoUpdate, rollbackOnFailure: options.rollbackOnFailure,
        intervalSeconds: Number(options.interval), once: options.once, alertWebhook: options.alertWebhook, signal: controller.signal }); }
      catch (error) { if (!controller.signal.aborted) throw error; }
      finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
    });
}
