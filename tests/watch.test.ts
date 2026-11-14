import { expect, it, vi } from "vitest";
import { watchCycle, type WatchState } from "../src/deploy/watch.js";
import type { DeploymentJob } from "../src/deploy/jobs.js";
const old = "a".repeat(40), next = "b".repeat(40);
const job: DeploymentJob = { id: "12345678-1234-4234-8234-123456789abc", createdAt: 0, expiresAt: 1,
  status: "completed", deployed: true, createAttempted: true, publishAttempted: false, sourceIdentity: `github:owner/app@${old}` };
const state = (): WatchState => ({ failures: 0, healthy: null, attemptedSha: null, rolledBackJobId: null });
const dependencies = () => ({ check: vi.fn().mockResolvedValue(true), head: vi.fn().mockResolvedValue(next), update: vi.fn().mockResolvedValue(undefined),
  rollback: vi.fn().mockResolvedValue(undefined), emit: vi.fn().mockResolvedValue(undefined), save: vi.fn().mockResolvedValue(undefined) });

it("monitors without authorizing updates by default", async () => {
  const deps = dependencies(); await watchCycle(job, state(), {}, deps);
  expect(deps.update).not.toHaveBeenCalled(); expect(deps.head).not.toHaveBeenCalled();
});
it("records the commit before updating and does not repeat a failed release", async () => {
  const current = state(), deps = dependencies();
  deps.update.mockRejectedValue(new Error("build failed"));
  await watchCycle(job, current, { autoUpdate: true }, deps);
  await watchCycle(job, current, { autoUpdate: true }, deps);
  expect(current.attemptedSha).toBe(next); expect(deps.update).toHaveBeenCalledOnce();
  expect(deps.save.mock.invocationCallOrder[0]).toBeLessThan(deps.update.mock.invocationCallOrder[0]!);
  expect(deps.emit).toHaveBeenCalledWith("update-failed", expect.any(String));
});
it("deduplicates outage alerts and rollback, and signals recovery", async () => {
  const current = state(), deps = dependencies(); deps.check.mockResolvedValue(false);
  const release = { ...job, previousJobId: "12345678-1234-4234-8234-123456789abd" };
  for (let index = 0; index < 5; index++) await watchCycle(release, current, { rollbackOnFailure: true }, deps);
  expect(deps.rollback).toHaveBeenCalledOnce();
  expect(deps.emit.mock.calls.filter(call => call[0] === "unavailable")).toHaveLength(1);
  deps.check.mockResolvedValue(true); await watchCycle(release, current, {}, deps);
  expect(deps.emit).toHaveBeenCalledWith("recovered", expect.any(String)); expect(current.failures).toBe(0);
});
it("keeps monitoring when the source API temporarily fails", async () => {
  const deps = dependencies(); deps.head.mockRejectedValue(new Error("network"));
  await expect(watchCycle(job, state(), { autoUpdate: true }, deps)).resolves.toBeUndefined();
  expect(deps.update).not.toHaveBeenCalled(); expect(deps.emit).toHaveBeenCalledWith("source-unavailable", expect.any(String));
});
it("defers a new commit while another deployment owns the operation lock", async () => {
  const current = state(), deps = { ...dependencies(), busy: vi.fn().mockResolvedValue(true) };
  await watchCycle(job, current, { autoUpdate: true }, deps);
  expect(current.attemptedSha).toBeNull(); expect(deps.update).not.toHaveBeenCalled();
  deps.busy.mockResolvedValue(false);
  await watchCycle(job, current, { autoUpdate: true }, deps);
  expect(deps.update).toHaveBeenCalledOnce();
});
it("does not redeploy a failed manually installed commit after automatic rollback", async () => {
  const current = state(), deps = dependencies();
  deps.check.mockResolvedValue(false);
  const failed = { ...job, sourceIdentity: `github:owner/app@${next}`, previousJobId: "12345678-1234-4234-8234-123456789abd" };
  await watchCycle(failed, current, { autoUpdate: true, rollbackOnFailure: true, failureThreshold: 1 }, deps);
  expect(current.attemptedSha).toBe(next);
  deps.check.mockResolvedValue(true);
  await watchCycle(job, current, { autoUpdate: true, rollbackOnFailure: true }, deps);
  expect(deps.update).not.toHaveBeenCalled();
});
it("defers rollback while another operation owns the deployment lock", async () => {
  const current = state(), deps = { ...dependencies(), busy: vi.fn().mockResolvedValue(true) };
  deps.check.mockResolvedValue(false);
  const failed = { ...job, previousJobId: "12345678-1234-4234-8234-123456789abd" };
  await watchCycle(failed, current, { rollbackOnFailure: true, failureThreshold: 1 }, deps);
  expect(current.rolledBackJobId).toBeNull();
  deps.busy.mockResolvedValue(false);
  await watchCycle(failed, current, { rollbackOnFailure: true, failureThreshold: 1 }, deps);
  expect(deps.rollback).toHaveBeenCalledOnce();
});
