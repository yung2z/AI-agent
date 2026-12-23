import { confirm, isCancel, password, select, text } from "@clack/prompts";
import { loadLlmConfig } from "../config.js";
import { createLlmClient } from "../llm/client.js";
import { conversationAnswer } from "../deploy/conversation.js";
import type { ComposeLocalOptions } from "../deploy/compose-local.js";
import type { DeployCommandOptions } from "./deploy-command.js";
import { explainComposeConfiguration } from "./diagnose-dialog.js";
import { hint } from "./project-prompt.js";
import { rubles, table } from "./table.js";
import { trackProgress } from "../sandbox/progress.js";

export function composeCallbacks(options: DeployCommandOptions, interactive: boolean, updating = false,
  checkFunds?: (required: number, hours: number) => Promise<void>): ComposeLocalOptions {
  let planner: ReturnType<typeof createLlmClient> | undefined;
  return {
    ...(options.llm !== false ? { prepareApplication: async evidence => {
      console.error(hint("Агент изучает состав приложения и готовит конфигурацию размещения…"));
      planner ??= createLlmClient(loadLlmConfig());
      return trackProgress("Анализируем конфигурацию приложения", () => planner!.prepareApplication({ ...evidence,
        answers: [...evidence.answers, ...(options.intentSummary ? [`Согласованные пожелания по размещению: ${options.intentSummary}`] : [])] }),
        update => { if (update.elapsedSeconds) console.error(hint(`${update.message} · ${update.elapsedSeconds} с`)); });
    } } : {}),
    ...(interactive ? { askPreparation: async questions => {
      const answers: string[] = [];
      for (const question of questions) {
        const value = await text({ message: question, output: process.stderr });
        if (isCancel(value)) throw new Error("Подготовка плана отменена.");
        answers.push(conversationAnswer(value, 2000));
      }
      return answers;
    } } : {}),
    ...(interactive ? { requestEnvironment: async (required: { service: string; variables: string[] }[]) => {
      console.error(hint("Нужны настройки приложения. Значения вводятся скрыто и передаются контейнерам отдельно от запросов к модели."));
      const values: Record<string, Record<string, string>> = {};
      for (const item of required) {
        values[item.service] = {};
        for (const variable of item.variables) {
          const value = await password({ message: `${item.service} · ${variable}`, validate: input => input ? undefined : "Введите значение." });
          if (isCancel(value)) return undefined;
          values[item.service]![variable] = value;
        }
      }
      return values;
    } } : {}),
    selectService: async services => {
      if (!interactive || !services.length) return undefined;
      const choice = await select({ message: "Какой сервис открывает сайт?", options: services.map(({ name }) => ({ value: name, label: name })) });
      return isCancel(choice) ? undefined : choice;
    },
    onProgress: message => console.error(hint(`[deploy] ${message}`)),
    ...(interactive && options.llm !== false ? { onConfigurationError: explainComposeConfiguration } : {}),
    approve: async review => {
      for (const note of review.notes ?? []) console.error(hint(note));
      console.error(table(["Компонент", "Назначение"], review.services.map(name => [name, name === review.entryService ? "Вход в приложение" : "Внутренний сервис"])));
      if (options.yes || options.buildOnly) return true;
      if (!interactive) throw new Error("Для запуска передайте --yes.");
      const choice = await confirm({ message: "Собрать и запустить приложение по этому плану?", initialValue: true });
      return !isCancel(choice) && choice;
    },
    approveInfrastructure: async preparation => {
      if (!preparation.owner.existingClusterId) console.error(hint("Создание кластера может занять около часа, подготовка рабочих узлов — ещё до 30 минут. CLI будет показывать статус и продолжит деплой автоматически."));
      console.error(table(["Расчёт", "Стоимость"], [
        [`Запуск на ${preparation.planned.hours} ч`, rubles(preparation.planned.totalKopecks)],
        ["Круглосуточная работа за 730 ч", rubles(preparation.monthly.totalKopecks)],
      ]));
      for (const assumption of preparation.assumptions) console.error(hint(assumption));
      if (!checkFunds) throw new Error("Для платного Kubernetes требуется проверка остатка Cloud.ru.");
      await checkFunds(preparation.planned.totalKopecks, preparation.planned.hours);
      if (preparation.owner.testHours) console.error(hint(`Короткая проверка на ${preparation.planned.hours} ч. Ресурсы удаляются через deploy-cleanup.`));
      if (options.yes) return true;
      if (!interactive) throw new Error("Для платного плана передайте --yes.");
      const choice = await confirm({ message: updating || preparation.owner.existingClusterId ? "Развернуть приложение в существующем кластере по этой смете?" : "Создать кластер и развернуть приложение по этой смете?", initialValue: false });
      return !isCancel(choice) && choice;
    },
  };
}
