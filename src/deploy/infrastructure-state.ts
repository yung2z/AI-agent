import { mkdir, open, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const ResourceSchema = z.strictObject({ kind: z.enum(["postgres", "vm"]),
  status: z.enum(["attempted", "identified", "ready"]), id: z.uuid().optional(), operationId: z.string().max(200).optional() });
export const InfrastructureStateSchema = z.strictObject({ version: z.literal(1), jobId: z.uuid(), projectId: z.uuid(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/), resources: z.array(ResourceSchema).max(2),
  stage: z.enum(["approved", "provisioning", "starting", "checking", "completed"]), updatedAt: z.iso.datetime() });
const StateSchema=InfrastructureStateSchema;
export type InfrastructureState = z.infer<typeof StateSchema>;
export type ResourceKind = z.infer<typeof ResourceSchema>["kind"];
type ResourceIdentity = { id: string; operationId?: string | undefined };

/** Caller holds the deployment lock. Only resource identities, never runtime values. */
export class InfrastructureJournal {
  private constructor(private readonly directory: string, private state: InfrastructureState) {}
  static async open(directory: string, binding: Pick<InfrastructureState, "jobId" | "projectId" | "planDigest">) {
    const initial = StateSchema.parse({ ...binding, version: 1, resources: [], stage: "approved", updatedAt: new Date().toISOString() });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let state = initial;
    try {
      const handle = await open(path.join(directory, "infrastructure.json"), "r");
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 16384) throw new Error("Недопустимый журнал инфраструктуры.");
        state = StateSchema.parse(JSON.parse(await handle.readFile("utf8")));
      } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (state.jobId !== binding.jobId || state.projectId !== binding.projectId || state.planDigest !== binding.planDigest)
      throw new Error("Журнал относится к другому заданию, проекту или утверждённому плану.");
    if (new Set(state.resources.map(r => r.kind)).size !== state.resources.length) throw new Error("Дубликаты в журнале инфраструктуры.");
    const journal = new InfrastructureJournal(directory, state);
    await journal.save();
    return journal;
  }
  snapshot(): InfrastructureState { return structuredClone(this.state); }
  private async save() {
    this.state.updatedAt = new Date().toISOString();
    const text = JSON.stringify(StateSchema.parse(this.state), null, 2);
    const temporary = path.join(this.directory, `infrastructure-${randomUUID()}.next`);
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path.join(this.directory, "infrastructure.json"));
  }
  async stage(stage: InfrastructureState["stage"]) { this.state.stage = stage; await this.save(); }
  async ready(kind: ResourceKind, id: string) {
    const resource = this.state.resources.find(r => r.kind === kind);
    if (!resource || resource.id !== id || resource.status === "attempted") throw new Error("Ресурс не подтверждён в журнале.");
    resource.status = "ready"; await this.save();
  }
  async ensure(kind: ResourceKind, operations: {
    find: () => Promise<ResourceIdentity | null>;
    verify: (id: string) => Promise<boolean>;
    create: () => Promise<ResourceIdentity>;
  }): Promise<ResourceIdentity> {
    const identity = z.object({ id: z.uuid(), operationId: z.string().max(200).optional() });
    let resource = this.state.resources.find(r => r.kind === kind);
    if (resource?.id) {
      if (!await operations.verify(resource.id)) throw new Error("Ранее созданный ресурс отсутствует или изменён. Автоматическое повторное создание запрещено.");
      return identity.parse(resource);
    }
    const existing = await operations.find();
    if (existing) {
      // Discovery alone cannot adopt a resource never recorded by this job.
      if (!resource) throw new Error("Найден ресурс без подтверждения попытки создания. Нужна проверка владельца.");
      const found = identity.parse(existing);
      resource.id = found.id; resource.operationId = found.operationId; resource.status = "identified";
      await this.save(); return found;
    }
    if (resource) throw new Error("Предыдущая попытка создания имеет неопределённый результат. Повтор создания запрещён; повторите сверку позже.");
    resource = { kind, status: "attempted" };
    this.state.resources.push(resource); this.state.stage = "provisioning";
    // Persist BEFORE the side effect. After a timeout or crash, only reconciliation is allowed.
    await this.save();
    const created = identity.parse(await operations.create());
    resource.id = created.id; resource.operationId = created.operationId; resource.status = "identified";
    await this.save(); return created;
  }
}
