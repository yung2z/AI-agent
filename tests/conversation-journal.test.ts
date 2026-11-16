import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createConversationJournal, readConversationJournal } from "../src/deploy/conversation-journal.js";

it("keeps a long cancelled conversation locally and redacts credentials per message", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-conversation-test-"));
  try {
    const journal = await createConversationJournal("https://github.com/owner/project", directory);
    const messages = Array.from({ length: 20 }, (_, index) => ({ role: "user" as const, content: `Ответ ${index} ${"данные ".repeat(100)}` }));
    await journal.record([...messages, { role: "user", content: "Bearer secret-for-test-12345" }], null);
    await journal.finish("cancelled");
    const saved = await readConversationJournal(journal.id, directory);
    expect(saved.status).toBe("cancelled");
    expect(saved.messages).toHaveLength(21);
    expect(saved.messages[0]!.content).toContain("Ответ 0");
    const raw = await readFile(path.join(directory, `${journal.id}.json`), "utf8");
    expect(raw).not.toContain("secret-for-test-12345");
    expect(raw.length).toBeGreaterThan(8000);
  } finally {
    if (path.dirname(directory) !== tmpdir() || !path.basename(directory).startsWith("agent-conversation-test-")) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
