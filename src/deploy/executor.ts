import { config } from "dotenv";
import { z } from "zod";

/** Deployment execution is controlled by the operator, never by repository contents or model output. */
export function deploymentExecutor(): "cloudru" | "local" {
  config({ quiet: true });
  const result = z.enum(["cloudru", "local"]).safeParse(process.env.DEPLOY_AGENT_EXECUTOR ?? "cloudru");
  if (!result.success) throw new Error("В настройках разработчика DEPLOY_AGENT_EXECUTOR должно быть cloudru или local.");
  return result.data;
}
