import { afterEach, expect, it, vi } from "vitest";
import { deploymentSettings } from "../src/deploy/settings.js";

const mocks = vi.hoisted(() => ({ discuss: vi.fn(), deploy: vi.fn(), compose: vi.fn() }));
vi.mock("../src/ui/deployment-intent-dialog.js", () => ({ discussDeployment: mocks.discuss }));
vi.mock("../src/deploy/orchestrator.js", () => ({ deployProject: mocks.deploy }));
vi.mock("../src/deploy/compose-local.js", () => ({ deployLocalCompose: mocks.compose }));
import { runDeploymentCommand } from "../src/ui/deploy-command.js";

const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const outputTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
afterEach(() => {
  if (inputTTY) Object.defineProperty(process.stdin, "isTTY", inputTTY); else Reflect.deleteProperty(process.stdin, "isTTY");
  if (outputTTY) Object.defineProperty(process.stderr, "isTTY", outputTTY); else Reflect.deleteProperty(process.stderr, "isTTY");
  vi.restoreAllMocks(); vi.resetAllMocks();
});
function terminal() {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}

it("uses the conversation on the normal interactive entry point and forwards VM preferences", async () => {
  terminal();
  mocks.discuss.mockResolvedValue({ guided: true, target: "vm", expectedSnapshotHash: "snapshot", intentSummary: "VM без базы",
    savedSettings: deploymentSettings({ compute: "vm", port: 9090, budget: { amountRub: 1000, periodHours: 408 } }) });
  mocks.deploy.mockResolvedValue({ mode: "build", jobId: "fixture" });
  await runDeploymentCommand("https://github.com/owner/app");
  expect(mocks.discuss).toHaveBeenCalledOnce();
  expect(mocks.deploy.mock.calls[0]![1]).toMatchObject({ expectedSnapshotHash: "snapshot", intentSummary: "VM без базы",
    settings: { compute: "vm", port: 9090, budget: { amountRub: 1000, periodHours: 408 } } });
});

it("passes the agreed Kubernetes budget and port through the same CLI entry point", async () => {
  terminal();
  mocks.discuss.mockResolvedValue({ guided: true, target: "managed-kubernetes", port: "9090", expectedSnapshotHash: "snapshot",
    savedSettings: deploymentSettings({ budget: { amountRub: 1500, periodHours: 2 } }) });
  mocks.compose.mockResolvedValue({ status: "cancelled", jobId: "fixture" });
  await runDeploymentCommand("https://github.com/owner/app");
  expect(mocks.compose.mock.calls[0]![1]).toMatchObject({ managedKubernetes: true, port: 9090, expectedSnapshotHash: "snapshot", budget: { amountRub: 1500, periodHours: 2 } });
  expect(mocks.deploy).not.toHaveBeenCalled();
});

it("keeps unattended deployments free of interactive conversation", async () => {
  terminal();
  mocks.deploy.mockResolvedValue({ mode: "build", jobId: "fixture" });
  await runDeploymentCommand("https://github.com/owner/app", { target: "cloudru", yes: true,
    savedSettings: deploymentSettings({ budget: { amountRub: 1000, periodHours: 744 } }) });
  expect(mocks.discuss).not.toHaveBeenCalled();
  expect(mocks.deploy).toHaveBeenCalledOnce();
});
