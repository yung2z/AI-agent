import { defineConfig } from "vitest/config";

// Never discover or execute tests downloaded into job workspaces on the host.
export default defineConfig({ test: { include: ["tests/**/*.test.ts"], maxWorkers: 2 } });
