import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJournal } from "./jobs.js";
import { redactDiagnosticLog } from "./diagnostics.js";
import { deploymentSettings } from "./settings.js";
import type { ConversationMessage, IntentProposal } from "./deployment-intent.js";

const root = path.resolve(".deploy-agent/conversations");
export async function createConversationJournal(source: string, directory = root) {
  const id = randomUUID(), filename = path.join(directory, `${id}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const state = { id, source, createdAt: Date.now(), updatedAt: Date.now(), status: "analyzing",
    messages: [] as ConversationMessage[], proposal: null as IntentProposal | null };
  const save = async () => {
    state.updatedAt = Date.now();
    const sanitized = JSON.parse(JSON.stringify(state, (_key, value) => typeof value === "string" ? redactDiagnosticLog(value, deploymentSettings()) : value));
    await writeJournal(filename, sanitized);
  };
  await save();
  return { id,
    async record(messages: ConversationMessage[], proposal: IntentProposal | null) {
      state.messages = messages; state.proposal = proposal; state.status = "discussing"; await save();
    },
    async finish(status: "accepted" | "cancelled" | "failed") { state.status = status; await save(); },
  };
}

export async function readConversationJournal(id: string, directory = root) {
  const filename = path.join(directory, `${z.uuid().parse(id)}.json`);
  if ((await stat(filename)).size > 512 * 1024) throw new Error("Диалог превышает 512 КиБ.");
  const record = JSON.parse(await readFile(filename, "utf8"));
  return z.object({ id: z.uuid(), source: z.string(), status: z.string(), messages: z.array(z.object({
    role: z.enum(["user", "assistant"]), content: z.string(),
  })) }).parse(record);
}
