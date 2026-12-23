import { Command } from "commander";
import { printHistory } from "../ui/history.js";
import { readConversationJournal } from "../deploy/conversation-journal.js";
import { readDeploymentUsage } from "../llm/usage.js";
import { table } from "../ui/table.js";

export function registerHistoryCommands(program: Command): void {
  program.command("token-usage")
    .description("Показать расход токенов по запускам и среднее по истории")
    .option("--json", "Вывести всю историю расхода в JSON")
    .action(async (options: { json?: boolean }) => {
      const summary = await readDeploymentUsage();
      if (options.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
      if (!summary.runs.length) {
        console.log("Данных ещё нет. Статистика появится после следующего запуска деплоя.");
        return;
      }
      console.log(summary.averageTokens === null
        ? "Пока нет завершённых запусков с полной статистикой модели."
        : `В среднем ${summary.averageTokens.toLocaleString("ru-RU")} токенов за запуск с моделью (выборка: ${summary.sampleSize}).`);
      console.log(table(["Время", "Запуск", "Вход", "Выход", "Всего", "Запросы с данными"], summary.runs.slice(0, 10).map(run => {
        const tokens = (count: number) => run.measuredRequests || !run.requests ? count.toLocaleString("ru-RU") : "—";
        const status = run.status === "error" ? "Ошибка" : run.status === "deployed" ? "Деплой" : run.buildOnly ? "Сборка" : "Без публикации";
        return [new Date(run.finishedAt).toLocaleString("ru-RU"), status,
          tokens(run.inputTokens), tokens(run.outputTokens), tokens(run.totalTokens), `${run.measuredRequests}/${run.requests}`];
      })));
    });
  program.command("conversation").argument("<id>", "ID сохранённого диалога")
    .description("Показать сообщения пользователя и ответы агента")
    .action(async (id: string) => {
      const journal = await readConversationJournal(id);
      console.log(`Диалог ${journal.id} · ${journal.status}\nПроект ${journal.source}`);
      for (const message of journal.messages) console.log(`\n${message.role === "user" ? "Вы" : "Агент"}\n${message.content}`);
    });
  program.command("history")
    .argument("[project]", "Имя проекта, ключ проекта или UUID деплоя")
    .option("--json", "Вывести сохранённые сведения в JSON")
    .description("История проектов, деплоев, ссылок и журналов")
    .action((project: string | undefined, options: { json?: boolean }) => printHistory(project, options.json));
}
