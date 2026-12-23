import { createHash } from "node:crypto";
import { z } from "zod";
import { assertInfrastructureTariff, infrastructureLineCost, INFRASTRUCTURE_PRICE_SOURCES, type InfrastructureTariff } from "../cloudru/infrastructure-pricing.js";
import { PostgresSpecSchema } from "../cloudru/postgres.js";
import { chargeKopecks } from "../cloudru/pricing.js";

// Owner configuration only; never populated from README or model output.
export const InfrastructureConfigSchema = z.strictObject({ projectId: z.uuid(),
  vm: z.strictObject({ availabilityZoneId:z.uuid(),subnetId:z.uuid(),flavorId:z.uuid(),imageId:z.uuid(),diskTypeId:z.uuid(),
    securityGroupIds:z.array(z.uuid()).min(1).max(8), diskGiB:z.number().int().min(10).max(100),
    cpu:z.number().int().min(1).max(8), memoryGiB:z.number().int().min(1).max(32), cpuGuarantee:z.enum(['10','30','100']),
  }),
  postgres: PostgresSpecSchema.extend({ cpu:z.number().int().min(1).max(16),memoryGiB:z.number().int().min(1).max(64),productType:z.enum(['standard','business']) }).optional(),
  maxMonthlyRub:z.number().int().positive().max(100000),
  egressReserveMiB:z.number().int().min(1).max(1048576),
});
export type InfrastructureConfig = z.infer<typeof InfrastructureConfigSchema>;
export interface InfrastructureEstimate { hours:number; lines:{name:string;kopecks:number}[]; totalKopecks:number; tariffDigest:string; assumptions:string[] }
export function estimateInfrastructure(input:InfrastructureConfig, computeInput:InfrastructureTariff, postgresInput:InfrastructureTariff|undefined,
  includePostgres:boolean, hours=744):InfrastructureEstimate {
  const config=InfrastructureConfigSchema.parse(input),compute=assertInfrastructureTariff(computeInput);
  if (compute.source!==INFRASTRUCTURE_PRICE_SOURCES.compute) throw new Error('Нужен тариф Compute.');
  if (!Number.isSafeInteger(hours)||hours<1||hours>8784) throw new Error('Недопустимый период сметы.');
  const name = config.vm.cpuGuarantee==='100' ? `Виртуальная машина ${config.vm.cpu}vCPU/${config.vm.memoryGiB}GB RAM`
    : `Виртуальная машина с гарантированной долей vCPU ${config.vm.cpuGuarantee}% ${config.vm.cpu}vCPU/${config.vm.memoryGiB}GB RAM`;
  const cost=(label:string,sku:string,quantity:number,unit:'шт.'|'ГБ'='шт.')=>({name:label,kopecks:infrastructureLineCost(compute,sku,unit,quantity,hours)});
  const lines=[cost('VM приложения',name,1),cost('Загрузочный диск SSD','Диск SSD NVMe',config.vm.diskGiB,'ГБ'),
    cost('Публичный IP','Аренда публичного IP адреса',1),cost('Резерв на привязку IP','Привязка публичного IP адреса',1)];
  const egress=compute.rates.find(r=>r.name==='Публичный IP адрес. Исходящий трафик.');
  if (!egress||egress.unit!=='МБ'||egress.period!=='час') throw new Error('Не подтверждён тариф исходящего трафика VM.');
  lines.push({name:'Резерв исходящего трафика',kopecks:chargeKopecks(egress.nanoRubles,BigInt(config.egressReserveMiB),1n)});
  const catalogs=[compute];
  if(includePostgres){
    if(!config.postgres||!postgresInput)throw new Error('Не задана конфигурация или тариф PostgreSQL.');
    const pg=config.postgres,tariff=assertInfrastructureTariff(postgresInput);catalogs.push(tariff);
    if(tariff.source!==INFRASTRUCTURE_PRICE_SOURCES.postgres||pg.subnetId!==config.vm.subnetId)throw new Error('БД и приложение должны находиться в утверждённой подсети.');
    if (pg.productType === 'standard' && pg.walGiB !== undefined)
      throw new Error('Тариф Стандарт использует общий диск PostgreSQL. Уберите отдельный walGiB из конфигурации владельца и повторите расчёт.');
    const kind=pg.productType==='standard'?'Стандарт':'Бизнес';
    lines.push({name:'PostgreSQL CPU',kopecks:infrastructureLineCost(tariff,`Вычислительные ресурсы Evolution Managed PostgreSQL тип ${kind} 1 vCPU`,'шт.',pg.cpu*pg.instances,hours)},
      {name:'PostgreSQL RAM',kopecks:infrastructureLineCost(tariff,`Вычислительные ресурсы Evolution Managed PostgreSQL тип ${kind} 1 ГБ RAM`,'шт.',pg.memoryGiB*pg.instances,hours)},
      {name:'PostgreSQL SSD',kopecks:infrastructureLineCost(tariff,'Хранилище на сетевых SSD дисках Evolution Managed PostgreSQL','ГБ',(pg.dataGiB+(pg.walGiB??0))*pg.instances,hours)});
  }
  const totalKopecks=lines.reduce((sum,line)=>sum+line.kopecks,0);
  if(!Number.isSafeInteger(totalKopecks))throw new Error('Сумма инфраструктуры слишком велика.');
  const tariffDigest=createHash('sha256').update(JSON.stringify(catalogs.map(({source,version,effectiveAt,rates})=>({source,version,effectiveAt,rates})))).digest('hex');
  return {hours,lines,totalKopecks,tariffDigest,assumptions:['IP оценён с резервом на аренду и привязку; фактическое начисление зависит от типа подключения.',
    'Исходящий трафик рассчитан в пределах указанного объёма, это не технический предел расходов.',
    'Хранение и передача образов Artifact Registry добавляются отдельной строкой общей сметы.',
    'Существующая внешняя БД оплачивается отдельно; её тариф не предполагается нулевым.']};
}
