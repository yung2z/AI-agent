import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, writeFile, readFile, rm, realpath } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import tar from "tar-stream";
import { extractArchive, packSource, safeRelativePath } from "../src/sandbox/archive.js";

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
it("extracts only selected deployment files while retaining link rejection for selected paths", async () => {
  const file = await archive([{ name: "fixture-link", type: "symlink" }, { name: "compose.yaml", body: "services: {}" }]);
  await extractArchive(file, path.join(root, "selected"), { maxBytes: 1000, source: true, sourcePaths: new Set(["compose.yaml"]) });
  expect(await readFile(path.join(root, "selected", "compose.yaml"), "utf8")).toBe("services: {}");
  await expect(extractArchive(file, path.join(root, "unsafe"), { maxBytes: 1000, source: true, sourcePaths: new Set(["fixture-link"]) })).rejects.toThrow("Ссылки");
});
it("omits repository agent configuration links without following them", async () => {
  const file = await archive([{ name: ".agents/skills/framework", type: "symlink" },
    { name: ".claude/skills/framework", type: "symlink" }, { name: "app.py", body: "print('ok')" }]);
  await extractArchive(file, path.join(root, "source"), { maxBytes: 1000, source: true });
  expect(await readFile(path.join(root, "source", "app.py"), "utf8")).toBe("print('ok')");
  await expect(readFile(path.join(root, "source", ".agents", "skills", "framework"))).rejects.toThrow();
});
it("allows nested node_modules as regular artifact files", async () => {
  const name = "node_modules/a/node_modules/b/index.js";
  await extractArchive(await archive([{ name, body: "module.exports=1" }]), path.join(root, "out"), { maxBytes: 1000 });
  expect(await readFile(path.join(root, "out", name), "utf8")).toBe("module.exports=1");
});
it("rejects malicious artifact files and byte limits", async () => {
  await expect(extractArchive(await archive([{ name: ".env", body: "secret" }]), path.join(root, "out"), { maxBytes: 1000 })).rejects.toThrow();
});

it("preserves executable intent across Windows extraction while stripping setuid, setgid and foreign ownership", async () => {
  const input = tar.pack(), chunks: Buffer[] = [];
  const collected = (async () => { for await (const data of input) chunks.push(data); })();
  input.entry({ name: "repo/run.sh", mode: 0o6755, uid: 0, gid: 0 }, "#!/bin/sh\necho mode-ok\n"); input.finalize(); await collected;
  const inputFile = path.join(root, "executable.tar"); await writeFile(inputFile, Buffer.concat(chunks));
  const executables = new Set<string>(), snapshot = path.join(root, "snapshot");
  await extractArchive(inputFile, snapshot, { stripRoot: true, source: true, maxBytes: 1000, executablePaths: executables });
  expect([...executables]).toEqual(["run.sh"]);
  const output = path.join(root, "output.tar"); await packSource(snapshot, output, executables);
  const extracted = tar.extract(); const headers: { name: string; mode?: number; uid?: number; gid?: number }[] = [];
  extracted.on("entry", (header, stream, next) => { headers.push(header); stream.on("end", next); stream.resume(); });
  const finished = new Promise<void>((resolve, reject) => { extracted.on("finish", resolve); extracted.on("error", reject); });
  extracted.end(await readFile(output)); await finished;
  expect(headers).toMatchObject([{ name: "run.sh", mode: 0o755, uid: 1000, gid: 1000 }]);
});
