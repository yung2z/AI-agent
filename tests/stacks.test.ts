import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectStack } from "../src/deploy/project-hints.js";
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

it("builds a standalone Vite site for the S3 domain root with Railpack's selected manager", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "5" } }) });
  const hints = await inspectStack(root, { providers: ["node"], packageManager: null });
  expect(hints.usesPlainViteBuild).toBe(true);
  const plan = { steps: [{ name: "build", commands: [{ cmd: "yarn run build" }] }], deploy: {} };
  expect(finalizeRailpackPlan(plan, false, 8080, undefined, hints.usesPlainViteBuild).steps[0]?.commands?.[0]?.cmd).toBe("yarn run build --base=/");
  expect(finalizeRailpackPlan(plan, false).steps[0]?.commands?.[0]?.cmd).toBe("yarn run build");
});

it("registers the non-root cloud UID on the Railpack runtime while retaining its existing base", () => {
  const runtime = { image: "ghcr.io/railwayapp/railpack-runtime:test" };
  const plan = { deploy: { base: { step: "packages" } }, steps: [{ name: "packages", inputs: [runtime] }] };
  const result = finalizeRailpackPlan(plan, false);
  expect(result.deploy.base).toEqual({ step: "agent-runtime-user" });
  expect(result.steps.at(-1)?.inputs).toEqual([{ step: "packages" }]);
  expect(finalizeRailpackPlan({ ...plan, deploy: { base: { image: "custom-runtime" } } }, false).deploy.base)
    .toEqual({ image: "custom-runtime" });
});

it("selects optional test hints without rejecting other Railpack providers", async () => {
  const root = await fixture({ "go.mod": "module example.com/app\ngo 1.26", "main_test.go": "package main", "pyproject.toml": '[project]\ndependencies = ["fastapi", "pytest", "sqlalchemy"]', "test_app.py": "" });
  expect(await inspectStack(root, { providers: ["golang"], packageManager: "gomod" })).toMatchObject({ stack: "go", testCommand: "go test ./..." });
  expect(await inspectStack(root, { providers: ["python"], packageManager: "uv" })).toMatchObject({ stack: "python", testCommand: "python -m pytest", databaseHints: ["sqlalchemy"] });
  expect(await inspectStack(root, { providers: ["ruby"], packageManager: null })).toMatchObject({ stack: "ruby", detectedFrameworks: [] });
});

it("admits a Railpack-selected non-npm manager without imposing an npm lockfile", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest" } }) });
  expect(await inspectStack(root, { providers: ["node"], packageManager: "pnpm" })).toMatchObject({ stack: "node", testCommand: "pnpm test" });
});

it("uses the declared browser setup script without inventing dependency installation commands", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ scripts: { test: "vitest run", "test:browser:install": "playwright install chromium --with-deps" } }) });
  expect(await inspectStack(root, { providers: ["node"], packageManager: "pnpm" })).toMatchObject({
    testCommand: "pnpm test", testSetupCommand: "pnpm run test:browser:install",
  });
});

it("detects build-on-start before building and offers only an existing plain server file", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ scripts: { start: "npm run build && node src/server/index.js" } }), "src/server/index.js": "// server" });
  expect(await inspectStack(root, { providers: ["node"], packageManager: "npm" })).toMatchObject({ runtimeCommandCandidate: "node src/server/index.js" });
  await rm(path.join(root, "src", "server", "index.js"));
  expect((await inspectStack(root, { providers: ["node"], packageManager: "npm" })).runtimeCommandCandidate).toBeUndefined();
});

it("leaves workspace and dependency resolution to Railpack, including projects without lockfiles", async () => {
  const root = await fixture({ "package.json": JSON.stringify({ workspaces: ["apps/*"], dependencies: { library: "https://example.com/library.tgz" } }) });
  const prepared = await prepareSource(root, await fixture({}), AbortSignal.timeout(1000));
  expect(await inspectStack(prepared.directory, { providers: ["node"], packageManager: "npm" })).toMatchObject({ stack: "node" });
});

it("selects a nested app without requiring root manifests and tolerates unrelated Dockerfiles", async () => {
  const root = await fixture({ "Dockerfile": "FROM scratch", "apps/site/index.html": "hello", "apps/api/main.py": "import os\nos.getenv('API_ONLY')" });
  const job = await fixture({});
  const prepared = await prepareSource(root, job, AbortSignal.timeout(1000), undefined, "apps/site");
  expect(prepared.directory).toBe(path.join(job, "source", "apps", "site"));
  expect(prepared.environmentVariables).toEqual([]);
  expect(await inspectStack(prepared.directory, { providers: ["staticfile"], packageManager: null })).toMatchObject({ stack: "staticfile" });
  await expect(prepareSource(root, await fixture({}), AbortSignal.timeout(1000), undefined, "../outside")).rejects.toThrow("каталог");
});

it("binds the snapshot hash to file boundaries, not ambiguous NUL-delimited concatenations", async () => {
  const a = await fixture({ a: "x\u0000b\u0000y" }), b = await fixture({ a: "x", b: "y" });
  const first = await prepareSource(a, await fixture({}), AbortSignal.timeout(1000));
  const second = await prepareSource(b, await fixture({}), AbortSignal.timeout(1000));
  expect(first.hash).not.toBe(second.hash);
});

it("makes Python deployment depend on its test step and preserves virtualenv paths", () => {
  const plan = finalizeRailpackPlan({ steps: [{ name: "install", variables: { VIRTUAL_ENV: "/opt/venv" }, commands: [] }],
    deploy: { inputs: [{ step: "install", include: ["/opt/venv"] }, { local: true, include: ["."] }], startCommand: "uvicorn main:app" } }, "python -m unittest discover");
  expect(plan.steps[1]).toMatchObject({ name: "agent-tests", inputs: [{ step: "install" }, { local: true, include: ["."] }],
    variables: { VIRTUAL_ENV: "/opt/venv" }, commands: [{ cmd: "env NODE_ENV=test VITEST_MAX_WORKERS=1 python -m unittest discover" }] });
  expect(plan.deploy.inputs).toContainEqual({ step: "agent-tests", include: ["/opt/venv"] });
  expect(() => finalizeRailpackPlan({ steps: [{ name: "install" }], deploy: {} }, "go test ./...")).toThrow("привязать");
});

it("accepts explicit public build variables across stacks while blocking credentials", () => {
  expect(deploymentSettings({ buildEnv: { PUBLIC_API_URL: "https://example.com" } }).buildEnv.PUBLIC_API_URL).toBe("https://example.com");
  expect(() => deploymentSettings({ buildEnv: { PRIVATE_TOKEN: "secret" } })).toThrow();
});
