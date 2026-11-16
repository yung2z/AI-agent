import { isCancel, text } from "@clack/prompts";
import { inspectDeploymentSource } from "../deploy/deployment-inspection.js";
import { intentPlacementIssue, negotiateDeployment } from "../deploy/deployment-intent.js";
import { deploymentSettings } from "../deploy/settings.js";
import { conversationAnswer } from "../deploy/conversation.js";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { loadExecutionLimits } from "../security/deployment-policy.js";
import { withLlmBudget } from "../llm/budget.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { budgetPeriod } from "../deploy/user-budget.js";
import { table, rubles } from "./table.js";
import { hint } from "./project-prompt.js";
import type { DeployCommandOptions } from "./deploy-command.js";
import { resolveDeploymentBudget } from "./conversation.js";
import { trackProgress } from "../sandbox/progress.js";
import { loadInfrastructureConfig } from "../cloudru/infrastructure-preflight.js";
import { deploymentExecutor } from "../deploy/executor.js";
import { createConversationJournal } from "../deploy/conversation-journal.js";

export async function discussDeployment(source: string, options: DeployCommandOptions): Promise<DeployCommandOptions> {
  const client = createLlmClient(loadLlmConfig());
  const journal = await createConversationJournal(source);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]);
  try {
    if (options.initialRequest) await journal.record([{ role: "user", content: options.initialRequest }], null);
    const local = !options.target && deploymentExecutor() === "local";
    const inspection = await inspectDeploymentSource(source, options, signal, message => console.error(hint(`[анализ] ${message}`)));
    const ask = async (message: string) => {
      const optional = message.includes("Enter");
      const reply = await text({ message, placeholder: optional ? "Задайте вопрос, опишите изменения или нажмите Enter" : "Ответьте, задайте вопрос или предложите другой вариант", output: process.stderr, signal,
        validate: value => {
          if (!value?.trim()) return optional ? undefined : "Нужно уточнить этот параметр, чтобы продолжить.";
          try { conversationAnswer(value, 4000); } catch (error) { return error instanceof Error ? error.message : "Уточните требования."; }
        } });
      if (isCancel(reply)) throw new DeploymentCancelledError("Обсуждение отменено.");
      return reply;
    };
    const request = options.initialRequest ?? await ask("Что хотите сделать с этим проектом? Можно описать пожелания или нажать Enter.");
    const initial = [request, ...(options.target ? [`Предпочтение из команды: ${options.target}.`] : []),
      ...(options.hosting ? [`Предпочтение для статики из команды: ${options.hosting}.`] : [])].filter(Boolean).join("\n");
    const savedBudget = await resolveDeploymentBudget(options, false, options.savedSettings?.budget);
    const settings = deploymentSettings({ ...options.savedSettings,
      ...(savedBudget ? { budget: savedBudget } : {}), ...(options.port ? { port: Number(options.port) } : {}),
      ...(options.kind ? { kind: options.kind } : {}), ...(options.healthPath ? { healthPath: options.healthPath } : {}),
      ...(options.appDirectory ? { appDirectory: options.appDirectory } : {}), ...(options.keepWarm ? { keepWarm: true } : {}) });
    const limits = await loadExecutionLimits();
    let lastPlan = "";
    const decision = await withLlmBudget({ maxRequests: 20, requests: 0, inputBytes: 0, maxKopecks: limits.maxLlmRubPerJob * 100,
      signal, ...(limits.llmTariff ? { ownerTariff: limits.llmTariff } : {}) }, () => negotiateDeployment(inspection.evidence, initial, settings, {
      propose: (evidence, messages, current, agreed) => trackProgress("Агент подбирает вариант размещения", () => client.proposeDeploymentIntent(evidence, messages, current, agreed),
        ({ message, elapsedSeconds }) => { if (elapsedSeconds) console.error(hint(`${message} · ${elapsedSeconds} с`)); }), ask,
      record: journal.record,
      present: (proposal, current) => {
        const key = JSON.stringify({ ...proposal, explanation: null, question: null, answer: null });
        const planChanged = key !== lastPlan;
        lastPlan = key;
        const incompatible = intentPlacementIssue(proposal, inspection.evidence);
        console.error(`\n${incompatible ?? proposal.answer ?? proposal.explanation}`);
        const names = { s3: "S3 — статические файлы", "container-apps": "Container Apps", vm: "Виртуальная машина", "managed-kubernetes": "Managed Kubernetes" };
        if (proposal.target && planChanged) console.error(table(["Параметр", "Предложение"], [
          ["Размещение", proposal.target ? names[proposal.target] : "Уточняется"],
          ["Ваш лимит", current.budget ? `${rubles(current.budget.amountRub * 100)} на ${budgetPeriod(current.budget.periodHours)}` : proposal.budgetDraft?.amountRub ? `${rubles(proposal.budgetDraft.amountRub * 100)}, срок уточняется` : "Уточняется"],
          ...(proposal.port !== null && proposal.target !== "s3" ? [["HTTP-порт", String(proposal.port)]] : []),
        ]));
        if (planChanged) console.error(hint("Достаточность бюджета проверим по смете после сборки."));
      },
    }, signal));
    if (decision.target === "vm" && !local) await loadInfrastructureConfig();
    console.error(hint(local ? "План согласован. Выполним локальную проверку приложения в режиме владельца платформы." : "План согласован. После проверки сборки покажем смету и запросим подтверждение публикации."));
    const { budget, budgetDays, budgetFile, ...executionOptions } = options;
    await journal.finish("accepted");
    return { ...executionOptions, guided: true, conversationId: journal.id, intentSummary: decision.summary, expectedSnapshotHash: inspection.snapshotHash, savedSettings: decision.settings,
      target: local ? inspection.evidence.compose ? "local-compose" : "local-http" : decision.target === "managed-kubernetes" ? "managed-kubernetes" : decision.target === "vm" ? "vm" : "cloudru",
      hosting: decision.settings.staticHosting, kind: decision.settings.kind,
      ...(!inspection.evidence.compose || decision.portProvided ? { port: String(decision.settings.port) } : {}),
      healthPath: decision.settings.healthPath, staticDirectory: decision.settings.staticDirectory,
      ...(decision.settings.bot ? { botMode: decision.settings.bot.mode } : {}) };
  } catch (error) {
    await journal.finish(error instanceof DeploymentCancelledError || signal.aborted ? "cancelled" : "failed");
    throw error;
  } finally {
    console.error(hint(`Диалог сохранён. npm run dev -- conversation ${journal.id}`));
    process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
  }
}
