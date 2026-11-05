import { afterEach, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import { isPublicAddress, resolveHealthAddresses } from "../src/deploy/health.js";
afterEach(() => vi.unstubAllGlobals());
const fakeResolver = vi.fn().mockResolvedValue([{ address: "198.18.0.1", family: 4 }, { address: "2001:2::1", family: 6 }]) as typeof lookup;

it("rejects benchmark, documentation and transition IPv6 addresses", () => {
  for (const ip of ["2001:2::1", "2001:0002::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1"]) expect(isPublicAddress(ip)).toBe(false);
  expect(isPublicAddress("2606:4700::1111")).toBe(true);
});
it("resolves VPN fake IP through fixed DoH only for Cloud.ru app domains and still validates public addresses", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "37.44.197.215" }] })));
  vi.stubGlobal("fetch", fetchMock);
  expect(await resolveHealthAddresses("agent-example.containerapps.ru", AbortSignal.timeout(5000), fakeResolver))
    .toEqual([{ address: "37.44.197.215", family: 4 }]);
  const [url, options] = fetchMock.mock.calls[0]!;
  expect(url.origin).toBe("https://dns.google"); expect(options.redirect).toBe("error"); expect(options.headers).toBeUndefined();
  await expect(resolveHealthAddresses("untrusted.example.com", AbortSignal.timeout(5000), fakeResolver)).rejects.toThrow("заблокировал");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("never accepts private addresses returned by DoH", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "169.254.169.254" }] }))));
  await expect(resolveHealthAddresses("agent-example.containerapps.ru", AbortSignal.timeout(5000), fakeResolver)).rejects.toThrow("заблокировал");
});
