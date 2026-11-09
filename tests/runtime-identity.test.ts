import { expect, it } from "vitest";
import { runtimeIdentity } from "../src/sandbox/runtime-identity.js";

it("provides a disabled non-root account for numeric runtime users while preserving image accounts", () => {
  const originalPasswd = "root:x:0:0:root:/root:/bin/sh\npostgres:x:999:999::/var/lib/postgresql:/bin/sh\n";
  const originalGroup = "root:x:0:\npostgres:x:999:\n";
  const result = runtimeIdentity(originalPasswd, originalGroup, 1000, 1000)!;
  expect(result.passwd).toContain(originalPasswd.trimEnd());
  expect(result.passwd).toContain("deployapp1000:!:1000:1000:Application:/tmp:/sbin/nologin");
  expect(result.group).toContain("deployapp1000:!:1000:");
  expect(runtimeIdentity(result.passwd, result.group, 1000, 1000)).toBeUndefined();
  expect(runtimeIdentity(originalPasswd, originalGroup, 999, 999)).toBeUndefined();
});
