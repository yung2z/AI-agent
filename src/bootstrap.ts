import { createAgentGraph } from "./agent/graph.js";
import { loadLlmConfig } from "./config.js";
import type { DeploymentPlan } from "./domain/deployment-plan.js";
import { createLlmClient } from "./llm/client.js";
import { analyzeProject, preliminaryInfrastructure, type RailpackOptions } from "./railpack.js";

export async function runDemo(verbose = false) {
  // Фикстура демонстрирует передачу данных, а не реальную оценку проекта.
  const example: DeploymentPlan = {
    schemaVersion: 1,
    summary: "Демонстрационный план. Репозиторий не анализировался.",
    strategy: "single-vm-compose",
    services: ["backend", "postgres"],
    infrastructure: {
      vm: { need: "recommended", reason: "Пример размещения приложения в контейнерах." },
      objectStorage: { need: "unknown", reason: "Потребность в хранении файлов неизвестна." },
    },
    resources: {
      cpuCores: 2, memoryGiB: 4, diskGiB: 30,
      assumptions: ["Условные числа для демонстрации; не рекомендация к покупке VM."],
      questions: ["Какова ожидаемая нагрузка и бюджет?"],
      confidence: "low",
    },
    warnings: ["Проверена только схема. Проверки безопасности и деплой не реализованы."],
  };
  const graph = createAgentGraph({
    requestPlan: async () => example,
    onStep: (step) => { if (verbose) console.error(`[graph] ${step}`); },
  });
  const result = await graph.invoke({ input: "Тестовые данные: backend и PostgreSQL." }, {
    recursionLimit: 12,
  });
  return {
    mode: "demo", dryRun: true, status: result.status,
    attempts: result.attempts, plan: result.plan, issues: result.issues, error: result.error,
  };
}

export async function runLlmCheck() {
  const config = loadLlmConfig();
  return createLlmClient(config).checkConnection();
}

export async function inspectProject(repository: string, options: RailpackOptions = {}) {
  const analysis = await analyzeProject(repository, options);
  return { mode: "inspect", analysis, infrastructure: preliminaryInfrastructure(analysis) };
}

export async function planProject(repository: string, options: RailpackOptions & { llm?: boolean; verbose?: boolean } = {}) {
  const analysis = await analyzeProject(repository, options);
  return planAnalysis(analysis, options);
}

export async function planAnalysis(analysis: Awaited<ReturnType<typeof analyzeProject>>, options: { llm?: boolean; verbose?: boolean } = {}) {
  const infrastructure = preliminaryInfrastructure(analysis);
  if (!options.llm) {
    return { mode: "plan", dryRun: true, status: "needs_information", analysis, infrastructure, plan: null,
      note: "Предварительные рекомендации без LLM. Для плана модели используйте --llm." };
  }
  const client = createLlmClient(loadLlmConfig());
  const graph = createAgentGraph({
    requestPlan: client.requestPlan,
    onStep: (step) => { if (options.verbose) console.error(`[graph] ${step}`); },
  });
  const result = await graph.invoke({ input: JSON.stringify({ analysis, preliminaryInfrastructure: infrastructure }) }, { recursionLimit: 12 });
  return {
    mode: "plan", dryRun: true, status: result.status, analysis, infrastructure,
    plan: result.plan, attempts: result.attempts, issues: result.issues, error: result.error,
    note: "Проверена только структура предложения модели; безопасность и работоспособность не подтверждены.",
  };
}
