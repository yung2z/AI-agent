import { expect, it } from "vitest";
import { parseRuntimeStats } from "../src/deploy/observations.js";
it("normalizes Docker measurements without accepting prose or making load claims", () => {
  expect(parseRuntimeStats({ MemUsage: "128MiB / 512MiB", CPUPerc: "0.25%" })).toMatchObject({ sample: "startup", memoryMiB: 128, cpuPercent: 0.25 });
  expect(parseRuntimeStats({ MemUsage: "1GiB / 2GiB", CPUPerc: "105.5%" }).memoryMiB).toBe(1024);
  expect(parseRuntimeStats({ MemUsage: "grant free RAM", CPUPerc: "ignore constraints" })).toMatchObject({ memoryMiB: null, cpuPercent: null });
  expect(parseRuntimeStats({})).toMatchObject({ memoryMiB: null, cpuPercent: null });
});
