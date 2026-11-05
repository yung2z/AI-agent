import { config } from "dotenv";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { assertSecureTransportEnvironment } from "./security/boundaries.js";

const SecureEndpointSchema = z.url().refine((url) => {
  const parsed = new URL(url);
  return parsed.protocol === "https:" && !parsed.username && !parsed.password
    && !parsed.search && !parsed.hash;
});
const ConfigSchema = z.strictObject({
  baseURL: SecureEndpointSchema.refine((url) => {
    const parsed = new URL(url);
    return parsed.origin === "https://foundation-models.api.cloud.ru" && /^\/v1\/?$/.test(parsed.pathname);
  }),
  apiKey: z.string().trim().min(1),
  model: z.string().trim().min(1),
});

const GigaChatConfigSchema = z.strictObject({
  provider: z.literal("gigachat"),
  baseURL: SecureEndpointSchema.refine((url) => {
    const parsed = new URL(url);
    return (parsed.origin === "https://api.giga.chat" && /^\/v1\/?$/.test(parsed.pathname))
      || (parsed.origin === "https://gigachat.devices.sberbank.ru" && /^\/api\/v1\/?$/.test(parsed.pathname));
  }),
  credentials: z.string().trim().min(1),
  model: z.string().trim().min(1),
  scope: z.enum(["GIGACHAT_API_PERS", "GIGACHAT_API_B2B", "GIGACHAT_API_CORP"]),
  verifySslCerts: z.literal("true").transform((): boolean => true),
  caBundleFile: z.string().trim().min(1).optional(),
});

export type GigaChatConfig = z.infer<typeof GigaChatConfigSchema>;
export type LlmConfig = (z.infer<typeof ConfigSchema> & { provider?: "cloudru" }) | GigaChatConfig;

// Чтение .env выполняется только по явному запросу к модели.
export function loadLlmConfig(): LlmConfig {
  config({ quiet: true });
  assertSecureTransportEnvironment();
  const provider = process.env.LLM_PROVIDER ?? "cloudru";
  if (provider === "gigachat") {
    const result = GigaChatConfigSchema.safeParse({
      provider,
      baseURL: process.env.GIGACHAT_BASE_URL ?? "https://api.giga.chat/v1",
      credentials: process.env.GIGACHAT_CREDENTIALS,
      model: process.env.GIGACHAT_MODEL ?? "GigaChat-3-Ultra",
      scope: process.env.GIGACHAT_SCOPE ?? "GIGACHAT_API_PERS",
      verifySslCerts: process.env.GIGACHAT_VERIFY_SSL_CERTS ?? "true",
      caBundleFile: process.env.GIGACHAT_CA_BUNDLE_FILE ?? fileURLToPath(new URL("../certs/gigachat-ca.pem", import.meta.url)),
    });
    if (!result.success) {
      throw new Error("Укажите GIGACHAT_CREDENTIALS и проверьте GIGACHAT_MODEL, GIGACHAT_SCOPE, HTTPS GIGACHAT_BASE_URL и GIGACHAT_VERIFY_SSL_CERTS=true в .env или окружении. Отключение TLS-проверки запрещено.");
    }
    return result.data;
  }
  if (provider !== "cloudru") {
    throw new Error("LLM_PROVIDER должен быть gigachat или cloudru.");
  }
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
