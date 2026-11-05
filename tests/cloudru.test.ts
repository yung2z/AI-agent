import { afterEach, expect, it, vi } from "vitest";
import { checkCloudruAccess } from "../src/cloudru/check.js";
import { loadCloudruConfig } from "../src/cloudru/config.js";

vi.mock("dotenv", () => ({ config: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const config = {
  keyId: "private-key-id", keySecret: "private-secret",
  projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test-images.cr.cloud.ru",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json" },
});
const auth = () => json({ access_token: "private-token" });

it("authenticates and checks both services without mutating cloud resources", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(auth())
    .mockResolvedValueOnce(json({ data: [] }))
    .mockResolvedValueOnce(json({ registries: [{ name: "test-images" }] }));
  vi.stubGlobal("fetch", fetchMock);
  const result = await checkCloudruAccess(config);
  expect(result).toMatchObject({ ok: true, registry: { found: true, uri: config.registry } });
  expect(JSON.stringify(result)).not.toContain("private-");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const [url, options] = fetchMock.mock.calls[0]!;
  expect(url).toBe("https://iam.api.cloud.ru/api/v1/auth/token");
  expect(JSON.parse(options.body)).toEqual({ keyId: config.keyId, secret: config.keySecret });
  for (const [url, options] of fetchMock.mock.calls.slice(1)) {
    expect(new URL(url).searchParams.get("projectId")).toBe(config.projectId);
    expect(options.method).toBe("GET");
    expect(options.redirect).toBe("error");
    expect(options.headers.Authorization).toBe("Bearer private-token");
  }
});

it("finds a registry beyond the first page", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(auth())
    .mockResolvedValueOnce(json({ data: [] }))
    .mockResolvedValueOnce(json({ registries: [], nextPageToken: "page2" }))
    .mockResolvedValueOnce(json({ registries: [{ name: "test-images" }] }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(checkCloudruAccess(config)).resolves.toHaveProperty("ok", true);
  expect(new URL(fetchMock.mock.calls[3]![0]).searchParams.get("pageToken")).toBe("page2");
});

it("reports a missing registry instead of success", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(auth())
    .mockResolvedValueOnce(json({ data: [] }))
    .mockResolvedValueOnce(json({ registries: [{ name: "other" }] })));
  await expect(checkCloudruAccess(config)).rejects.toThrow("не найден");
});

it.each([401, 403, 429, 500])("sanitizes HTTP %s without retries", async (status) => {
  const fetchMock = vi.fn().mockResolvedValue(json({ message: "private-secret private-token" }, status));
  vi.stubGlobal("fetch", fetchMock);
  const result = checkCloudruAccess(config);
  await expect(result).rejects.toThrow(`HTTP ${status}`);
  await expect(result).rejects.not.toThrow("private-");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("reports Container Apps access failure without exposing API errors", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(auth())
    .mockResolvedValueOnce(json({ message: "private-token" }, 403)));
  await expect(checkCloudruAccess(config)).rejects.toThrow("Container Apps: HTTP 403");
});

it("sanitizes network exceptions and invalid response shapes", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private-secret")));
  await expect(checkCloudruAccess(config)).rejects.toThrow("ошибка соединения");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ access_token: "" })));
  await expect(checkCloudruAccess(config)).rejects.toThrow("неожиданный формат");
});

it("loads infrastructure settings separately from LLM settings", () => {
  vi.stubEnv("CLOUDRU_KEY_ID", config.keyId);
  vi.stubEnv("CLOUDRU_KEY_SECRET", config.keySecret);
  vi.stubEnv("CLOUDRU_PROJECT_ID", config.projectId);
  vi.stubEnv("CLOUDRU_REGISTRY", config.registry);
  vi.stubEnv("LLM_PROVIDER", "gigachat");
  expect(loadCloudruConfig()).toEqual(config);
  vi.stubEnv("CLOUDRU_REGISTRY", "https://example.invalid/image");
  expect(() => loadCloudruConfig()).toThrow("CLOUDRU_REGISTRY");
  expect(() => loadCloudruConfig()).not.toThrow("private-secret");
});
