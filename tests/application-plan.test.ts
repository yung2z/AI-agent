import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApplicationPlan, inspectDependencyEvidence } from "../src/deploy/application-plan.js";
import type { ProjectAnalysis } from "../src/railpack.js";

const roots: string[] = [];
async function project(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-plan-")); roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content);
  }
  return root;
}
const analysis: ProjectAnalysis = { railpackVersion: "0.43.0", providers: ["node"], packageManager: "npm", runtime: "node",
  isStaticFrontend: false, detectedFrameworks: ["express"], databaseHints: ["pg"], availableScripts: ["start"], hasStartCommand: true,
  buildSteps: [], runtimeVersions: [], limitations: [] };
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("application plan evidence", () => {
  it("treats a PostgreSQL package alone as weak evidence and keeps the ordinary HTTP plan", async () => {
    const root = await project({ "package.json": JSON.stringify({ dependencies: { pg: "^8" } }) });
    const evidence = await inspectDependencyEvidence(root);
    expect(evidence.postgres.level).toBe("weak");
    expect(createApplicationPlan(analysis, evidence).services).toEqual(["backend"]);
  });

  it("uses explicit Compose database declarations to require a VM strategy", async () => {
    const root = await project({ "compose.yml": "services:\n  app:\n    build: .\n  db:\n    image: postgres:16\n" });
    const evidence = await inspectDependencyEvidence(root);
    expect(evidence.postgres.level).toBe("explicit");
    expect(createApplicationPlan(analysis, evidence)).toMatchObject({ strategy: "single-vm-managed-postgres", services: ["backend", "postgres"] });
  });

  it("records configuration variable names without storing their values", async () => {
    const root = await project({ "src/config.js": "const host = process.env.PGHOST; // pg host name is private" });
    const evidence = await inspectDependencyEvidence(root);
    expect(evidence.postgres.level).toBe("probable");
    expect(JSON.stringify(evidence)).not.toContain("private");
  });

  it("ignores symlinks and excludes dependency and build directories", async () => {
    const root = await project({ "node_modules/app/package.json": JSON.stringify({ dependencies: { pg: "1" } }), "dist/compose.yml": "services:\n  db:\n    image: postgres" });
    expect((await inspectDependencyEvidence(root)).postgres.level).toBe("none");
  });
});
