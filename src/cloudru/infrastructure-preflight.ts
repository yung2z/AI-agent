import { open } from "node:fs/promises";
import { z } from "zod";
import type { CloudruConfig } from "./config.js";
import { InfrastructureApi } from "./infrastructure-api.js";
import { InfrastructureConfigSchema, type InfrastructureConfig } from "../deploy/infrastructure-cost.js";

export async function loadInfrastructureConfig():Promise<InfrastructureConfig> {
  const filename=process.env.CLOUDRU_INFRASTRUCTURE_FILE;
  if(!filename)throw new Error('Для VM/PostgreSQL задайте CLOUDRU_INFRASTRUCTURE_FILE с утверждёнными ресурсами и подсетью.');
  const file=await open(filename,'r');
  try {if((await file.stat()).size>32768)throw new Error('Конфигурация инфраструктуры превышает 32 КиБ.');
    return InfrastructureConfigSchema.parse(JSON.parse(await file.readFile('utf8')));
  }finally{await file.close();}
}
/** Verify billed characteristics against the provider, not just owner-supplied price labels. */
export async function verifyInfrastructure(config:CloudruConfig, input:InfrastructureConfig, includePostgres:boolean,signal:AbortSignal,request:typeof fetch=fetch) {
  const owner=InfrastructureConfigSchema.parse(input);
  if(owner.projectId!==config.projectId)throw new Error('Проект инфраструктуры не совпадает с проектом агента.');
  const api=new InfrastructureApi(config,'compute',request),vm=owner.vm;
  const zones=z.array(z.object({availability_zone_id:z.uuid(),enabled:z.boolean()}));
  const [rawFlavor,rawImage,rawSubnet,rawDisk]=await Promise.all([
    api.call('GET',`/api/v1/flavors/${vm.flavorId}`,signal),api.call('GET',`/api/v1/images/${vm.imageId}`,signal),
    api.call('GET',`/api/v1/subnets/${vm.subnetId}`,signal),api.call('GET',`/api/v1/disk-types/${vm.diskTypeId}`,signal),
  ]);
  const flavor=z.object({id:z.uuid(),cpu:z.number(),ram:z.number(),gpu:z.number(),oversubscription:z.string(),
    flavor_type:z.object({is_spot:z.boolean().optional(),name:z.string(),old_name:z.string()}),availability_zones:zones}).safeParse(rawFlavor);
  const image=z.object({id:z.uuid(),name:z.string(),public:z.boolean(),min_disk:z.number(),availability_zones:zones}).safeParse(rawImage);
  const subnet=z.object({id:z.uuid(),project:z.object({id:z.uuid()}),availability_zone:z.object({id:z.uuid()}),subnet_address:z.string()}).safeParse(rawSubnet);
  const disk=z.object({id:z.uuid(),name:z.string(),min_size:z.number(),max_size:z.number().optional(),availability_zones:zones}).safeParse(rawDisk);
  const ratio={'100':'1:1','30':'1:3','10':'1:10'}[vm.cpuGuarantee];
  if(!flavor.success||flavor.data.id!==vm.flavorId||flavor.data.cpu!==vm.cpu||flavor.data.ram!==vm.memoryGiB||flavor.data.gpu!==0||flavor.data.oversubscription!==ratio||flavor.data.flavor_type.is_spot||flavor.data.flavor_type.old_name!=='general'||/spot/i.test(flavor.data.flavor_type.name))
    throw new Error('Фактическая конфигурация VM не совпадает со сметой.');
  if(!image.success||image.data.id!==vm.imageId||!image.data.public||!/ubuntu|debian/i.test(image.data.name)||image.data.min_disk>vm.diskGiB)
    throw new Error('Для запуска требуется проверенный публичный образ Ubuntu/Debian и достаточный диск.');
  if(!subnet.success||subnet.data.id!==vm.subnetId||subnet.data.project.id!==config.projectId||subnet.data.availability_zone.id!==vm.availabilityZoneId)
    throw new Error('Подсеть не принадлежит выбранному проекту и зоне.');
  if(!disk.success||disk.data.id!==vm.diskTypeId||!/ssd|nvme/i.test(disk.data.name)||disk.data.min_size>vm.diskGiB||(disk.data.max_size!==undefined&&disk.data.max_size<vm.diskGiB))
    throw new Error('Тип и размер диска не подтверждены для сметы.');
  for(const resource of [flavor.data,image.data,disk.data])if(!resource.availability_zones.some(zone=>zone.availability_zone_id===vm.availabilityZoneId&&zone.enabled))throw new Error('Ресурс недоступен в выбранной зоне.');
  const publicPorts=new Set<number>();
  for(const groupId of vm.securityGroupIds){
    const group=z.object({id:z.uuid(),project:z.object({id:z.uuid()})}).safeParse(await api.call('GET',`/api/v1/security-groups/${groupId}`,signal));
    if(!group.success||group.data.id!==groupId||group.data.project.id!==config.projectId)throw new Error('Группа безопасности не принадлежит выбранному проекту.');
    const rules=z.object({items:z.array(z.object({direction:z.string(),ether_type:z.string(),ip_protocol:z.string(),port_range:z.string(),remote_ip_prefix:z.string().nullish(),state:z.string()})),total:z.number()}).safeParse(
      await api.call('GET',`/api/v1/security-groups/${groupId}/rules`,signal));
    if(!rules.success||rules.data.total>rules.data.items.length)throw new Error('Не удалось полностью проверить сетевые правила VM.');
    for(const rule of rules.data.items){
      if(rule.direction!=='ingress'||rule.ether_type!=='IPv4'||rule.remote_ip_prefix!=='0.0.0.0/0'||rule.state!=='created')continue;
      if(!['tcp','any'].includes(rule.ip_protocol))continue;
      const range=/^(\d+):(\d+)$/.exec(rule.port_range);
      for(const port of [80,443])if(rule.port_range==='any'||range&&port>=Number(range[1])&&port<=Number(range[2]))publicPorts.add(port);
    }
  }
  if(!publicPorts.has(80)||!publicPorts.has(443))throw new Error('Для сайта и выпуска HTTPS-сертификата нужны входящие TCP 80 и 443 в выбранной группе безопасности.');
  if(includePostgres){
    const pg=owner.postgres;if(!pg||pg.subnetId!==vm.subnetId)throw new Error('Не задана совместимая конфигурация PostgreSQL.');
    const client=new InfrastructureApi(config,'postgresql',request);
    const specs=z.object({specifications:z.array(z.object({id:z.uuid(),cpu:z.number(),memory:z.number(),max_hosts:z.number(),min_storage_gb:z.number(),deployment_mode:z.enum(['STANDARD','BUSINESS'])}))}).safeParse(
      await client.call('GET',`/v1/specifications?version_name=${pg.version}&product_type=postgres`,signal));
    const chosen=specs.success?specs.data.specifications.find(spec=>spec.id===pg.specificationId):undefined;
    const expectedMode=pg.productType==='standard'?'STANDARD':'BUSINESS';
    if(!chosen||chosen.deployment_mode!==expectedMode||chosen.cpu!==pg.cpu||chosen.memory!==pg.memoryGiB||pg.instances>chosen.max_hosts||pg.dataGiB<chosen.min_storage_gb)throw new Error('Фактическая конфигурация PostgreSQL не совпадает со сметой.');
  }
  return {subnetCidr:subnet.data.subnet_address};
}
