import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { request } from "node:https";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLlmClient } from "../src/llm/client.js";
import type { GigaChatConfig } from "../src/config.js";
import { planningInput } from "./fixtures/planning-input.js";

vi.mock("node:https", () => ({ request: vi.fn() }));
const requestMock = vi.mocked(request);
const config: GigaChatConfig = {
  provider: "gigachat", credentials: "private-key", baseURL: "https://api.giga.chat/v1/",
  model: "GigaChat-3-Ultra", scope: "GIGACHAT_API_PERS", verifySslCerts: true,
};
const calls: { url: string; options: any; body: string }[] = [];
let replies: { status?: number; body: unknown }[];
const accessToken = () => ({ access_token: "private-token", expires_at: Date.now() + 1_800_000 });
const completion = (content = "OK", finish_reason = "stop") => ({
  choices: [{ finish_reason, message: { role: "assistant", content } }],
});

beforeEach(() => {
  calls.length = 0;
  replies = [];
  requestMock.mockImplementation(((url: string, options: any, callback: any) => {
    const req = new EventEmitter() as EventEmitter & { end: (body: string) => void };
    req.end = (body) => {
      calls.push({ url, options, body });
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected request");
      const res = Readable.from([Buffer.from(JSON.stringify(reply.body))]);
      Object.assign(res, { statusCode: reply.status ?? 200 });
      queueMicrotask(() => callback(res));
    };
    return req;
  }) as typeof request);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("exchanges credentials, sends the configured model and reuses the access token", async () => {
  replies = [{ body: accessToken() }, { body: completion() }, { body: completion('{"ok":true}') }];
  const client = createLlmClient(config);
  await expect(client.checkConnection()).resolves.toEqual({ ok: true });
  await expect(client.requestPlan(planningInput)).resolves.toEqual({ ok: true });
  expect(calls).toHaveLength(3);
  expect(calls[0]!.url).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
  expect(calls[0]!.body).toBe("scope=GIGACHAT_API_PERS");
  expect(calls[0]!.options.headers.Authorization).toBe("Basic private-key");
  expect(calls[0]!.options.headers.RqUID).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls[1]!.url).toBe("https://api.giga.chat/v1/chat/completions");
  expect(calls[1]!.options.headers.Authorization).toBe("Bearer private-token");
  expect(JSON.parse(calls[1]!.body)).toMatchObject({ model: "GigaChat-3-Ultra", stream: false });
  expect(calls.every((call) => call.options.rejectUnauthorized === true)).toBe(true);
});
it("uses the provider structured response format for an application plan", async () => {
  replies = [{ body: accessToken() }, { body: completion(JSON.stringify({
    readFiles: [], components: null, entryService: null, healthPath: "/", notes: [], questions: [],
  })) }];
  await createLlmClient(config).prepareApplication({ configuration: {}, files: [], availableFiles: [], answers: [] });
  const body = JSON.parse(calls[1]!.body);
  expect(body.response_format).toMatchObject({ type: "json_schema", strict: true, schema: { type: "object" } });
  expect(body.response_format.schema.properties).toHaveProperty("components");
});

it("refreshes an expired token before the next request", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  replies = [{ body: accessToken() }, { body: completion() }];
  const client = createLlmClient({ ...config, verifySslCerts: true });
  await client.checkConnection();
  vi.setSystemTime(Date.now() + 1_800_000);
  replies.push({ body: accessToken() }, { body: completion() });
  await client.checkConnection();
  expect(calls).toHaveLength(4);
  expect(calls[2]!.url).toContain("oauth");
  expect(calls.every((call) => call.options.rejectUnauthorized === true)).toBe(true);
});

it("refreshes a rejected token once and does not loop on HTTP 401", async () => {
  replies = [{ body: accessToken() }, { status: 401, body: {} },
    { body: accessToken() }, { status: 401, body: { message: "private-key private-token" } }];
  const result = createLlmClient(config).checkConnection();
  await expect(result).rejects.toThrow("GigaChat: HTTP 401");
  await expect(result).rejects.not.toThrow("private-");
  expect(calls).toHaveLength(4);
});

it("does not retry failed authorization and hides its response", async () => {
  replies = [{ status: 401, body: { message: "private-key" } }];
  const result = createLlmClient(config).checkConnection();
  await expect(result).rejects.toThrow("GigaChat: HTTP 401");
  await expect(result).rejects.not.toThrow("private-key");
  expect(calls).toHaveLength(1);
});

it.each(["length", "blacklist", "function_call"])("rejects incomplete responses: %s", async (reason) => {
  replies = [{ body: accessToken() }, { body: completion("partial", reason) }];
  await expect(createLlmClient(config).checkConnection()).rejects.toThrow("GigaChat:");
});

it("reports invalid plan JSON using the selected provider", async () => {
  replies = [{ body: accessToken() }, { body: completion("invalid") }];
  await expect(createLlmClient(config).requestPlan(planningInput)).rejects.toThrow("GigaChat: модель ответила, но вернула некорректный JSON.");
});

it("refuses to disable TLS verification", () => {
  expect(() => createLlmClient({ ...config, verifySslCerts: false })).toThrow("TLS");
  expect(calls).toHaveLength(0);
});
