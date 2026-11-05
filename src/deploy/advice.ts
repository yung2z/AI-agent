import { z } from "zod";
export const DeploymentAdviceSchema = z.strictObject({
  profile: z.enum(["small", "standard"]),
  explanation: z.string().min(1).max(700),
  missing: z.array(z.enum(["port", "start-command", "runtime-env", "public-build-env", "load"])).max(5),
  questions: z.array(z.strictObject({ topic: z.enum(["purpose", "cold-start"]), text: z.string().min(1).max(250) })).max(2).default([]),
});
export type DeploymentAdvice = z.infer<typeof DeploymentAdviceSchema>;
