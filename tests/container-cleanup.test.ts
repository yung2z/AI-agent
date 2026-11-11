import { expect, it, vi } from "vitest";
const process = vi.hoisted(() => vi.fn());
vi.mock("../src/sandbox/process.js", () => ({ runProcess: process }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
import { removeSandboxContainer } from "../src/sandbox/local-docker.js";

const name = "agent-buildkit-770d47c3-e8d2-4569-8980-b1c1183210f7";
it("retries when Docker reports a removal error while stopping the container", async () => {
  process.mockReset().mockResolvedValueOnce("container-id").mockRejectedValueOnce(new Error("No exit event"))
    .mockResolvedValueOnce("container-id").mockResolvedValueOnce("").mockResolvedValueOnce("");
  await removeSandboxContainer(name);
  expect(process.mock.calls.filter(([, args]) => args[0] === "rm")).toHaveLength(2);
});
it("accepts a container that disappeared after a failed Docker response", async () => {
  process.mockReset().mockResolvedValueOnce("container-id").mockRejectedValueOnce(new Error("Lost response")).mockResolvedValueOnce("");
  await expect(removeSandboxContainer(name)).resolves.toBeUndefined();
  expect(process.mock.calls.filter(([, args]) => args[0] === "rm")).toHaveLength(1);
});
