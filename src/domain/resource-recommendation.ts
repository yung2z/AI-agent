import { z } from "zod";

// Предварительная оценка, не существующий флейвор и не гарантия производительности.
export const ResourceRecommendationSchema = z.strictObject({
  cpuCores: z.number().int().positive().max(256),
  memoryGiB: z.number().positive().max(4096),
  diskGiB: z.number().int().positive().max(16384),
  assumptions: z.array(z.string().max(500)).min(1).max(10),
  questions: z.array(z.string().max(500)).max(10),
  confidence: z.enum(["low", "medium", "high"]),
});

export type ResourceRecommendation = z.infer<typeof ResourceRecommendationSchema>;
