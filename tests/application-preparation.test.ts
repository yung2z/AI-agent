import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareApplication, ApplicationPreparationSchema, type ApplicationPreparation } from "../src/deploy/application-preparation.js";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function source() {
  const root = await mkdtemp(path.join(os.tmpdir(), "application-preparation-")); roots.push(root);
  await mkdir(path.join(root, "app"));
  await writeFile(path.join(root, "app", "Dockerfile"), 'FROM node:22\nCOPY . /app\nCMD ["node","main.js"]');
  await writeFile(path.join(root, "compose.yaml"), 'services:\n  web:\n    build: ./app\n    volumes: ["./app:/app"]\n    environment: { APP_PASSWORD: "private-value-for-runtime" }\n  db:\n    image: postgres:18\n    volumes: ["data:/var/lib/postgresql"]\nvolumes:\n  data: {}\n');
  return root;
}
const recipe: ApplicationPreparation = { readFiles: [], questions: [], notes: ["План компонентов"], entryService: "web", healthPath: "/health",
  components: [
    { name: "web", sourceService: "web", kind: "http", resourceProfile: "medium", port: 3000, command: null, initialization: ["sh", "/app/start.sh"], workingDirectory: null,
      environmentNames: ["EXTERNAL_KEY"], egressHosts: [], volumes: [], dependsOn: ["db"] },
    { name: "db", sourceService: "db", kind: "dependency", resourceProfile: "small", port: null, command: null, initialization: null, workingDirectory: null,
      environmentNames: [], egressHosts: [], volumes: [], dependsOn: [] },
  ] };
it("requires explicit shell execution for combined initialization commands", () => {
  const component = recipe.components![0]!;
  expect(() => ApplicationPreparationSchema.parse({ ...recipe, components: [{ ...component, initialization: ["prepare", "&&", "seed"] }] })).toThrow(/операторы оболочки/);
  expect(ApplicationPreparationSchema.parse({ ...recipe, components: [{ ...component, initialization: ["sh", "-c", "prepare && seed"] }] }).components).toHaveLength(1);
});
it("executes a general component recipe while retaining environment values outside the model", async () => {
  const root = await source();
  const propose = vi.fn(async evidence => {
    expect(JSON.stringify(evidence)).not.toContain("private-value-for-runtime");
    return structuredClone(recipe);
  });
  const result = await prepareApplication(root, undefined, propose);
  expect(result.plan.services.web).toMatchObject({ build: { context: "app" }, initialization: ["sh", "/app/start.sh"],
    environment: { APP_PASSWORD: "private-value-for-runtime", EXTERNAL_KEY: "${EXTERNAL_KEY}" }, volumes: [] });
  expect(result.plan.services.db!.volumes).toEqual([{ name: "data", target: "/var/lib/postgresql" }]);
  expect(await readFile(path.join(root, "compose.yaml"), "utf8")).toContain("./app:/app");
});
it("retains declared long-form volumes and original internal host aliases", async () => {
  const root = await source(), filename = path.join(root, "compose.yaml");
  const text = (await readFile(filename, "utf8")).replace('volumes: ["data:/var/lib/postgresql"]',
    'container_name: database\n    volumes:\n      - type: volume\n        source: data\n        target: /var/lib/postgresql\n        read_only: true');
  await writeFile(filename, text);
  const result = await prepareApplication(root, undefined, async () => structuredClone(recipe));
  expect(result.plan.services.db!.volumes).toEqual([{ name: "data", target: "/var/lib/postgresql", readOnly: true }]);
  expect(result.plan.services.db!.aliases).toContain("database");
});
it("reads requested source files and retries validation feedback without running source", async () => {
  const root = await source(); await writeFile(path.join(root, "app", "main.js"), "console.log('not executed')");
  const propose = vi.fn().mockResolvedValueOnce({ ...recipe, readFiles: ["app/main.js"], components: null })
    .mockResolvedValueOnce(recipe);
  await prepareApplication(root, undefined, propose);
  expect(propose).toHaveBeenCalledTimes(2);
  expect(propose.mock.calls[1]![0].files.some(file => file.name === "app/main.js")).toBe(true);
});
it("returns schema validation feedback to the planner within its bounded attempts", async () => {
  const root = await source();
  const propose = vi.fn().mockResolvedValueOnce({ ...recipe, components: "invalid" }).mockResolvedValueOnce(recipe);
  const result = await prepareApplication(root, undefined, propose);
  expect(result.entryService).toBe("web");
  expect(propose.mock.calls[1]![0].feedback).toContain("components");
});
it("uses ordinary Compose directly and rejects an unknown source service", async () => {
  const root = await source();
  await expect(prepareApplication(root, undefined, async () => ({ ...recipe,
    components: [{ ...recipe.components![0]!, name: "missing", sourceService: "missing" }] }))).rejects.toThrow(/неизвестный/);
  await writeFile(path.join(root, "compose.yaml"), 'services:\n  app:\n    image: nginx:alpine\n    expose: [8080]\n');
  const propose = vi.fn(); const result = await prepareApplication(root, undefined, propose);
  expect(result.plan.services.app!.ports).toEqual([8080]); expect(propose).not.toHaveBeenCalled();
});
