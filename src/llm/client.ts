import type { LlmConfig } from "../config.js";
import { createLlmTransport } from "./transport.js";
import { createDeploymentConsultation } from "./deployment-consultation.js";
import { createApplicationPreparation } from "./application-preparation.js";
import { createPreferenceInterpreter } from "./preferences.js";
import { createDeploymentDiagnosis } from "./deployment-diagnosis.js";
import { createPlanning } from "./planning.js";

export function createLlmClient(config: LlmConfig) {
  const { requestText, requestJson } = createLlmTransport(config);
  return {
    ...createDeploymentConsultation(requestJson),
    ...createApplicationPreparation(requestJson),
    ...createPreferenceInterpreter(requestJson),
    ...createDeploymentDiagnosis(requestJson),
    ...createPlanning(requestJson),
    async checkConnection(): Promise<{ ok: true }> {
      await requestText(
        "Это проверка соединения. Ответь одним словом: OK.",
        "Проверь соединение.",
      );
      return { ok: true };
    },
  };
}
