import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { config as loadEnvironment } from "dotenv";
import type { CloudruConfig } from "../cloudru/config.js";
import { estimateDeployment, type DeploymentEstimate, type LlmCostSummary } from "../deploy/cost.js";
import type { PriceCatalog } from "../cloudru/pricing.js";
import { SANDBOX_LIMITS } from "../sandbox/types.js";
import { OwnerLlmTariffSchema } from "../llm/pricing.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";

export const DeploymentPolicySchema = z.strictObject({
  allowedProjectIds: z.array(z.uuid()).min(1).max(100),
  allowedRegistries: z.array(z.string().regex(/^[a-z0-9-]+\.cr\.cloud\.ru$/)).min(1).max(100),
  allowedProfiles: z.array(z.enum(["small", "standard"])).min(1).default(["small", "standard"]),
  maxMonthlyInfrastructureRub: z.number().int().min(1).max(1_000_000).default(1000),
  maxDiagnosticAttempts: z.number().int().min(0).max(3).default(2),
  maxJobMinutes: z.number().int().min(1).max(15).default(15),
  maxLlmRubPerJob: z.number().int().min(0).max(10000).default(10),
  llmTariff: OwnerLlmTariffSchema.optional(),
});
export type DeploymentPolicy = z.infer<typeof DeploymentPolicySchema>;
/** Owner-side config only. Never loaded from source repository, chat or model output. */
export async function loadDeploymentPolicy(config: CloudruConfig): Promise<DeploymentPolicy> {
  loadEnvironment({ quiet: true });
  if (!process.env.DEPLOY_POLICY_FILE) return DeploymentPolicySchema.parse({ allowedProjectIds: [config.projectId], allowedRegistries: [config.registry] });
  const file = process.env.DEPLOY_POLICY_FILE;
  if ((await stat(file)).size > 32_768) throw new Error("Файл политики превышает 32 КиБ.");
  return DeploymentPolicySchema.parse(JSON.parse(await readFile(file, "utf8")));
}
export async function loadExecutionLimits(): Promise<Pick<DeploymentPolicy, "maxDiagnosticAttempts" | "maxJobMinutes" | "maxLlmRubPerJob" | "llmTariff">> {
  loadEnvironment({ quiet: true });
  const file = process.env.DEPLOY_POLICY_FILE;
  if (!file) return { maxDiagnosticAttempts: 2, maxJobMinutes: 15, maxLlmRubPerJob: 10 };
  if ((await stat(file)).size > 32_768) throw new Error("Файл политики превышает 32 КиБ.");
  const policy = DeploymentPolicySchema.parse(JSON.parse(await readFile(file, "utf8")));
  return policy;
}
export function authorizeDeployment(policyInput: DeploymentPolicy, config: CloudruConfig, input: DeploymentSettings, estimate: DeploymentEstimate, catalog: PriceCatalog, llmUsage?: LlmCostSummary) {
  const policy = DeploymentPolicySchema.parse(policyInput), settings = deploymentSettings(input);
  const expected = estimateDeployment(settings, catalog, SANDBOX_LIMITS.artifactBytes, Date.parse(estimate.calculatedAt), llmUsage);
  if (JSON.stringify(estimate) !== JSON.stringify(expected)) throw new Error("Смета не соответствует доверенным тарифам и конфигурации.");
  if (llmUsage?.requests && (llmUsage.reservedKopecks === null || llmUsage.reservedKopecks > policy.maxLlmRubPerJob * 100)) throw new Error("Не подтверждён денежный лимит LLM.");
  if (!policy.allowedProjectIds.includes(config.projectId) || !policy.allowedRegistries.includes(config.registry)) throw new Error("Политика запрещает выбранный проект или реестр.");
  if (!policy.allowedProfiles.includes(settings.profile)) throw new Error("Политика запрещает выбранный профиль ресурсов.");
  if (estimate.scenarios.continuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks > policy.maxMonthlyInfrastructureRub * 100) throw new Error("План превышает месячный лимит инфраструктуры. Измените конфигурацию или политику владельца.");
  // The digest binds exact settings (including secret values without exposing them), rates and policy.
  return createHash("sha256").update(JSON.stringify({ policy, project: config.projectId, registry: config.registry, settings, estimate })).digest("hex");
}
