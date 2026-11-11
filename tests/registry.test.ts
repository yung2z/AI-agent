import { afterEach, expect, it, vi } from "vitest";
import { removeRegistryArtifact, publishDockerImage } from "../src/cloudru/registry.js";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
const processMock = vi.hoisted(() => vi.fn());
vi.mock("../src/sandbox/process.js", async original => ({
  ...await original<typeof import("../src/sandbox/process.js")>(), runProcess: processMock,
}));

afterEach(() => vi.unstubAllGlobals());
const config = { keyId: "key-id", keySecret: "private-cloud-secret", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" };
const id = "770d47c3-e8d2-4569-8980-b1c1183210f7";
const probe = () => new Response(null, { status: 401, headers: { "WWW-Authenticate": `Bearer realm="https://id.cloud.ru/auth/system/docker/token",service="${id}"` } });
const auth = () => new Response(JSON.stringify({ token: "temporary-token" }));

it("saves useful registry diagnostics with credentials redacted and removes temporary authentication", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-registry-test-"));
  processMock.mockImplementation(async (_executable, args, options) => {
    if (args.includes("push")) {
      options.onStderrLine(`upload rejected ${config.keySecret} for ${config.keyId}`);
      throw new Error("push failed");
    }
    return "";
  });
  try {
    await expect(publishDockerImage("image", `${config.registry}/agent-${id}:snapshot`, config, directory, AbortSignal.timeout(1000)))
      .rejects.toThrow("registry-push.log");
    const log = await readFile(path.join(directory, "registry-push.log"), "utf8");
    expect(log).toContain("upload rejected");
    expect(log).not.toContain(config.keySecret);
    expect(log).not.toContain(config.keyId);
    await expect(stat(path.join(directory, "docker-auth"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("does not send credentials to an arbitrary auth realm", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401, headers: {
    "WWW-Authenticate": `Bearer realm="https://evil.invalid/token",service="${id}"`,
  } }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(removeRegistryArtifact(config, id)).rejects.toThrow("протокол");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(config.keySecret);
});

it("retries a temporary registry login failure using the same publication target", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-registry-test-"));
  const target = `${config.registry}/agent-${id}:snapshot`;
  const expected = `${config.registry}/agent-${id}@sha256:${"a".repeat(64)}`;
  let logins = 0;
  processMock.mockImplementation(async (_executable, args, options) => {
    if (args.includes("login") && ++logins === 1) {
      options.onStderrLine("login failed with status: 503 Service Unavailable");
      throw new Error("login failed");
    }
    return args.includes("inspect") ? JSON.stringify([expected]) : "";
  });
  try {
    expect(await publishDockerImage("image", target, config, directory, AbortSignal.timeout(10000))).toBe(expected);
    expect(logins).toBe(2);
    expect(processMock.mock.calls.filter(([, args]) => args.includes("push")).at(-1)?.[1].at(-1)).toBe(target);
  } finally {
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("agent-registry-test-")) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});

it("accepts a missing image without DELETE", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(probe()).mockResolvedValueOnce(auth()).mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  await removeRegistryArtifact(config, id);
  expect(fetchMock.mock.calls.some(([, options]) => options.method === "DELETE")).toBe(false);
  expect(fetchMock.mock.calls[1]![0].origin).toBe("https://id.cloud.ru");
});

it("deletes only the task repository by checked digest and verifies absence", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const fetchMock = vi.fn().mockResolvedValueOnce(probe()).mockResolvedValueOnce(auth())
    .mockResolvedValueOnce(new Response(null, { headers: { "docker-content-digest": digest } }))
    .mockResolvedValueOnce(new Response(null, { status: 202 })).mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  await removeRegistryArtifact(config, id);
  const [url, options] = fetchMock.mock.calls[3]!;
  expect(url).toBe(`https://test.cr.cloud.ru/v2/agent-${id}/manifests/${digest}`);
  expect(options.method).toBe("DELETE"); expect(options.redirect).toBe("error");
  expect(options.headers.Authorization).toBe("Bearer temporary-token");
});
