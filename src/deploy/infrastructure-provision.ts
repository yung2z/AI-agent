import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CloudruPostgres, type PostgresCluster, type PostgresSpec } from "../cloudru/postgres.js";
import { CloudruVirtualMachines, type VmRecord, type VmSpec } from "../cloudru/virtual-machine.js";
import type { CloudruConfig } from "../cloudru/config.js";
import { InfrastructureJournal } from "./infrastructure-state.js";

type VmAttachmentInventory={vmId:string;diskIds:string[];publicIpIds:string[]};
function transientInfraRead(error:unknown):boolean {
  const message=error instanceof Error?error.message:'';
  return /соединение прервано или ответ недопустим/i.test(message)||/Cloud\.ru (?:compute|postgresql): HTTP (408|425|429|500|502|503|504)\./.test(message);
}
async function readInfrastructure<T>(read:()=>Promise<T>,signal:AbortSignal,wait:(signal:AbortSignal)=>Promise<void>):Promise<T>{
  for(let attempt=0;;attempt++){
    signal.throwIfAborted();
    try{return await read();}catch(error){if(!transientInfraRead(error)||attempt>=2)throw error;await wait(signal);}
  }
}
async function persistVmAttachments(directory:string,vm:VmRecord,jobId:string):Promise<void>{
  const filename=path.join(directory,'infrastructure-attachments.json');
  const diskIds=vm.disks.map(d=>d.id).sort();
  const actualIps=vm.interfaces.flatMap(i=>i.floating_ip?[i.floating_ip.id]:[]).sort();
  let previous:VmAttachmentInventory|undefined;
  try{previous=JSON.parse(await readFile(filename,'utf8')) as VmAttachmentInventory;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('Не удалось проверить снимок подключений VM.');}
  if(previous){
    if(previous.vmId!==vm.id||JSON.stringify([...previous.diskIds].sort())!==JSON.stringify(diskIds))throw new Error('Идентификатор VM или диск изменился после создания; сверка остановлена.');
    if(previous.publicIpIds.length&&(JSON.stringify([...previous.publicIpIds].sort())!==JSON.stringify(actualIps)))throw new Error('Публичный IP изменился или исчез после создания; сверка остановлена.');
    if(!previous.publicIpIds.length&&actualIps.length>1)throw new Error('У VM обнаружено несколько публичных IP; автоматическое принятие запрещено.');
  }
  const next:VmAttachmentInventory={vmId:vm.id,diskIds,publicIpIds:previous?.publicIpIds.length?previous.publicIpIds:actualIps.length<=1?actualIps:[]};
  await mkdir(directory,{recursive:true,mode:0o700});
  const temporary=path.join(directory,`infrastructure-attachments-${randomUUID()}.next`);
  const handle=await open(temporary,'wx',0o600);
  try{await handle.writeFile(JSON.stringify(next));await handle.sync();}finally{await handle.close();}
  await rename(temporary,filename);
  const boot=vm.disks.filter(d=>d.primary&&d.name===`agent-${jobId}-boot`);
  if(vm.disks.length!==1||boot.length!==1)throw new Error('VM содержит дополнительные или неподтверждённые диски; автоматическая сверка остановлена.');
  if(vm.interfaces.length!==1||!vm.interfaces[0]?.subnet||actualIps.length>1)throw new Error('Сетевые подключения VM не совпадают с утверждённым планом.');
}

export interface ProvisionRequest {
  directory:string; jobId:string; approvedDigest:string; config:CloudruConfig;
  resourceBindingDigest?:string;
  vm:VmSpec; postgres?:PostgresSpec;
  /** Rechecks deterministic owner policy and prices; returns current approval digest. */
  authorize:()=>Promise<string>;
  signal:AbortSignal; onStep?:(message:string)=>void;
  beforeCreate?:()=>Promise<void>;
}
export async function provisionInfrastructure(request:ProvisionRequest, dependencies: {
  vm?:Pick<CloudruVirtualMachines,'getOwned'|'findOwned'|'create'>;
  postgres?:Pick<CloudruPostgres,'getOwned'|'findOwned'|'create'> & Partial<Pick<CloudruPostgres,'operationFailure'>>;
  wait?:(signal:AbortSignal)=>Promise<void>;
}={}) {
  const {signal,jobId}=request;
  z.uuid().parse(jobId);z.string().regex(/^[a-f0-9]{64}$/).parse(request.approvedDigest);
  if(request.postgres&&request.postgres.subnetId!==request.vm.subnetId)throw new Error('Подсети VM и PostgreSQL различаются.');
  const authorize=async()=>{signal.throwIfAborted();if(await request.authorize()!==request.approvedDigest)throw new Error('Подтверждённый план инфраструктуры изменился.');};
  await authorize();
  const resourceBinding=request.resourceBindingDigest??request.approvedDigest;
  z.string().regex(/^[a-f0-9]{64}$/).parse(resourceBinding);
  const journal=await InfrastructureJournal.open(request.directory,{jobId,projectId:request.config.projectId,planDigest:resourceBinding});
  const wait=dependencies.wait??(async(signal:AbortSignal)=>{await delay(5000,undefined,{signal});});
  const pg=dependencies.postgres??new CloudruPostgres(request.config),vms=dependencies.vm??new CloudruVirtualMachines(request.config);
  let postgres:PostgresCluster|undefined;
  if(request.postgres){
    request.onStep?.('Создаём или восстанавливаем PostgreSQL');
    const identity=await journal.ensure('postgres',{
      find:async()=>{const found=await readInfrastructure(()=>pg.findOwned(jobId,signal),signal,wait);return found?{id:found.id}:null;},
      verify:async(id)=>{const found=await readInfrastructure(()=>pg.getOwned(id,jobId,signal),signal,wait);return Boolean(found&&found.subnet_ids.length===1&&found.subnet_ids[0]===request.vm.subnetId);},
      create:async()=>{await authorize();await request.beforeCreate?.();const result=await pg.create(request.postgres!,jobId,signal);return {id:result.clusterId,operationId:result.operationId};},
    });
    const deadline=Date.now()+20*60_000;
    let nextPostgresProgress=Date.now()+30000;
    while(Date.now()<deadline){
      signal.throwIfAborted();
      let state: PostgresCluster | null;
      try { state = await pg.getOwned(identity.id,jobId,signal); }
      catch (error) {
        signal.throwIfAborted();
        if (!transientInfraRead(error)) throw error;
        state = null;
      }
      if (!state) {
        if (Date.now() >= nextPostgresProgress) {
          request.onStep?.('Cloud.ru ещё не вернул статус PostgreSQL. Продолжаем проверять тот же кластер.');
          nextPostgresProgress = Date.now() + 30000;
        }
        await wait(signal);
        continue;
      }
      if(state.subnet_ids.length!==1||state.subnet_ids[0]!==request.vm.subnetId)throw new Error('Подсеть PostgreSQL не совпадает с планом.');
      if(state.status==='READY'){postgres=state;break;}
      if (['FAILED','ERASED','ERASING','SUSPENDED'].includes(state.status)) {
        let cause = '';
        if (state.status === 'FAILED' && identity.operationId && pg.operationFailure) {
          try { cause = await pg.operationFailure(identity.operationId,signal); }
          catch { signal.throwIfAborted(); }
        }
        throw new Error(`PostgreSQL перешёл в ${state.status}. Кластер ${identity.id}.${identity.operationId ? ' Операция '+identity.operationId+'.' : ''} ${cause || 'Проверьте состояние в Cloud.ru перед продолжением.'}`);
      }
      if(Date.now()>=nextPostgresProgress){request.onStep?.('Cloud.ru подготавливает PostgreSQL; ожидаем готовность к подключению');nextPostgresProgress=Date.now()+30000;}
      await wait(signal);
    }
    if(!postgres)throw new Error('Истекло время ожидания PostgreSQL; повторите сверку задания, не создавайте новую БД.');
    await journal.ready('postgres',postgres.id);
  }
  request.onStep?.('Создаём или восстанавливаем VM приложения');
  const identity=await journal.ensure('vm',{
    find:async()=>{const found=await readInfrastructure(()=>vms.findOwned(jobId,signal),signal,wait);return found?{id:found.id}:null;},
    verify:async(id)=>{const found=await readInfrastructure(()=>vms.getOwned(id,jobId,signal),signal,wait);
      if(!found)return false;
      await persistVmAttachments(request.directory,found,jobId);
      return found.availability_zone.id===request.vm.availabilityZoneId&&found.interfaces.some(i=>i.subnet?.id===request.vm.subnetId);},
    create:async()=>{await authorize();await request.beforeCreate?.();
      const created=await vms.create(request.vm,jobId,signal);
      // Persist provider-assigned disk and current IP identity immediately after the accepted POST.
      await persistVmAttachments(request.directory,created,jobId);
      return {id:created.id};},
  });
  let vm:VmRecord|undefined;
  const deadline=Date.now()+15*60_000;
  let nextVmProgress=Date.now()+30000;
  while(Date.now()<deadline){
    signal.throwIfAborted();const state=await readInfrastructure(()=>vms.getOwned(identity.id,jobId,signal),signal,wait);
    if(!state)throw new Error('Созданная VM не найдена; повторное создание запрещено.');
    await persistVmAttachments(request.directory,state,jobId);
    if(state.availability_zone.id!==request.vm.availabilityZoneId||state.interfaces.length!==1||state.interfaces[0]?.subnet?.id!==request.vm.subnetId)throw new Error('Сеть VM не соответствует плану.');
    const network=state.interfaces[0]!,floatingIp=network.floating_ip;
    if(['error','error_creating','error_deleting'].includes(network.state)||floatingIp&&['error','error_creating','error_deleting'].includes(floatingIp.state))
      throw new Error('Сетевой интерфейс или публичный IP VM завершил создание с ошибкой. Ресурсы сохранены для сверки.');
    const ipReady=Boolean(floatingIp&&floatingIp.state==='in_use'&&floatingIp.ip_address&&z.ipv4().safeParse(floatingIp.ip_address).success);
    if(state.state==='running'&&network.state==='created'&&ipReady){vm=state;break;}
    if(state.state.startsWith('error')||state.state==='deleting')throw new Error('VM не запущена; ресурсы сохранены для проверки.');
    if(Date.now()>=nextVmProgress){request.onStep?.('Cloud.ru подготавливает VM приложения; ожидаем запуск');nextVmProgress=Date.now()+30000;}
    await wait(signal);
  }
  if(!vm)throw new Error('Истекло время ожидания VM. Повторите сверку задания.');
  await journal.ready('vm',vm.id);await journal.stage('starting');
  return {vm,postgres,journal};
}
