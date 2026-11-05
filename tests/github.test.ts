import { afterEach, expect, it, vi } from "vitest";
import { resolveGitHubHead } from "../src/deploy/github.js";
afterEach(() => vi.unstubAllGlobals());
it("pins a commit even when GitHub REST quota is exhausted", async () => {
  const sha = "a".repeat(40);
  const mock = vi.fn().mockResolvedValueOnce(new Response("quota", { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: `https://github.com/owner/repo/commit/${sha}.patch` } }))
    .mockResolvedValueOnce(new Response(`From ${sha} Mon Sep 17 00:00:00 2001\nSubject: test\n`));
  vi.stubGlobal("fetch", mock);
  expect(await resolveGitHubHead("owner", "repo", AbortSignal.timeout(1000))).toBe(sha);
  expect(mock.mock.calls[1]![1].redirect).toBe("manual");
});
it("rejects redirect to another host or repository", async () => {
  const mock = vi.fn().mockResolvedValueOnce(new Response("quota", { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/metadata" } }));
  vi.stubGlobal("fetch", mock);
  await expect(resolveGitHubHead("owner", "repo", AbortSignal.timeout(1000))).rejects.toThrow("ограничил");
  expect(mock).toHaveBeenCalledTimes(2);
});
