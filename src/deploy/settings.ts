import { z } from "zod";

export const RESOURCE_PROFILES = {
  small: { cpu: "0.2", memory: "512Mi", minInstances: 0, maxInstances: 1 },
  standard: { cpu: "1", memory: "2Gi", minInstances: 0, maxInstances: 1 },
} as const;
const environment = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.string().max(8192));
const runtimeName = z.enum(["node", "python", "ruby", "go", "php", "java", "bun", "deno", "rust", "elixir", "gleam"]);
export const DeploymentSettingsSchema = z.strictObject({
  kind: z.enum(["auto", "frontend", "backend"]).default("auto"),
  staticDirectory: z.string().regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/).max(100).default("dist"),
  keepWarm: z.boolean().default(false),
  purpose: z.enum(["test", "production"]).default("test"),
  port: z.number().int().min(1025).max(65535).default(8080),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).max(200).refine((value) => !value.startsWith("//")).default("/"),
  profile: z.enum(["small", "standard"]).default("small"),
  expectedRps: z.number().int().min(0).max(1_000_000).nullable().default(null),
  startCommand: z.string().trim().min(1).max(300).optional(),
  testCommand: z.string().trim().min(1).max(300).optional(),
  appDirectory: z.string().regex(/^(?:\.|[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)$/).max(200).default("."),
  env: environment.default({}),
  buildEnv: environment.default({}),
  runtimeVersions: z.partialRecord(runtimeName, z.string().regex(/^\d{1,2}(?:\.\d{1,3}){0,2}$/).max(16)).default({}),
  database: z.strictObject({ mode: z.enum(["existing", "managed"]),
    connectionVariable: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).default("DATABASE_URL"),
    migrationCommand: z.string().trim().min(1).max(300).optional(),
  }).optional(),
});
export type DeploymentSettings = z.infer<typeof DeploymentSettingsSchema>;
export function deploymentSettings(input: unknown = {}): DeploymentSettings {
  const settings = DeploymentSettingsSchema.parse(input);
  if (Object.keys(settings.env).length + Object.keys(settings.buildEnv).length + Object.keys(settings.runtimeVersions).length > 40) throw new Error("Не более 40 переменных приложения.");
  for (const name of [...Object.keys(settings.env), ...Object.keys(settings.buildEnv), ...(settings.database ? [settings.database.connectionVariable] : [])]) {
    if (/^(?:CLOUDRU_|GIGACHAT_|LLM_|DOCKER_|BUILDKIT_|RAILPACK_|MISE_|NPM_CONFIG_|DEPLOY_POLICY_FILE$|NODE_OPTIONS$|LD_|PATH$|HOME$|PORT$|NODE_ENV$)/i.test(name)) throw new Error("Зарезервированная переменная приложения.");
  }
  if (Object.values(settings.env).some((value) => /[\r\n\x00]/.test(value))) throw new Error("Runtime-переменные должны быть однострочными.");
  for (const name of Object.keys(settings.buildEnv)) {
    if (/SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL/i.test(name)) throw new Error("Сборке разрешены только явно заданные публичные переменные без секретов.");
  }
  if ([settings.startCommand, settings.testCommand, settings.database?.migrationCommand].some((command) => command && /[\x00-\x1f\x7f]/.test(command))) throw new Error("Недопустимая команда приложения.");
  if (settings.database && Object.hasOwn(settings.buildEnv, settings.database.connectionVariable)) throw new Error("Подключение БД нельзя передавать в сборку.");
  return settings;
}
