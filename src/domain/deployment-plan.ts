import { z } from "zod";
import { ResourceRecommendationSchema } from "./resource-recommendation.js";

// Консультационный контракт каркаса. Здесь нет исполняемых команд или конфигураций.
export const DeploymentPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  summary: z.string().min(1).max(1000),
  strategy: z.enum(["single-http-container", "single-vm-managed-postgres", "single-vm-compose", "static-object-storage", "undetermined"]),
  services: z.array(z.enum(["frontend", "backend", "worker", "postgres"])).max(4),
  resources: ResourceRecommendationSchema.nullable(),
  infrastructure: z.strictObject({
    vm: z.strictObject({
      need: z.enum(["recommended", "optional", "unknown"]),
      reason: z.string().min(1).max(500),
    }),
    objectStorage: z.strictObject({
      need: z.enum(["recommended", "optional", "unknown"]),
      reason: z.string().min(1).max(500),
    }),
  }),
  warnings: z.array(z.string().max(500)).max(10),
});

export type DeploymentPlan = z.infer<typeof DeploymentPlanSchema>;
