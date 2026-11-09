import { afterEach, expect, it, vi } from "vitest";
const process = vi.hoisted(() => vi.fn());
vi.mock("../src/sandbox/process.js", () => ({ runProcess: process }));
import { requireLinuxDocker } from "../src/sandbox/docker-availability.js";
import { cleanupExpiredContainers } from "../src/deploy/jobs.js";
afterEach(() => vi.resetAllMocks());

it("explains an unavailable Docker daemon before source preparation or container cleanup", async () => {
  process.mockRejectedValue(new Error("exit code 1"));
  await expect(cleanupExpiredContainers()).rejects.toThrow("Запустите Docker Desktop");
  expect(process).toHaveBeenCalledTimes(1);
  expect(process.mock.calls[0]![1]).toEqual(["info", "--format", "{{.OSType}}"]);
});
it("requires Linux containers and preserves explicit cancellation", async () => {
  process.mockResolvedValue("windows");
  await expect(requireLinuxDocker()).rejects.toThrow("Linux containers");
  const controller = new AbortController(); controller.abort(new Error("cancelled"));
  process.mockRejectedValue(new Error("unavailable"));
  await expect(requireLinuxDocker(controller.signal)).rejects.toThrow("cancelled");
});
it("accepts a running Linux daemon", async () => {
  process.mockResolvedValue("linux");
  await expect(requireLinuxDocker()).resolves.toBeUndefined();
});
it("does not mistake an empty successful CLI response for a running Windows daemon", async () => {
  process.mockResolvedValue("");
  await expect(requireLinuxDocker()).rejects.toThrow("Запустите Docker Desktop");
});
