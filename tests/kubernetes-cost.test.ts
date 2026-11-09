import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ project: "1ab32eaa-e397-41a4-bd24-4a118299a423", cap: 1000 }));
vi.mock("../src/cloudru/config.js", () => ({ loadCloudruConfig: () => ({ projectId: fixtures.project, registry: "example.cr.cloud.ru" }) }));
vi.mock("../src/security/deployment-policy.js", () => ({ loadDeploymentPolicy: async () => ({ allowedProjectIds: [fixtures.project], allowedRegistries: ["example.cr.cloud.ru"], maxMonthlyInfrastructureRub: fixtures.cap }) }));
vi.mock("../src/cloudru/kubernetes.js", async original => {
  const module = await original<typeof import("../src/cloudru/kubernetes.js")>();
  return { ...module, ManagedKubernetes: class { async preflight() { return {
    master: { cpu: 2, ram: 4, oversubscription: "1:3" }, worker: { cpu: 4, ram: 8, oversubscription: "1:3" },
  }; } } };
});
vi.mock("../src/cloudru/infrastructure-pricing.js", async original => {
  const module = await original<typeof import("../src/cloudru/infrastructure-pricing.js")>();
  return { ...module, fetchInfrastructureTariff: async (source: string) => ({ source, checkedAt: new Date().toISOString(), effectiveAt: "2026-01-01", version: "260101", sourceHash: "a".repeat(64),
    rates: [
      ["Зональный мастер Мастер-узел 2 vCPU/4 GB RAM с гарантированной долей vCPU 30%", "шт."],
      ["Managed Kubernetes ВМ с гарантированной долей vCPU 30% 4vCPU/8GB RAM", "шт."],
      ["Вычислительные ресурсы Evolution Виртуальный жесткий диск SSD SSD-NVMe", "ГБ"],
      ["Доступ в сеть Привязка публичного IP адреса (MK8S) Привязка публичного IP адреса", "шт."],
      ["Ресурсная единица балансировщика L4", "шт."], ["Аренда публичного IP-адреса для балансировщика", "шт."],
      ["Обработка балансировщиком L4 входящего трафика", "ГБ"], ["Обработка балансировщиком L4 исходящего трафика", "ГБ"],
    ].map(([name, unit]) => ({ name, unit, nanoRubles: "1000000000", period: "час" })) }) };
});
vi.mock("../src/cloudru/pricing.js", async original => ({ ...await original<typeof import("../src/cloudru/pricing.js")>(),
  fetchPriceCatalog: async () => ({ registryBasic: { nanoRubles: "1000000" }, registryEgress: { nanoRubles: "100000000" } }) }));
import { prepareKubernetesDeployment } from "../src/deploy/kubernetes-cost.js";

let directory: string;
let previousFile: string | undefined;
const owner = { projectId: fixtures.project, clusterServiceAccountId: fixtures.project, subnetId: fixtures.project, zoneId: fixtures.project,
  controlPlaneFlavorId: fixtures.project, workerFlavorId: fixtures.project, version: "v1.36.3", workerCount: 1, workerDiskGiB: 30, volumeGiB: 10 };
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "deploy-agent-k8s-cost-"));
  previousFile = process.env.CLOUDRU_KUBERNETES_FILE;
  process.env.CLOUDRU_KUBERNETES_FILE = path.join(directory, "owner.json");
  fixtures.cap = 1000;
});
afterEach(async () => {
  if (previousFile === undefined) delete process.env.CLOUDRU_KUBERNETES_FILE; else process.env.CLOUDRU_KUBERNETES_FILE = previousFile;
  await rm(directory, { recursive: true, force: true });
});
it("permits a bounded owner-authorized test while retaining its full monthly estimate", async () => {
  await writeFile(process.env.CLOUDRU_KUBERNETES_FILE!, JSON.stringify({ ...owner, testHours: 2, testBudgetRub: 1500 }));
  const result = await prepareKubernetesDeployment(2, 5, 1000, AbortSignal.timeout(2000));
  expect(result.planned.hours).toBe(2);
  expect(result.planned.totalKopecks).toBeLessThan(150000);
  expect(result.monthly.totalKopecks).toBeGreaterThan(100000);
});
it("blocks a permanent cluster exceeding the owner's monthly limit", async () => {
  await writeFile(process.env.CLOUDRU_KUBERNETES_FILE!, JSON.stringify(owner));
  await expect(prepareKubernetesDeployment(2, 5, 500000, AbortSignal.timeout(2000))).rejects.toThrow(/превышает бюджет/);
});
it("blocks even a short test if its approved total budget is exceeded", async () => {
  await writeFile(process.env.CLOUDRU_KUBERNETES_FILE!, JSON.stringify({ ...owner, testHours: 2, testBudgetRub: 1 }));
  await expect(prepareKubernetesDeployment(2, 5, 500000, AbortSignal.timeout(2000))).rejects.toThrow(/превышает бюджет 1/);
});
