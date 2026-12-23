import { afterEach, expect, it, vi } from "vitest";
import { CloudruPublisher } from "../src/cloudru/deploy.js";

afterEach(() => vi.unstubAllGlobals());
const config = { keyId: "key-id", keySecret: "private-cloud-secret", projectId: "770d47c3-e8d2-4569-8980-b1c1183210f7", registry: "test.cr.cloud.ru" };
const job = "770d47c3-e8d2-4569-8980-b1c1183210f7", name = `agent-${job}`;
const image = `test.cr.cloud.ru/agent-${job}@sha256:${"a".repeat(64)}`;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const app = { id: "1bac6a3c-ea31-4c8a-87a2-2375722bd502", name, description: `deploy-agent-job:${job}`, configuration: { ingress: { publicUri: "https://app.example.com" } } };

it("reports provider state and refuses another application's state", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" }))
    .mockResolvedValueOnce(json({ ...app, status: "running" }))
    .mockResolvedValueOnce(json({ ...app, description: "other" }));
  vi.stubGlobal("fetch", mock);
  const publisher = new CloudruPublisher(config);
  expect(await publisher.status(name, job, AbortSignal.timeout(5000))).toEqual({ exists: true, status: "running" });
  await expect(publisher.status(name, job, AbortSignal.timeout(5000))).rejects.toThrow("не принадлежит");
});

it("creates a new fixed-resource service using IAM token, not the key secret", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "temporary-token" }))
    .mockResolvedValueOnce(json({}, 404)).mockResolvedValueOnce(json({ resourceId: "service-id" }))
    .mockResolvedValueOnce(json(app));
  vi.stubGlobal("fetch", mock);
  const publisher = new CloudruPublisher(config);
  await publisher.create(name, image, job, AbortSignal.timeout(5000));
  expect(await publisher.publicUrl(name, job, AbortSignal.timeout(5000))).toBe("https://app.example.com");
  const [url, options] = mock.mock.calls[2]!;
  expect(new URL(url).pathname).toBe("/v2/containers/");
  expect(JSON.parse(options.body).template.containers[0].image).toBe(image);
  expect(options.headers.Authorization).toBe("Bearer temporary-token");
  expect(JSON.stringify(options)).not.toContain(config.keySecret);
  expect(options.redirect).toBe("error");
});

it("retries a lost lookup before issuing a single create", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" }))
    .mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(json({}, 404))
    .mockResolvedValueOnce(json({ resourceId: "service-id" }));
  vi.stubGlobal("fetch", mock);
  await new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000));
  expect(mock.mock.calls.map(([, options]) => options.method)).toEqual(["POST", "GET", "GET", "POST"]);
});

it("does not overwrite an existing service", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json(app));
  vi.stubGlobal("fetch", mock);
  await expect(new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000))).rejects.toThrow("уже существует");
  expect(mock).toHaveBeenCalledTimes(2);
});

it("reconciles an owned service after the create response is lost", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json({}, 404))
    .mockRejectedValueOnce(new Error("connection reset")).mockResolvedValueOnce(json({ ...app, template: { containers: [{ image }] } }));
  vi.stubGlobal("fetch", mock);
  await expect(new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000))).resolves.toBeUndefined();
  expect(mock.mock.calls.filter(([, options]) => options.method === "POST")).toHaveLength(2);
});

it("accepts a successful empty create response", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json({}, 404))
    .mockResolvedValueOnce(new Response(null, { status: 202 })));
  await expect(new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000))).resolves.toBeUndefined();
});

it("deletes only a service belonging to this job", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" }))
    .mockResolvedValueOnce(json({ ...app, description: "someone else's service" }));
  vi.stubGlobal("fetch", mock);
  await expect(new CloudruPublisher(config).removeOwned(name, job)).rejects.toThrow("не принадлежит");
  expect(mock.mock.calls.some(([, options]) => options.method === "DELETE")).toBe(false);
});

it("sanitizes an API error without blind retries or resource-size fallback", async () => {
  const mock = vi.fn().mockResolvedValue(json({ message: "private-cloud-secret" }, 403));
  vi.stubGlobal("fetch", mock);
  const failure = new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000));
  await expect(failure).rejects.toThrow("HTTP 403");
  await expect(failure).rejects.not.toThrow(config.keySecret);
  expect(mock).toHaveBeenCalledTimes(1);
});

it("accepts Cloud.ru's exact 499 not_found_by_name response, but not unrelated cancellations", async () => {
  const missing = { details: [{ reason: "serverless.serverless_handler.serverless.not_found_by_name", metadata: { name } }] };
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" }))
    .mockResolvedValueOnce(json(missing, 499)).mockResolvedValueOnce(json({ resourceId: "id" }));
  vi.stubGlobal("fetch", mock);
  await expect(new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000))).resolves.toBeUndefined();
  const payload = JSON.parse(mock.mock.calls[2]![1].body);
  expect(payload.template.containers[0].name).toMatch(/^[a-z][a-z0-9-]{3,48}[a-z0-9]$/);
  expect(payload.template.containers[0].env.some((item: any) => item.name === "PORT")).toBe(false);
  mock.mockReset().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json({ code: 1, message: "Cancelled" }, 499));
  await expect(new CloudruPublisher(config).create(name, image, job, AbortSignal.timeout(5000))).rejects.toThrow("499");
  expect(mock).toHaveBeenCalledTimes(2);
});

it("normalizes Cloud.ru's bare hostname into an HTTPS URL", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ access_token: "token" }))
    .mockResolvedValueOnce(json({ ...app, configuration: { ingress: { publicUri: "agent-example.containerapps.ru" } } })));
  expect(await new CloudruPublisher(config).publicUrl(name, job, AbortSignal.timeout(5000))).toBe("https://agent-example.containerapps.ru");
});

it("deletes an owned service by its name and verifies the exact not-found response", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json(app))
    .mockResolvedValueOnce(json({ done: false })).mockResolvedValueOnce(json({ details: [{ reason: "serverless.serverless_handler.serverless.not_found_by_name", metadata: { name } }] }, 499));
  vi.stubGlobal("fetch", mock);
  await new CloudruPublisher(config).removeOwned(name, job);
  const deletion = mock.mock.calls[2]!;
  expect(deletion[1].method).toBe("DELETE");
  expect(new URL(deletion[0]).pathname).toBe(`/v2/containers/${name}`);
  expect(new URL(deletion[0]).pathname).not.toContain(app.id);
});

it("treats an owned deleted tombstone as successful cleanup without a repeated DELETE", async () => {
  const mock = vi.fn().mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(json({ ...app, status: "deleted" }));
  vi.stubGlobal("fetch", mock);
  await new CloudruPublisher(config).removeOwned(name, job);
  expect(mock).toHaveBeenCalledTimes(2);
  expect(mock.mock.calls.some(([, options]) => options.method === "DELETE")).toBe(false);
});
