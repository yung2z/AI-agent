import { z } from "zod";
import { ResourceRecommendationSchema } from "./resource-recommendation.js";

// Консультационный контракт каркаса. Здесь нет исполняемых команд или конфигураций.
export const DeploymentPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  summary: z.string().min(1).max(1000),
  strategy: z.literal("single-vm-compose"),
  services: z.array(z.enum(["frontend", "backend", "worker", "postgres"])).min(1).max(4),
  resources: ResourceRecommendationSchema,
  warnings: z.array(z.string().max(500)).max(10),
});

export type DeploymentPlan = z.infer<typeof DeploymentPlanSchema>;
