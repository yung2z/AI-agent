import { afterEach, expect, it, vi } from "vitest";
import { loadLlmConfig } from "../src/config.js";

afterEach(() => vi.unstubAllEnvs());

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
