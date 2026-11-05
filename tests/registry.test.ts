import { afterEach, expect, it, vi } from "vitest";
import { removeRegistryArtifact } from "../src/cloudru/registry.js";

afterEach(() => vi.unstubAllGlobals());
const config = { keyId: "key-id", keySecret: "private-cloud-secret", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" };
const id = "770d47c3-e8d2-4569-8980-b1c1183210f7";
const probe = () => new Response(null, { status: 401, headers: { "WWW-Authenticate": `Bearer realm="https://id.cloud.ru/auth/system/docker/token",service="${id}"` } });
const auth = () => new Response(JSON.stringify({ token: "temporary-token" }));

it("does not send credentials to an arbitrary auth realm", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401, headers: {
    "WWW-Authenticate": `Bearer realm="https://evil.invalid/token",service="${id}"`,
  } }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(removeRegistryArtifact(config, id)).rejects.toThrow("протокол");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(config.keySecret);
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
