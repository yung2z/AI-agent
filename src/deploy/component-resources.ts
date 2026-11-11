import { z } from "zod";

export const ComponentProfile = z.enum(["small", "medium", "large"]);
export type ComponentProfile = z.infer<typeof ComponentProfile>;
export const COMPONENT_RESOURCES = {
  small: { cpu: 0.5, memoryMiB: 512 },
  medium: { cpu: 1, memoryMiB: 1024 },
  large: { cpu: 2, memoryMiB: 2048 },
} as const;
