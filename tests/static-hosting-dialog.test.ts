import { afterEach, expect, it, vi } from "vitest";
const prompts = vi.hoisted(() => ({ select: vi.fn(), text: vi.fn() }));
vi.mock("@clack/prompts", () => ({ ...prompts, isCancel: (value: unknown) => typeof value === "symbol" }));
vi.mock("../src/cloudru/infrastructure-pricing.js", () => ({ fetchInfrastructureTariff: async () => ({}),
  INFRASTRUCTURE_PRICE_SOURCES: { objectStorage: "https://cloud.ru/example" } }));
vi.mock("../src/cloudru/pricing.js", () => ({ fetchPriceCatalog: async () => ({}) }));
vi.mock("../src/deploy/static-cost.js", () => ({ estimateStaticSite: () => ({ periodKopecks: 1 }) }));
vi.mock("../src/deploy/cost.js", () => ({ estimateDeployment: () => ({ periodHours: 24, scenarios: { continuous: { totalKopecks: 100 } } }) }));
import { chooseStaticHosting } from "../src/ui/static-hosting-dialog.js";
import { deploymentSettings } from "../src/deploy/settings.js";

afterEach(() => vi.resetAllMocks());

it("uses the traffic and request estimates supplied when the user selects S3", async () => {
  prompts.select.mockResolvedValue("s3");
  prompts.text.mockResolvedValueOnce("0,1").mockResolvedValueOnce("1000");
  const settings = deploymentSettings({ kind: "frontend" });
  await chooseStaticHosting(settings, AbortSignal.timeout(1000));
  expect(settings).toMatchObject({ staticHosting: "s3", staticTrafficGb: 0.1, staticRequests: 1000 });
});

it("completes the container choice without asking for S3 usage", async () => {
  prompts.select.mockResolvedValue("container");
  const settings = deploymentSettings({ kind: "frontend" });
  await chooseStaticHosting(settings, AbortSignal.timeout(1000));
  expect(settings.staticHosting).toBe("container");
  expect(prompts.text).not.toHaveBeenCalled();
});
it("retains usage estimates after comparing prices and selecting S3", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    prompts.select.mockResolvedValueOnce("compare").mockResolvedValueOnce("s3");
    prompts.text.mockResolvedValueOnce("1").mockResolvedValueOnce("1000");
    const settings = deploymentSettings({ kind: "frontend" });
    await chooseStaticHosting(settings, AbortSignal.timeout(1000));
    expect(settings).toMatchObject({ staticHosting: "s3", staticTrafficGb: 1, staticRequests: 1000 });
    expect(prompts.text).toHaveBeenCalledTimes(2);
  } finally { log.mockRestore(); }
});
