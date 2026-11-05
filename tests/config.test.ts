import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadLlmConfig } from "../src/config.js";

vi.mock("dotenv", () => ({ config: vi.fn() }));

beforeEach(() => vi.stubEnv("LLM_PROVIDER", "cloudru"));
afterEach(() => vi.unstubAllEnvs());

it("loads GigaChat independently of Cloud.ru settings", () => {
  vi.stubEnv("LLM_PROVIDER", "gigachat");
  vi.stubEnv("GIGACHAT_CREDENTIALS", "test-authorization-key");
  vi.stubEnv("GIGACHAT_BASE_URL", undefined);
  vi.stubEnv("GIGACHAT_MODEL", undefined);
  vi.stubEnv("GIGACHAT_SCOPE", undefined);
  vi.stubEnv("GIGACHAT_VERIFY_SSL_CERTS", undefined);
  vi.stubEnv("LLM_API_KEY", "");
  expect(loadLlmConfig()).toMatchObject({
    provider: "gigachat", credentials: "test-authorization-key",
    baseURL: "https://api.giga.chat/v1", model: "GigaChat-3-Ultra",
    scope: "GIGACHAT_API_PERS", verifySslCerts: true,
  });
  vi.stubEnv("GIGACHAT_VERIFY_SSL_CERTS", "false");
  expect(() => loadLlmConfig()).toThrow("TLS");
});

it("rejects invalid GigaChat configuration without exposing credentials", () => {
  vi.stubEnv("LLM_PROVIDER", "gigachat");
  vi.stubEnv("GIGACHAT_CREDENTIALS", "private-secret");
  vi.stubEnv("GIGACHAT_BASE_URL", "http://example.invalid");
  expect(() => loadLlmConfig()).toThrow("HTTPS");
  expect(() => loadLlmConfig()).not.toThrow("private-secret");
  vi.stubEnv("GIGACHAT_BASE_URL", "https://api.giga.chat/v1");
  vi.stubEnv("GIGACHAT_CREDENTIALS", "");
  expect(() => loadLlmConfig()).toThrow("GIGACHAT_CREDENTIALS");
});

it("rejects unknown providers", () => {
  vi.stubEnv("LLM_PROVIDER", "typo");
  expect(() => loadLlmConfig()).toThrow("LLM_PROVIDER");
});

it.each(["https://127.0.0.1/v1", "https://evil.invalid/v1", "https://foundation-models.api.cloud.ru.evil.invalid/v1"])("rejects unapproved model endpoint %s", (url) => {
  vi.stubEnv("LLM_API_KEY", "private-secret");
  vi.stubEnv("LLM_MODEL", "test");
  vi.stubEnv("LLM_BASE_URL", url);
  expect(() => loadLlmConfig()).toThrow("HTTPS");
  expect(() => loadLlmConfig()).not.toThrow("private-secret");
});

it("rejects global TLS bypass", () => {
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  expect(() => loadLlmConfig()).toThrow("TLS");
});

it("rejects placeholder credentials without exposing values in the error", () => {
  vi.stubEnv("LLM_API_KEY", "");
  vi.stubEnv("LLM_MODEL", "");
  expect(() => loadLlmConfig()).toThrow("Укажите LLM_API_KEY");
});

it("rejects endpoints that could embed credentials or use unencrypted transport", () => {
  vi.stubEnv("LLM_API_KEY", "test-secret");
  vi.stubEnv("LLM_MODEL", "test-qwen");
  vi.stubEnv("LLM_BASE_URL", "http://example.invalid/v1");
  expect(() => loadLlmConfig()).toThrow("HTTPS");
  vi.stubEnv("LLM_BASE_URL", "https://user:password@example.invalid/v1");
  expect(() => loadLlmConfig()).toThrow("HTTPS");
});
