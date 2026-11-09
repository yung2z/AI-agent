import { z } from "zod";
export const RuntimeObservationSchema = z.strictObject({
  sample: z.literal("startup"), measuredAt: z.iso.datetime(),
  memoryMiB: z.number().min(0).max(16384).nullable(), cpuPercent: z.number().min(0).max(10000).nullable(),
});
export type RuntimeObservation = z.infer<typeof RuntimeObservationSchema>;
export function parseRuntimeStats(input: unknown): RuntimeObservation {
  const raw = z.object({ MemUsage: z.string(), CPUPerc: z.string() }).safeParse(input);
  const memory = raw.success ? raw.data.MemUsage.match(/^([\d.]+)(B|kB|MB|GB|KiB|MiB|GiB)\s*\//) : null;
  const unit = memory?.[2];
  const factor = unit ? ({ B: 1 / 1024 ** 2, kB: 1000 / 1024 ** 2, MB: 1e6 / 1024 ** 2, GB: 1e9 / 1024 ** 2, KiB: 1 / 1024, MiB: 1, GiB: 1024 } as Record<string, number>)[unit] : undefined;
  const memoryMiB = memory && factor ? Number(memory[1]) * factor : null;
  const cpu = raw.success && /^\d+(?:\.\d+)?%$/.test(raw.data.CPUPerc) ? Number(raw.data.CPUPerc.slice(0, -1)) : null;
  return RuntimeObservationSchema.parse({ sample: "startup", measuredAt: new Date().toISOString(),
    memoryMiB: memoryMiB !== null && Number.isFinite(memoryMiB) && memoryMiB <= 16384 ? memoryMiB : null,
    cpuPercent: cpu !== null && Number.isFinite(cpu) && cpu <= 10000 ? cpu : null });
}
