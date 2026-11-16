import { afterEach, expect, it, vi } from "vitest";
import { DeploymentCancelledError } from "../src/domain/errors.js";

const mocks = vi.hoisted(() => ({ prompt: vi.fn(), deploy: vi.fn(), projects: vi.fn() }));
vi.mock("../src/ui/projects.js", () => ({ showProjects: mocks.projects }));
vi.mock("../src/ui/project-prompt.js", () => ({ hint: (text: string) => text, promptDeploymentRequest: mocks.prompt }));
vi.mock("../src/ui/deploy-command.js", () => ({ runDeploymentCommand: mocks.deploy }));
vi.mock("../src/ui/update-command.js", () => ({ runUpdateCommand: vi.fn() }));
vi.mock("../src/deploy/jobs.js", () => ({ loadJobs: async () => [] }));
import { runInteractive } from "../src/interactive.js";
afterEach(() => { vi.clearAllMocks(); });

it("passes a one-message brief to deployment after extracting the source", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const request = "Хочу на S3 https://github.com/mdn/todo-react до 100 рублей на месяц";
  mocks.prompt.mockResolvedValueOnce(request).mockResolvedValueOnce(undefined);
  await runInteractive();
  expect(mocks.deploy).toHaveBeenCalledWith("https://github.com/mdn/todo-react", { initialRequest: request });
  log.mockRestore(); error.mockRestore();
});

it("opens project management without trying to deploy a command", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.prompt.mockResolvedValueOnce("проекты").mockResolvedValueOnce(undefined);
  await runInteractive();
  expect(mocks.projects).toHaveBeenCalledOnce();
  expect(mocks.deploy).not.toHaveBeenCalled();
  log.mockRestore(); error.mockRestore();
});

it("returns to project input after a cancelled operation without showing an error", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mocks.prompt.mockResolvedValueOnce("https://github.com/owner/app").mockResolvedValueOnce(undefined);
    mocks.deploy.mockRejectedValueOnce(new DeploymentCancelledError("Ввод отменён."));
    await runInteractive();
    expect(error).toHaveBeenCalledWith("Операция отменена.\n");
    expect(error.mock.calls.some(args => String(args[0]).startsWith("Ошибка"))).toBe(false);
    expect(mocks.prompt).toHaveBeenCalledTimes(2);
  } finally { log.mockRestore(); error.mockRestore(); }
});
