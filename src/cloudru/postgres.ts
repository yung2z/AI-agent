import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { InfrastructureApi } from "./infrastructure-api.js";

// Official specification: docs/api/specs/paas-postgresql/ug/_specs/openapi-postgresql.yaml.
export const PostgresSpecSchema = z.strictObject({ subnetId: z.uuid(), specificationId: z.uuid(),
  version: z.string().regex(/^\d{2}$/), dataGiB: z.number().int().min(10).max(1000),
  walGiB: z.number().int().min(1).max(1000).optional(), instances: z.number().int().min(1).max(3),
  database: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/) });
export type PostgresSpec = z.infer<typeof PostgresSpecSchema>;
const ClusterSchema = z.object({ id: z.uuid(), name: z.string(), description: z.string(), project_id: z.uuid(),
  status: z.string(), health: z.string().optional(), subnet_ids: z.array(z.uuid()),
  connection_string: z.string().optional() });
export type PostgresCluster = z.infer<typeof ClusterSchema>;
export function postgresPayload(projectId: string, specInput: PostgresSpec, jobId: string) {
  z.uuid().parse(projectId); z.uuid().parse(jobId);
  const spec = PostgresSpecSchema.parse(specInput);
  return { name: `agent-${jobId}`, description: `deploy-agent-job:${jobId}`, project_id: projectId,
    version: spec.version, instances: spec.instances, subnet_ids: [spec.subnetId], specification_id: spec.specificationId,
    storage: { pg_data_gb: spec.dataGiB, ...(spec.walGiB === undefined ? {} : { pg_wal_gb: spec.walGiB }) }, initial_database: "deploy_bootstrap" };
}
export class CloudruPostgres {
  private api: InfrastructureApi;
  constructor(private readonly config: CloudruConfig, request: typeof fetch = fetch) { this.api = new InfrastructureApi(config, "postgresql", request); }
  private owned(value: unknown, jobId: string): PostgresCluster {
    const cluster = ClusterSchema.safeParse(value);
    if (!cluster.success || cluster.data.project_id !== this.config.projectId || cluster.data.name !== `agent-${jobId}` || cluster.data.description !== `deploy-agent-job:${jobId}`)
      throw new Error("Кластер PostgreSQL не принадлежит заданию или формат API изменился.");
    return cluster.data;
  }
  async getOwned(id: string, jobId: string, signal: AbortSignal): Promise<PostgresCluster | null> {
    z.uuid().parse(id); z.uuid().parse(jobId);
    const value = await this.api.call("GET", `/v1/clusters/${id}`, signal, undefined, true);
    return value === null ? null : this.owned(value, jobId);
  }
  async findOwned(jobId: string, signal: AbortSignal): Promise<PostgresCluster | null> {
    z.uuid().parse(jobId);
    let token = "", result: PostgresCluster | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const query = new URLSearchParams({ project_id: this.config.projectId, page_size: "100", ...(token ? { page_token: token } : {}) });
      const data = z.object({ clusters: z.array(z.unknown()).default([]), next_page_token: z.string().default("") }).safeParse(
        await this.api.call("GET", `/v1/clusters?${query}`, signal));
      if (!data.success) throw new Error("Не удалось проверить список кластеров PostgreSQL.");
      for (const candidate of data.data.clusters) {
        const name = z.object({ name: z.string() }).safeParse(candidate);
        if (!name.success) throw new Error("Недопустимый ответ списка кластеров.");
        if (name.data.name === `agent-${jobId}`) {
          if (result) throw new Error("Дубликаты PostgreSQL: создание запрещено.");
          result = this.owned(candidate, jobId);
        }
      }
      token = data.data.next_page_token;
      if (!token) return result;
      if (seen.has(token)) break;
      seen.add(token);
    }
    throw new Error("Не удалось полностью проверить список кластеров PostgreSQL.");
  }
  async create(spec: PostgresSpec, jobId: string, signal: AbortSignal) {
    const payload = postgresPayload(this.config.projectId, spec, jobId);
    if (await this.findOwned(jobId, signal)) throw new Error("PostgreSQL уже существует; восстановите задание.");
    const operation = z.object({ id: z.string().min(1), resource_id: z.uuid(), done: z.boolean().optional(),
      error: z.object({ code: z.number().optional() }).optional() }).safeParse(await this.api.call("POST", "/v1/clusters", signal, payload));
    if (!operation.success) throw new Error("Создание PostgreSQL не подтверждено. Сверьте состояние перед повтором.");
    if (operation.data.error?.code) throw new Error("Cloud.ru сообщил об ошибке создания PostgreSQL. Требуется сверка состояния.");
    return { operationId: operation.data.id, clusterId: operation.data.resource_id };
  }
  async operationFailure(operationId: string, signal: AbortSignal): Promise<string> {
    const id = z.uuid().parse(operationId);
    const operation = z.object({error:z.object({code:z.number().int(), message:z.string().optional()}).optional()})
      .parse(await this.api.call("GET", `/v1/operations/${id}`, signal));
    if (operation.error?.message === "acquire_quota failed")
      return "Cloud.ru не смог выделить квоту. Проверьте квоты Managed PostgreSQL в проекте или передайте номер операции поддержке.";
    return operation.error ? `Cloud.ru сообщил код ${operation.error.code}. Укажите номер операции при обращении в поддержку.` : "";
  }
  async createUser(clusterId: string, jobId: string, name: string, password: string, signal: AbortSignal): Promise<void> {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(name) || password.length < 16 || password.length > 128 || /[\r\n\x00]/.test(password)) throw new Error("Недопустимые параметры пользователя БД.");
    const cluster = await this.getOwned(clusterId, jobId, signal);
    if (!cluster || cluster.status !== "READY") throw new Error("Кластер PostgreSQL ещё не готов.");
    await this.api.call("POST", `/v1/clusters/${clusterId}/users`, signal, { cluster_id: clusterId, name, password });
  }
  async configureApplicationDatabase(clusterId: string, jobId: string, database: string, password: string, signal: AbortSignal): Promise<void> {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(database) || database === "deploy_bootstrap" || password.length < 16 || password.length > 128 || /[\r\n\x00]/.test(password)) throw new Error("Недопустимые параметры базы приложения.");
    const cluster = await this.getOwned(clusterId, jobId, signal);
    if (!cluster || cluster.status !== "READY") throw new Error("Кластер PostgreSQL ещё не готов.");
    const name = "deploy_app";
    const user = await this.api.call("GET", `/v1/clusters/${clusterId}/users/${name}`, signal, undefined, true);
    if (user === null) await this.createUser(clusterId, jobId, name, password, signal);
    else {
      if (!z.object({ name: z.literal(name) }).safeParse(user).success) throw new Error("Пользователь PostgreSQL не подтверждён.");
      await this.api.call("PUT", `/v1/clusters/${clusterId}/users/${name}`, signal, { cluster_id: clusterId, name, password });
    }
    const existing = await this.api.call("GET", `/v1/clusters/${clusterId}/databases/${database}`, signal, undefined, true);
    if (existing === null) await this.api.call("POST", `/v1/clusters/${clusterId}/databases`, signal, { cluster_id: clusterId, name: database, owner: name });
    else if (!z.object({ name: z.literal(database), owner: z.literal(name) }).safeParse(existing).success)
      throw new Error("База приложения принадлежит другому пользователю. Автоматическое изменение владельца запрещено.");
  }
  // No automatic cluster deletion: database data survives deployment failures.
}
