import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { requiredRuntimeVariables } from "../src/deploy/runtime-requirements.js";

it("finds explicit required startup secrets without treating optional defaults as required", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-required-env-"));
  try {
    await writeFile(path.join(directory, "index.js"), `const JWT_SECRET = process.env.JWT_SECRET;
      const PORT = process.env.PORT || 5000;
      if (!JWT_SECRET) { throw new Error('missing secret'); }
      throw new Error('this source must never execute');`);
    expect(await requiredRuntimeVariables(directory)).toEqual(["JWT_SECRET"]);
  } finally {
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("agent-required-env-")) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
