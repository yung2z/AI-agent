import { mkdir, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readComposePlan } from "../src/deploy/compose-plan.js";
import { missingServiceEnvironment, resolveServiceEnvironment, renderLocalCompose } from "../src/deploy/compose-local.js";

const dirs: string[] = [];
async function project(text?: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "compose-plan-")); dirs.push(directory);
  if (text !== undefined) await writeFile(path.join(directory, "compose.yaml"), text, "utf8");
  return directory;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

describe("readComposePlan", () => {
  it("applies a component resource profile to the local runtime", async () => {
    const plan = (await readComposePlan(await project('services:\n  app:\n    image: nginx:alpine\n    expose: [8080]\n')))!;
    plan.services.app!.resourceProfile = "medium";
    const runtime = renderLocalCompose(plan, { app: "sha256:" + "a".repeat(64) }, {}, "7128fc3b-0264-4579-8dfe-414cbb904ad4", "app", 8080);
    expect(runtime.services.app).toMatchObject({ cpus: 1, mem_limit: "1024m", memswap_limit: "1024m" });
  });
  it("resolves required shared references and URL passwords from explicit inputs", async () => {
    const plan = (await readComposePlan(await project('services:\n  database:\n    image: postgres:18\n    environment: { PASSWORD: "${PASSWORD:?Required}" }\n  app:\n    image: example/app:1\n    environment: { CONNECTION: "postgresql://user:${PASSWORD:?Required}@database:5432/app" }\n')))!;
    expect(missingServiceEnvironment(plan, {})).toEqual([{ service: "database", variables: ["PASSWORD"] }]);
    const result = resolveServiceEnvironment(plan, { database: { PASSWORD: "p@ss:/?#%word" } });
    expect(result.database!.PASSWORD).toBe("p@ss:/?#%word");
    const connection = new URL(result.app!.CONNECTION!);
    expect(connection.hostname).toBe("database");
    expect(decodeURIComponent(connection.password)).toBe("p@ss:/?#%word");
    expect(result.app).not.toHaveProperty("PASSWORD");
  });
  it("requires missing variables and rejects ambiguous shared values", async () => {
    const plan = (await readComposePlan(await project('services:\n  first:\n    image: example/app:1\n    environment: { KEY: "${KEY}" }\n  second:\n    image: example/app:1\n    environment: { KEY: "${KEY}" }\n  third:\n    image: example/app:1\n    environment: { VALUE: "prefix-${KEY}" }\n')))!;
    expect(() => resolveServiceEnvironment(plan)).toThrow(/задайте KEY/);
    expect(() => resolveServiceEnvironment(plan, { first: { KEY: "one" }, second: { KEY: "two" } })).toThrow(/разные значения/);
  });
  it("preserves short-form named-volume modes while rejecting host binds and the Docker socket", async () => {
    const plan = await readComposePlan(await project('services:\n  app:\n    image: app\n    volumes: ["data:/srv/data:ro"]\nvolumes:\n  data: {}\n'));
    expect(plan?.services.app!.volumes).toEqual([{ name: "data", target: "/srv/data", readOnly: true }]);
    await expect(readComposePlan(await project('services:\n  app:\n    image: app\n    volumes: ["./data:/srv/data:ro"]\n'))).rejects.toThrow(/каталог хоста/);
    await expect(readComposePlan(await project('services:\n  app:\n    image: app\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]\n'))).rejects.toThrow(/Docker-демону/);
  });
  it("returns undefined when Compose is absent", async () => { expect(await readComposePlan(await project())).toBeUndefined(); });
  it("resolves nested Compose build contexts relative to its file and image defaults without host variables", async () => {
    const directory = await project();
    await mkdir(path.join(directory, "deploy"));
    await writeFile(path.join(directory, "deploy", "production.yml"), "services:\n  web:\n    build: ..\n  worker:\n    build: ./worker\n  db:\n    image: ${DATABASE_IMAGE:-postgres:18}\n");
    const plan = await readComposePlan(directory, "deploy/production.yml");
    expect(plan?.services.web.build?.context).toBe(".");
    expect(plan?.services.worker.build?.context).toBe("deploy/worker");
    expect(plan?.services.db.image).toBe("postgres:18");
  });
  it("rejects nested Compose symlinks escaping the project", async () => {
    const directory = await project(), outside = await project("services: { web: { image: nginx } }");
    await symlink(outside, path.join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
    await expect(readComposePlan(directory, "linked/compose.yaml")).rejects.toThrow("внутри проекта");
  });
  it("normalizes a frontend, API, worker, and internal data services", async () => {
    const directory = await project(`services:
  frontend:
    build: { context: ./web, dockerfile: Dockerfile }
    ports: ["8080:80"]
    depends_on: [api]
    environment: { API_URL: "http://api:3000", TOKEN: "\${TOKEN:-local}" }
  api:
    build: ./api
    depends_on: { postgres: { condition: service_healthy } }
    environment: ["DATABASE_URL=postgres://postgres/app"]
    healthcheck: { test: ["CMD", "node", "health.js"], retries: 3 }
  worker:
    image: example/worker:1
    depends_on: [postgres]
  postgres:
    image: postgres:16
    volumes: ["dbdata:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready"], retries: 3 }
volumes:
  dbdata: {}
`);
    const plan = await readComposePlan(directory);
    expect(plan?.services.frontend).toMatchObject({ build: { context: "web", dockerfile: "Dockerfile" }, ports: [80], dependsOn: ["api"], environment: { TOKEN: "${TOKEN:-local}" } });
    expect(plan?.services.api.dependencyConditions).toEqual({ postgres: "service_healthy" });
    expect(plan?.services.api.healthcheck?.retries).toBe(3);
    expect(plan?.services.postgres.ports).toEqual([]);
    expect(plan?.services.postgres.volumes).toEqual([{ name: "dbdata", target: "/var/lib/postgresql/data" }]);
    expect(plan?.volumes).toEqual(["dbdata"]);
  });
  it.each([
    ["host bind mount", `services:\n  app:\n    image: app\n    volumes: ["./data:/data"]\n`],
    ["env file", `services:\n  app:\n    image: app\n    env_file: .env\n`],
    ["privileged service", `services:\n  app:\n    image: app\n    privileged: true\n`],
    ["external volume", `volumes:\n  data:\n    external: true\nservices:\n  app:\n    image: app\n`],
    ["parent path build", `services:\n  app:\n    build: ../outside\n`],
    ["interpolated image", `services:\n  app:\n    image: app:\${TAG}\n`],
    ["host environment passthrough", `services:\n  app:\n    image: app\n    environment: [TOKEN]\n`],
    ["unknown dependency", `services:\n  app:\n    image: app\n    depends_on: [missing]\n`],
    ["dependency cycle", `services:\n  app:\n    image: app\n    depends_on: [worker]\n  worker:\n    image: worker\n    depends_on: [app]\n`],
  ])("rejects %s", async (_label, text) => { await expect(readComposePlan(await project(text))).rejects.toThrow(); });
  it("rejects duplicate YAML keys", async () => { await expect(readComposePlan(await project("services: {}\nservices: {}\n"))).rejects.toThrow(); });
  it("namespaces ordinary same-name container declarations while preserving service discovery", async () => {
    const plan = await readComposePlan(await project("services:\n  api-service:\n    image: node:22\n    container_name: api-service\n    restart: unless-stopped\n"));
    expect(plan?.services["api-service"]?.image).toBe("node:22");
    const aliased = await readComposePlan(await project("services:\n  api-service:\n    image: node:22\n    container_name: alternate-api\n    restart: always\n"));
    expect(aliased?.services["api-service"]?.aliases).toEqual(["alternate-api"]);
    const defaults = await readComposePlan(await project("services:\n  api:\n    image: node:22\n    container_name: ${CONTAINER_NAME:-alternate-api}\n"));
    expect(defaults?.services.api?.aliases).toEqual(["alternate-api"]);
    await expect(readComposePlan(await project("services:\n  api:\n    image: node:22\n    container_name: db\n  db:\n    image: postgres:18\n"))).rejects.toThrow("конфликтует");
  });
  it("allows the root build context and preserves entrypoint, working directory, and read-only mounts", async () => {
    const plan = await readComposePlan(await project(`services:\n  app:\n    build:\n      dockerfile: Dockerfile\n    entrypoint: [node, server.js]\n    working_dir: /srv/app\n    volumes: [{ type: volume, source: data, target: /srv/data, read_only: true }]\nvolumes:\n  data: {}\n`));
    expect(plan?.services.app).toMatchObject({ build: { context: ".", dockerfile: "Dockerfile" }, entrypoint: ["node", "server.js"], workingDir: "/srv/app", volumes: [{ name: "data", target: "/srv/data", readOnly: true }] });
  });
  it.each([
    ["unsafe container mount", `services:\n  app:\n    image: app\n    volumes: ["data:/etc"]\nvolumes:\n  data: {}\n`],
    ["unsupported dependency condition", `services:\n  app:\n    image: app\n    depends_on: { worker: { condition: service_completed_successfully } }\n  worker:\n    image: worker\n`],
    ["service healthy without healthcheck", `services:\n  app:\n    image: app\n    depends_on: { worker: { condition: service_healthy } }\n  worker:\n    image: worker\n`],
    ["custom network topology", `services:\n  app:\n    image: app\n    networks: [isolated]\n`],
    ["invalid image name", `services:\n  app:\n    image: "--help"\n`],
  ])("rejects %s", async (_label, text) => { await expect(readComposePlan(await project(text))).rejects.toThrow(); });
});
