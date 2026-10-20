import { config } from "dotenv";
import { z } from "zod";

const ConfigSchema = z.strictObject({
  baseURL: z.url().refine((url) => {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
      && !parsed.search && !parsed.hash;
  }),
  apiKey: z.string().trim().min(1),
  model: z.string().trim().min(1),
});

export type LlmConfig = z.infer<typeof ConfigSchema>;

// Чтение .env выполняется только по явному запросу к модели.
export function loadLlmConfig(): LlmConfig {
  config({ quiet: true });
  const result = ConfigSchema.safeParse({
    baseURL: process.env.LLM_BASE_URL ?? "https://foundation-models.api.cloud.ru/v1",
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL,
  });
  if (!result.success) {
    throw new Error("Укажите LLM_API_KEY, LLM_MODEL и корректный HTTPS LLM_BASE_URL в .env или окружении.");
  }
  return result.data;
}
