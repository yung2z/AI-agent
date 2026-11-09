import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { InfrastructureApi } from "./infrastructure-api.js";

// Verified against Cloud.ru compute OpenAPI, POST /api/v1.1/vms (2026-11-08).
export const VmSpecSchema = z.strictObject({
  availabilityZoneId: z.uuid(), subnetId: z.uuid(), flavorId: z.uuid(), imageId: z.uuid(), diskTypeId: z.uuid(),
  diskGiB: z.number().int().min(10).max(100), securityGroupIds: z.array(z.uuid()).min(1).max(8),
  sshPublicKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [a-zA-Z0-9@._-]+)?$/),
  cloudInit: z.string().startsWith("#cloud-config\n").max(65536),
});
export type VmSpec = z.infer<typeof VmSpecSchema>;
const VmRecordSchema = z.object({
  id: z.uuid(), name: z.string(), description: z.string(), state: z.string(),
  project: z.object({ id: z.uuid() }), availability_zone: z.object({ id: z.uuid() }),
  disks: z.array(z.object({ id: z.uuid(), name: z.string(), primary: z.boolean() })),
  interfaces: z.array(z.object({ id: z.uuid(), type: z.string(), state:z.enum(['created','error','error_creating','error_deleting','creating','deleting','updating']), ip_address: z.string(),
    subnet: z.object({ id: z.uuid() }).nullish(),
    floating_ip: z.object({ id: z.uuid(), state:z.enum(['available','in_use','error','error_creating','error_deleting','creating','deleting','updating','attaching','detaching']),
      ip_address: z.string().optional() }).nullish() })),
});
export type VmRecord = z.infer<typeof VmRecordSchema>;
export function vmPayload(projectId: string, input: VmSpec, jobId: string) {
  z.uuid().parse(projectId); z.uuid().parse(jobId);
  const spec = VmSpecSchema.parse(input);
  return [{ project_id: projectId, availability_zone_id: spec.availabilityZoneId,
    name: `agent-${jobId}`, description: `deploy-agent-job:${jobId}`, flavor_id: spec.flavorId, image_id: spec.imageId,
    interfaces: [{ type: "regular", subnet_id: spec.subnetId, security_groups: spec.securityGroupIds, new_external_ip: true }],
    disks: [{ name: `agent-${jobId}-boot`, disk_type_id: spec.diskTypeId, size: spec.diskGiB }],
    cloud_init: Buffer.from(spec.cloudInit,'utf8').toString('base64') }];
}
export class CloudruVirtualMachines {
  private api: InfrastructureApi;
  constructor(private readonly config: CloudruConfig, request: typeof fetch = fetch) { this.api = new InfrastructureApi(config, "compute", request); }
  private owned(value: unknown, jobId: string): VmRecord {
    const result = VmRecordSchema.safeParse(value);
    if (!result.success || result.data.project.id !== this.config.projectId || result.data.name !== `agent-${jobId}` || result.data.description !== `deploy-agent-job:${jobId}`)
      throw new Error("VM не принадлежит заданию или формат API изменился.");
    return result.data;
  }
  async getOwned(id: string, jobId: string, signal: AbortSignal): Promise<VmRecord | null> {
    z.uuid().parse(id); z.uuid().parse(jobId);
    const value = await this.api.call("GET", `/api/v1/vms/${id}`, signal, undefined, true);
    return value === null ? null : this.owned(value, jobId);
  }
  async findOwned(jobId: string, signal: AbortSignal): Promise<VmRecord | null> {
    z.uuid().parse(jobId);
    const page = z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string() })), total: z.number().int().nonnegative() }).safeParse(
      await this.api.call("GET", `/api/v1/vms?project_id=${this.config.projectId}&name=agent-${jobId}&limit=100`, signal));
    if (!page.success || page.data.total > 100) throw new Error("Не удалось однозначно проверить существование VM.");
    const matches = page.data.items.filter(vm => vm.name === `agent-${jobId}`);
    if (matches.length > 1) throw new Error("Обнаружены дубликаты VM; автоматическое создание запрещено.");
    return matches[0] ? this.getOwned(matches[0].id, jobId, signal) : null;
  }
  async create(spec: VmSpec, jobId: string, signal: AbortSignal): Promise<VmRecord> {
    const body = vmPayload(this.config.projectId, spec, jobId);
    if (await this.findOwned(jobId, signal)) throw new Error("VM уже существует; используйте восстановление задания.");
    // No automatic POST retry. A timeout may mean the provider accepted the operation.
    const response = await this.api.call("POST", "/api/v1.1/vms", signal, body);
    if (!Array.isArray(response) || response.length !== 1) throw new Error("Не подтверждён результат создания VM. Требуется сверка состояния.");
    return this.owned(response[0], jobId);
  }
  async removeOwned(id: string, jobId: string, signal: AbortSignal, expected?:{diskIds:string[];publicIpIds:string[]}): Promise<void> {
    const vm = await this.getOwned(id, jobId, signal);
    if (!vm) return;
    if(vm.state==='deleting')return;
    // Do not delete attached data disks or database resources, even when a job fails.
    const boot = vm.disks.filter(d => d.primary && d.name === `agent-${jobId}-boot`);
    if (boot.length !== 1 || vm.disks.length !== 1) throw new Error("VM содержит непроверенные диски; автоматическое удаление запрещено.");
    const publicIpIds=vm.interfaces.flatMap(i=>i.floating_ip?[i.floating_ip.id]:[]);
    if(publicIpIds.length&&(!expected||JSON.stringify([...expected.publicIpIds].sort())!==JSON.stringify([...publicIpIds].sort())))throw new Error('Публичные IP не подтверждены исходным отчётом. Удаление запрещено.');
    if(expected&&JSON.stringify([...expected.diskIds].sort())!==JSON.stringify(vm.disks.map(d=>d.id).sort()))throw new Error('Диски изменились после запуска. Удаление запрещено.');
    await this.api.call("DELETE", `/api/v1/vms/${id}`, signal, {
      delete_attachments: { disk_ids: [boot[0]!.id], external_ips: vm.interfaces.flatMap(i => i.floating_ip ? [i.floating_ip.id] : []) },
    });
  }
}
