import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectStack } from "../src/deploy/stacks.js";
import { prepareSource } from "../src/deploy/source.js";
import { finalizeRailpackPlan } from "../src/sandbox/railpack-runner.js";
import { deploymentSettings } from "../src/deploy/settings.js";

const roots: string[] = [];
async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-stack-")); roots.push(root);
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(root, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, value);
  }
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("snapshots Python without npm files and discovers runtime variables, excluding local environments", async () => {
  const root = await fixture({ "requirements.txt": "fastapi==0.162.0\nuvicorn==0.54.0", "main.py": 'import os\nx = os.getenv("GREETING")',
    ".venv/secret.txt": "excluded", "__pycache__/main.pyc": "excluded", "tests/test_app.py": "import unittest" });
  const job = await fixture({});
  const prepared = await prepareSource(root, job, AbortSignal.timeout(1000));
  expect(prepared.environmentVariables).toContainEqual({ name: "GREETING", phase: "runtime" });
  expect(await inspectStack(prepared.directory, { providers: ["python"], packageManager: "pip" })).toMatchObject({
    stack: "python", detectedFrameworks: ["fastapi", "uvicorn"], testCommand: "python -m unittest discover -s tests",
  });
  const { stat } = await import("node:fs/promises");
  await expect(stat(path.join(prepared.directory, ".venv"))).rejects.toThrow();
  await expect(stat(path.join(prepared.directory, "__pycache__"))).rejects.toThrow();
});

it("selects Go and pytest tests after provider detection and rejects unverified providers", async () => {
  const root = await fixture({ "go.mod": "module example.com/app\ngo 1.26", "main_test.go": "package main", "pyproject.toml": '[project]\ndependencies = ["fastapi", "pytest", "sqlalchemy"]', "test_app.py": "" });
  expect(await inspectStack(root, { providers: ["golang"], packageManager: "gomod" })).toMatchObject({ stack: "go", testCommand: "go test ./..." });
  expect(await inspectStack(root, { providers: ["python"], packageManager: "uv" })).toMatchObject({ stack: "python", testCommand: "python -m pytest", databaseHints: ["sqlalchemy"] });
  await expect(inspectStack(root, { providers: ["ruby"], packageManager: null })).rejects.toThrow("адаптера");
});

it("admits a Railpack-selected non-npm manager without imposing an npm lockfile", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest" } }) });
  expect(await inspectStack(root, { providers: ["node"], packageManager: "pnpm" })).toMatchObject({ stack: "node", testCommand: "pnpm test" });
});

it("makes Python deployment depend on its test step and preserves virtualenv paths", () => {
  const plan = finalizeRailpackPlan({ steps: [{ name: "install", variables: { VIRTUAL_ENV: "/opt/venv" }, commands: [] }],
    deploy: { inputs: [{ step: "install", include: ["/opt/venv"] }, { local: true, include: ["."] }], startCommand: "uvicorn main:app" } }, "python -m unittest discover");
  expect(plan.steps[1]).toMatchObject({ name: "agent-tests", inputs: [{ step: "install" }, { local: true, include: ["."] }],
    variables: { VIRTUAL_ENV: "/opt/venv" }, commands: [{ cmd: "python -m unittest discover" }] });
  expect(plan.deploy.inputs).toContainEqual({ step: "agent-tests", include: ["/opt/venv"] });
  expect(() => finalizeRailpackPlan({ steps: [{ name: "install" }], deploy: {} }, "go test ./...")).toThrow("привязать");
});

it("accepts explicit public build variables across stacks while blocking credentials", () => {
  expect(deploymentSettings({ buildEnv: { PUBLIC_API_URL: "https://example.com" } }).buildEnv.PUBLIC_API_URL).toBe("https://example.com");
  expect(() => deploymentSettings({ buildEnv: { PRIVATE_TOKEN: "secret" } })).toThrow();
});
