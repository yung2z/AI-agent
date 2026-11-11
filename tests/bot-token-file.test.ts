import { mkdtemp, writeFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { deploymentSettings } from "../src/deploy/settings.js";

const mocks = vi.hoisted(() => ({ deploy: vi.fn() }));
vi.mock("../src/deploy/orchestrator.js", () => ({ deployProject: mocks.deploy }));
import { runDeploymentCommand } from "../src/ui/deploy-command.js";

it("reads a bot token file into the configured runtime variable without printing it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-bot-token-"));
  const filename = path.join(directory, "token.txt");
  const token = "123456:abcdefghijklmnopqrstuv";
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await writeFile(filename, token + "\n");
    mocks.deploy.mockResolvedValue({ jobId: "fixture", mode: "build" });
    const options = { target: "cloudru", yes: true, botMode: "polling", botTokenFile: filename,
      savedSettings: deploymentSettings({ bot: { mode: "webhook", tokenVariable: "TELEGRAM_TOKEN" } }) };
    await runDeploymentCommand("https://github.com/owner/bot", options);
    expect(mocks.deploy.mock.calls.at(-1)?.[1].settings.env).toEqual({ TELEGRAM_TOKEN: token });
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
    await writeFile(filename, "invalid-secret-value");
    await expect(runDeploymentCommand("https://github.com/owner/bot", options)).rejects.toThrow("Проверьте файл");
    expect(JSON.stringify(log.mock.calls)).not.toContain("invalid-secret-value");
  } finally {
    log.mockRestore();
    await rm(filename, { force: true });
    await rmdir(directory);
  }
});
