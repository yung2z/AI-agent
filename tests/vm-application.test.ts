import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { deploymentSettings } from "../src/deploy/settings.js";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), provision: vi.fn(), start: vi.fn(), database: vi.fn() }));
const owner = { projectId: "project", maxMonthlyRub: 10000, vm: { subnetId: "subnet", availabilityZoneId: "zone", flavorId: "flavor", imageId: "image",
  diskTypeId: "disk", diskGiB: 10, securityGroupIds: [], cpu: 1, memoryGiB: 2 } };
vi.mock("../src/cloudru/infrastructure-preflight.js", () => ({ loadInfrastructureConfig: async () => owner, verifyInfrastructure: mocks.verify }));
vi.mock("../src/cloudru/infrastructure-pricing.js", () => ({ fetchInfrastructureTariffs: async () => ({ compute: {}, postgres: {} }) }));
vi.mock("../src/cloudru/pricing.js", () => ({ chargeKopecks: () => 0, fetchPriceCatalog: async () => ({ registryPremium: {}, registryEgress: {} }) }));
vi.mock("../src/deploy/infrastructure-cost.js", () => ({ estimateInfrastructure: () => ({ totalKopecks: 100, tariffDigest: "digest", lines: [], assumptions: [] }) }));
vi.mock("../src/security/deployment-policy.js", () => ({ loadDeploymentPolicy: async () => ({ allowedProjectIds: ["project"], allowedRegistries: ["test.cr.cloud.ru"], maxMonthlyInfrastructureRub: 10000 }) }));
vi.mock("../src/cloudru/vm-bootstrap.js", () => ({ prepareVmIdentity: async () => ({ clientPublicKey: "public", hostPublicKey: "host-public", cloudInit: "init", identityFile: "identity" }),
  pinVmHost: async () => "known-hosts", loadManagedDatabasePassword: vi.fn() }));
vi.mock("../src/cloudru/vm-runtime.js", () => ({ vmBootstrapReady: async () => true, startVmRuntime: mocks.start }));
vi.mock("../src/cloudru/postgres.js", () => ({ CloudruPostgres: mocks.database }));
vi.mock("../src/deploy/infrastructure-provision.js", () => ({ provisionInfrastructure: mocks.provision }));
vi.mock("../src/deploy/health.js", () => ({ healthyVm: async () => true, isPublicAddress: () => true }));
import { deployManagedApplication } from "../src/deploy/managed-deployment.js";

it("provisions and starts the application on VM without PostgreSQL resources or credentials", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-vm-application-"));
  try {
    mocks.provision.mockResolvedValue({ vm: { id: "vm", disks: [{ id: "disk" }], interfaces: [{ floating_ip: { id: "ip", ip_address: "8.8.8.8" } }] }, journal: { stage: vi.fn() } });
    const approve = vi.fn().mockResolvedValue(true);
    const publish = vi.fn().mockResolvedValue("image-digest");
    const result = await deployManagedApplication({ jobId: "fixture", directory,
      config: { keyId: "id", keySecret: "secret", projectId: "project", registry: "test.cr.cloud.ru" },
      settings: deploymentSettings({ compute: "vm", budget: { amountRub: 1000, periodHours: 24 } }),
      image: "local:image", snapshotHash: "snapshot", signal: AbortSignal.timeout(3000), approve, publish });
    expect(result).toMatchObject({ status: "completed", vmId: "vm", url: "https://8.8.8.8.sslip.io" });
    expect(approve.mock.calls[0]![0].databaseMode).toBe("none");
    expect(mocks.verify.mock.calls[0]![2]).toBe(false);
    expect(mocks.provision.mock.calls[0]![0].postgres).toBeUndefined();
    expect(mocks.database).not.toHaveBeenCalled();
    expect(mocks.start.mock.calls[0]![4].database).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(directory, "infrastructure-review.json"), "utf8")).databaseMode).toBe("none");
  } finally {
    if (path.dirname(directory) !== tmpdir() || !path.basename(directory).startsWith("agent-vm-application-")) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
