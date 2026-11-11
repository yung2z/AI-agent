import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CloudruConfig } from "../cloudru/config.js";
import { loadInfrastructureConfig, verifyInfrastructure } from "../cloudru/infrastructure-preflight.js";
import { fetchInfrastructureTariffs } from "../cloudru/infrastructure-pricing.js";
import { loadManagedDatabasePassword, prepareVmIdentity, pinVmHost } from "../cloudru/vm-bootstrap.js";
import { startVmRuntime, vmBootstrapReady } from "../cloudru/vm-runtime.js";
import { CloudruPostgres } from "../cloudru/postgres.js";
import { estimateInfrastructure } from "./infrastructure-cost.js";
import { provisionInfrastructure } from "./infrastructure-provision.js";
import { healthyVm, isPublicAddress } from "./health.js";
import type { DeploymentSettings } from "./settings.js";
import { fetchPriceCatalog, chargeKopecks } from "../cloudru/pricing.js";
import { loadDeploymentPolicy } from "../security/deployment-policy.js";
import { assertPeriodBudget } from "./user-budget.js";

export interface ManagedReview { jobId:string; projectId:string; subnetId:string; databaseMode:'existing'|'managed';
  periodHours?:number; periodKopecks?:number;
  monthlyKopecks:number; oneTimeKopecks:number; lines:{name:string;kopecks:number}[]; assumptions:string[]; planDigest:string; migrationCommand?:string }
export async function deployManagedApplication(input:{jobId:string;directory:string;config:CloudruConfig;settings:DeploymentSettings;
  image:string;snapshotHash:string;monthlyBudgetRub?:number;signal:AbortSignal;
  approve:(review:ManagedReview,signal:AbortSignal)=>Promise<boolean>;
  publish:(target:string)=>Promise<string>;onStep?:(message:string)=>void;beforeCreate?:()=>Promise<void> }) {
  const {settings,config,signal}=input;
  if(!settings.database)throw new Error('Не выбрана база приложения.');
  const owner=await loadInfrastructureConfig();
  const managed=settings.database.mode==='managed';
  await verifyInfrastructure(config,owner,managed,signal);
  const policy=await loadDeploymentPolicy(config);
  if(!policy.allowedProjectIds.includes(config.projectId)||!policy.allowedRegistries.includes(config.registry))throw new Error('Политика запрещает проект или реестр инфраструктуры.');
  const tariffs=await fetchInfrastructureTariffs(signal),registry=await fetchPriceCatalog(signal);
  const infrastructure=estimateInfrastructure(owner,tariffs.compute,tariffs.postgres,managed);
  const registryStorage=chargeKopecks(registry.registryPremium.nanoRubles,512n*744n,1024n);
  const registryPull=chargeKopecks(registry.registryEgress.nanoRubles,512n,1024n);
  const total=infrastructure.totalKopecks+registryStorage;
  const maximum=Math.min(owner.maxMonthlyRub,policy.maxMonthlyInfrastructureRub,input.monthlyBudgetRub??Infinity);
  if(total+registryPull>maximum*100)throw new Error('VM и база превышают утверждённый месячный бюджет.');
  const periodHours = settings.budget?.periodHours ?? 744;
  const period = estimateInfrastructure(owner,tariffs.compute,tariffs.postgres,managed,periodHours);
  const periodRegistryStorage = chargeKopecks(registry.registryPremium.nanoRubles,512n*BigInt(periodHours),1024n);
  const periodTotal = period.totalKopecks + periodRegistryStorage;
  assertPeriodBudget(periodTotal + registryPull, settings.budget);
  const registryIdentity=(catalog:typeof registry)=>[catalog.registryPremium,catalog.registryEgress].map(({nanoRubles,unit,source,version,effectiveAt})=>({nanoRubles,unit,source,version,effectiveAt}));
  const authorization={owner,policy,infrastructure,registry:registryIdentity(registry),registryPull,snapshotHash:input.snapshotHash,image:input.image,
    settings,jobId:input.jobId,projectId:config.projectId,monthlyBudgetRub:input.monthlyBudgetRub};
  const digest=createHash('sha256').update(JSON.stringify(authorization)).digest('hex');
  const review:ManagedReview={jobId:input.jobId,projectId:config.projectId,subnetId:owner.vm.subnetId,databaseMode:settings.database.mode,
    monthlyKopecks:total,oneTimeKopecks:registryPull,periodHours,periodKopecks:periodTotal,lines:[...period.lines,{name:'Хранение образа',kopecks:periodRegistryStorage}],
    assumptions:infrastructure.assumptions,planDigest:digest,...(settings.database.migrationCommand?{migrationCommand:settings.database.migrationCommand}:{})};
  await writeFile(path.join(input.directory,'infrastructure-review.json'),JSON.stringify(review,null,2),{mode:0o600});
  if(!await input.approve(review,signal))return {status:'cancelled' as const};
  const authorize=async()=>{
    const current=await loadInfrastructureConfig(),currentPolicy=await loadDeploymentPolicy(config),rates=await fetchInfrastructureTariffs(signal),currentRegistry=await fetchPriceCatalog(signal);
    const cost=estimateInfrastructure(current,rates.compute,rates.postgres,managed);
    if(JSON.stringify(current)!==JSON.stringify(owner)||JSON.stringify(currentPolicy)!==JSON.stringify(policy)||cost.tariffDigest!==infrastructure.tariffDigest||JSON.stringify(registryIdentity(currentRegistry))!==JSON.stringify(registryIdentity(registry)))
      throw new Error('Конфигурация, политика или тариф изменились после подтверждения.');
    return digest;
  };
  await authorize();
  const identity=await prepareVmIdentity(input.directory,signal);
  const image=await input.publish(`${config.registry}/agent-${input.jobId}:snapshot`);
  const vmConfig=owner.vm;
  const resourceBindingDigest=createHash('sha256').update(JSON.stringify({jobId:input.jobId,projectId:config.projectId,vm:owner.vm,postgres:managed?owner.postgres:null})).digest('hex');
  const resources=await provisionInfrastructure({directory:input.directory,jobId:input.jobId,approvedDigest:digest,resourceBindingDigest,config,
    vm:{availabilityZoneId:vmConfig.availabilityZoneId,subnetId:vmConfig.subnetId,flavorId:vmConfig.flavorId,imageId:vmConfig.imageId,
      diskTypeId:vmConfig.diskTypeId,diskGiB:vmConfig.diskGiB,securityGroupIds:vmConfig.securityGroupIds,
      sshPublicKey:identity.clientPublicKey,cloudInit:identity.cloudInit},
    ...(managed&&owner.postgres?{postgres:{subnetId:owner.postgres.subnetId,specificationId:owner.postgres.specificationId,
      version:owner.postgres.version,dataGiB:owner.postgres.dataGiB,instances:owner.postgres.instances,database:owner.postgres.database,
      ...(owner.postgres.walGiB===undefined?{}:{walGiB:owner.postgres.walGiB})}}:{}),authorize,signal,
    ...(input.beforeCreate?{beforeCreate:input.beforeCreate}:{}),
    ...(input.onStep?{onStep:input.onStep}:{})});
  const host=resources.vm.interfaces.map(i=>i.floating_ip?.ip_address).find((ip):ip is string=>Boolean(ip&&isPublicAddress(ip)));
  if(!host)throw new Error('Публичный адрес VM ещё не назначен. Ресурсы сохранены для восстановления.');
  const env={...settings.env};
  if(managed){
    if(!resources.postgres?.connection_string||!owner.postgres)throw new Error('Не подтверждён адрес PostgreSQL.');
    let connection:URL;
    try {connection=new URL(resources.postgres.connection_string);}catch{throw new Error('Недопустимый адрес PostgreSQL от провайдера.');}
    if(!['postgres:','postgresql:'].includes(connection.protocol)||!connection.hostname)throw new Error('Не подтверждён протокол БД.');
    const password=await loadManagedDatabasePassword(input.directory);
    await new CloudruPostgres(config).configureApplicationDatabase(resources.postgres.id,input.jobId,owner.postgres.database,password,signal);
    connection.username='deploy_app';connection.password=password;connection.pathname=`/${owner.postgres.database}`;
    env[settings.database.connectionVariable]=connection.toString();
  }else if(!env[settings.database.connectionVariable])throw new Error('Не задано подключение существующей БД.');
  const knownHostsFile=await pinVmHost(input.directory,host,identity.hostPublicKey);
  const deadline=Date.now()+10*60_000;
  const ssh={host,identityFile:identity.identityFile,knownHostsFile};
  let ready=false;
  while(Date.now()<deadline){
    signal.throwIfAborted();
    if(await vmBootstrapReady(ssh,signal)){ready=true;break;}
    await delay(5000,undefined,{signal});
  }
  if(!ready)throw new Error('VM ещё не готова к запуску по SSH. Ресурсы сохранены.');
  await startVmRuntime(ssh,config,image,input.jobId,{...settings,env},vmConfig.cpu,vmConfig.memoryGiB*1024,signal);
  await resources.journal.stage('checking');
  const healthDeadline=Date.now()+180000;
  while(Date.now()<healthDeadline){
    if(await healthyVm(host,settings.healthPath,signal)){
      await resources.journal.stage('completed');
      return {status:'completed' as const,url:`https://${host}.sslip.io`,image,review,vmId:resources.vm.id,
        vmAttachmentIds:{diskIds:resources.vm.disks.map(disk=>disk.id),publicIpIds:resources.vm.interfaces.flatMap(i=>i.floating_ip?[i.floating_ip.id]:[])},
        clusterId:resources.postgres?.id};
    }
    await delay(3000,undefined,{signal});
  }
  throw new Error('Приложение на VM не прошло HTTPS-проверку. Ресурсы сохранены для диагностики.');
}
