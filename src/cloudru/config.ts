import { config } from "dotenv";
import { z } from "zod";
import { assertSecureTransportEnvironment } from "../security/boundaries.js";

const CloudruConfigSchema = z.object({
  keyId: z.string().trim().min(1),
  keySecret: z.string().trim().min(1),
  projectId: z.uuid(),
  registry: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cr\.cloud\.ru$/),
});

export type CloudruConfig = z.infer<typeof CloudruConfigSchema>;

export function loadCloudruConfig(): CloudruConfig {
  config({ quiet: true });
  assertSecureTransportEnvironment();
  const result = CloudruConfigSchema.safeParse({
    keyId: process.env.CLOUDRU_KEY_ID,
    keySecret: process.env.CLOUDRU_KEY_SECRET,
    projectId: process.env.CLOUDRU_PROJECT_ID,
    registry: process.env.CLOUDRU_REGISTRY,
  });
  if (!result.success) {
    throw new Error("Заполните CLOUDRU_KEY_ID, CLOUDRU_KEY_SECRET, CLOUDRU_PROJECT_ID (UUID) и CLOUDRU_REGISTRY (имя.cr.cloud.ru без https:// и пути) в .env.");
  }
  return result.data;
}
