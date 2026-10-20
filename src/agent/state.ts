import { StateSchema } from "@langchain/langgraph";
import { z } from "zod";
import { DeploymentPlanSchema } from "../domain/deployment-plan.js";

export const AgentState = new StateSchema({
  input: z.string(),
  candidate: z.unknown().default(null),
  plan: DeploymentPlanSchema.nullable().default(null),
  attempts: z.number().int().nonnegative().default(0),
  issues: z.array(z.string()).default(() => []),
  status: z.enum(["pending", "completed", "failed"]).default("pending"),
  error: z.string().nullable().default(null),
});

export type State = typeof AgentState.State;
export type StateUpdate = typeof AgentState.Update;
