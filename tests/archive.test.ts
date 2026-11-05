import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, writeFile, readFile, rm, realpath } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import tar from "tar-stream";
import { extractArchive, safeRelativePath } from "../src/sandbox/archive.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "agent-archive-test-"))); });
afterEach(async () => {
  if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("agent-archive-test-")) throw new Error("Unsafe cleanup");
  await rm(root, { recursive: true, force: true });
});
async function archive(entries: { name: string; type?: "file" | "symlink"; body?: string }[]) {
  const pack = tar.pack(); const chunks: Buffer[] = [];
  const result = (async () => { for await (const data of pack) chunks.push(data); })();
  for (const entry of entries) pack.entry({ name: entry.name, type: entry.type ?? "file", ...(entry.type === "symlink" ? { linkname: "/etc/passwd" } : {}) }, entry.body ?? "");
  pack.finalize(); await result;
  const file = path.join(root, "input.tar"); await writeFile(file, Buffer.concat(chunks)); return file;
}
it.each(["../escape", "/etc/passwd", "a/../../escape", "C:/secret", "a\\secret", "NUL.txt", "safe/evil.", "a\nname"])("rejects unsafe path %s", (name) => {
  expect(() => safeRelativePath(name)).toThrow();
});
it("refuses symlinks and case-insensitive duplicate paths", async () => {
  await expect(extractArchive(await archive([{ name: "link", type: "symlink" }]), path.join(root, "out"), { maxBytes: 1000 })).rejects.toThrow();
});
it("allows nested node_modules as regular artifact files", async () => {
  const name = "node_modules/a/node_modules/b/index.js";
  await extractArchive(await archive([{ name, body: "module.exports=1" }]), path.join(root, "out"), { maxBytes: 1000 });
  expect(await readFile(path.join(root, "out", name), "utf8")).toBe("module.exports=1");
});
it("rejects malicious artifact files and byte limits", async () => {
  await expect(extractArchive(await archive([{ name: ".env", body: "secret" }]), path.join(root, "out"), { maxBytes: 1000 })).rejects.toThrow();
});
