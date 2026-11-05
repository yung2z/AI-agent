import { DeploymentPlanSchema } from "../domain/deployment-plan.js";
import { InvalidModelJsonError, SafeModelError } from "../domain/errors.js";
import type { State, StateUpdate } from "./state.js";
import { assertSafeModelOutput, hasUnsafeControls, MAX_MODEL_INPUT_BYTES } from "../security/boundaries.js";

export interface NodeDependencies {
  requestPlan: (input: string, issues: string[]) => Promise<unknown>;
  onStep?: (step: "prepare" | "plan" | "validate") => void;
}

export function createNodes(deps: NodeDependencies) {
  return {
    prepare(state: State): StateUpdate {
      deps.onStep?.("prepare");
      if (!state.input.trim()) {
        return { status: "failed", error: "Входные данные пусты." };
      }
      if (Buffer.byteLength(state.input) > MAX_MODEL_INPUT_BYTES || hasUnsafeControls(state.input)) {
        return { status: "failed", error: "Входные данные превышают лимит или содержат управляющие символы." };
      }
      return { input: state.input.trim() };
    },

    async plan(state: State): Promise<StateUpdate> {
      deps.onStep?.("plan");
      try {
        const candidate = await deps.requestPlan(state.input, state.issues);
        assertSafeModelOutput(candidate);
        return { candidate, plan: null, attempts: state.attempts + 1 };
      } catch (error) {
        if (error instanceof InvalidModelJsonError) {
          return { candidate: null, plan: null, attempts: state.attempts + 1 };
        }
        // Не записываем в state необработанные ошибки провайдера и заголовки.
        return {
          candidate: null, plan: null, attempts: state.attempts + 1,
          status: "failed", error: error instanceof SafeModelError ? error.message : "Не удалось получить ответ планировщика.",
        };
      }
    },

    validate(state: State): StateUpdate {
      deps.onStep?.("validate");
      const result = DeploymentPlanSchema.safeParse(state.candidate);
      if (!result.success) {
        // Передаём только пути и коды ошибок, без исходных значений.
        return {
          candidate: null, plan: null,
          issues: result.error.issues.map((issue) => `${issue.path.join(".") || "plan"}: ${issue.code}`),
        };
      }
      return { candidate: null, plan: result.data, issues: [], status: "completed" };
    },
  };
}
