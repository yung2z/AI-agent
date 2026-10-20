import { afterEach, expect, it, vi } from "vitest";
import { createLlmClient } from "../src/llm/client.js";

afterEach(() => vi.unstubAllGlobals());

it("uses Cloud.ru Chat Completions with the configured model without a real request", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    id: "test", object: "chat.completion", created: 0, model: "test-qwen",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  const client = createLlmClient({
    baseURL: "https://foundation-models.api.cloud.ru/v1",
    apiKey: "test-placeholder", model: "test-qwen",
  });
  expect(await client.checkConnection()).toEqual({ ok: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, options] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("https://foundation-models.api.cloud.ru/v1/chat/completions");
  expect(JSON.parse(options.body).model).toBe("test-qwen");
});

it("accepts plain text when checking connectivity", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { content: "OK" } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
  expect(await createLlmClient({
    baseURL: "https://example.invalid/v1", apiKey: "secret", model: "qwen",
  }).checkConnection()).toEqual({ ok: true });
});

it("reports HTTP status without exposing the response body or key", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    error: { message: "private-secret", code: "invalid_api_key" },
  }), { status: 401, headers: { "Content-Type": "application/json" } })));
  const client = createLlmClient({
    baseURL: "https://example.invalid/v1", apiKey: "private-secret", model: "qwen",
  });
  await expect(client.checkConnection()).rejects.toThrow("HTTP 401");
  await expect(client.checkConnection()).rejects.not.toThrow("private-secret");
});

it("distinguishes an invalid plan JSON from an API failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { content: "not JSON" } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
  await expect(createLlmClient({
    baseURL: "https://example.invalid/v1", apiKey: "secret", model: "qwen",
  }).requestPlan("test")).rejects.toThrow("некорректный JSON");
});
