import { expect, it, vi } from "vitest";
import { DeploymentCancelledError } from "../src/domain/errors.js";

const mocks = vi.hoisted(() => ({ prompt: vi.fn(), deploy: vi.fn() }));
vi.mock("../src/ui/project-prompt.js", () => ({ hint: (text: string) => text, promptProject: mocks.prompt }));
vi.mock("../src/ui/deploy-command.js", () => ({ runDeploymentCommand: mocks.deploy }));
vi.mock("../src/ui/update-command.js", () => ({ runUpdateCommand: vi.fn() }));
vi.mock("../src/deploy/jobs.js", () => ({ loadJobs: async () => [] }));
import { runInteractive } from "../src/interactive.js";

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
