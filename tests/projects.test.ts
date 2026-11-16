import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ load: vi.fn(), select: vi.fn(), confirm: vi.fn(), cleanup: vi.fn(), vmCleanup: vi.fn(), history: vi.fn(), read: vi.fn(), journal: vi.fn() }));
vi.mock("@clack/prompts", () => ({ select: mocks.select, confirm: mocks.confirm, isCancel: (value: unknown) => typeof value === "symbol" }));
vi.mock("../src/deploy/jobs.js", () => ({ loadJobs: mocks.load }));
vi.mock("../src/deploy/orchestrator.js", () => ({ cleanupDeployments: mocks.cleanup }));
vi.mock("../src/deploy/infrastructure-commands.js", () => ({ cleanupInfrastructure: mocks.vmCleanup, infrastructureStatus: vi.fn() }));
vi.mock("../src/ui/history.js", () => ({ printHistory: mocks.history }));
vi.mock("../src/deploy/conversation-journal.js", () => ({ readConversationJournal: mocks.journal }));
vi.mock("node:fs/promises", () => ({ readFile: mocks.read }));
import { showProjects, visibleProjects } from "../src/ui/projects.js";
const id = "bc69d6c5-1def-4e4c-b898-7692e4f6fead";
function entry(target = "s3") { return { directory: "fixture", job: { id, createdAt: 1, deployed: true, deploymentTarget: target, projectName: "todo", status: "completed" } } as any; }
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); });
function quiet() { vi.spyOn(console, "log").mockImplementation(() => {}); }
it("keeps published/partial resources, excluding removed and superseded deployments", () => {
  const live = entry(), removed = entry(), partial = entry();
  removed.job.deployed = false;
  partial.job.deployed = false; partial.job.createAttempted = true;
  const replaced = entry(); replaced.job.replacedBy = "new";
  expect(visibleProjects([live, removed, partial, replaced])).toEqual([live, partial]);
});
it("requires explicit confirmation and routes VM deletion to the infrastructure executor", async () => {
  quiet(); mocks.load.mockResolvedValueOnce([entry("vm")]).mockResolvedValueOnce([]);
  mocks.select.mockResolvedValueOnce(id).mockResolvedValueOnce("delete"); mocks.confirm.mockResolvedValueOnce(true);
  await showProjects();
  expect(mocks.vmCleanup).toHaveBeenCalledWith(id);
  expect(mocks.cleanup).not.toHaveBeenCalled();
});
it("preserves persistent data on ordinary deletion and does nothing on rejection", async () => {
  quiet(); mocks.load.mockResolvedValueOnce([entry()]).mockResolvedValueOnce([entry()]).mockResolvedValueOnce([]);
  mocks.select.mockResolvedValueOnce(id).mockResolvedValueOnce("delete").mockResolvedValueOnce(id).mockResolvedValueOnce("delete");
  mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await showProjects();
  expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith(id);
});
it("shows the saved brief and role-labelled conversation without reading environment files", async () => {
  quiet(); mocks.load.mockResolvedValueOnce([entry()]).mockResolvedValueOnce([]);
  mocks.select.mockResolvedValueOnce(id).mockResolvedValueOnce("info");
  mocks.read.mockResolvedValue(JSON.stringify({ summary: "На S3", conversationId: id }));
  mocks.journal.mockResolvedValue({ messages: [{ role: "user", content: "До 100 рублей" }] });
  await showProjects();
  expect(mocks.history).toHaveBeenCalledWith(id);
  expect(mocks.journal).toHaveBeenCalledWith(id);
  expect(console.log).toHaveBeenCalledWith("\nВы: До 100 рублей");
  expect(mocks.read.mock.calls.every(([file]) => String(file).endsWith("deployment-intent.json"))).toBe(true);
});
