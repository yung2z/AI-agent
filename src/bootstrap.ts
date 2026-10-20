import { createAgentGraph } from "./agent/graph.js";
import { loadLlmConfig } from "./config.js";
import type { DeploymentPlan } from "./domain/deployment-plan.js";
import { createLlmClient } from "./llm/client.js";

export async function runDemo(verbose = false) {
  // Фикстура демонстрирует передачу данных, а не реальную оценку проекта.
  const example: DeploymentPlan = {
    schemaVersion: 1,
    summary: "Демонстрационный план. Репозиторий не анализировался.",
    strategy: "single-vm-compose",
    services: ["backend", "postgres"],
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
