import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { InfrastructureStateSchema } from './infrastructure-state.js';
import { JOBS_ROOT, acquireDeployLock, loadJobs, saveJob } from './jobs.js';
import { loadCloudruConfig } from '../cloudru/config.js';
import { CloudruVirtualMachines } from '../cloudru/virtual-machine.js';
import { CloudruPostgres } from '../cloudru/postgres.js';
import { removeRegistryArtifact } from '../cloudru/registry.js';

async function readJson(filename:string):Promise<unknown>{
  const file=await open(filename,'r');
  try {if((await file.stat()).size>32768)throw new Error('Журнал инфраструктуры слишком велик.');return JSON.parse(await file.readFile('utf8'));}
  finally{await file.close();}
}
async function context(jobId:string){
  z.uuid().parse(jobId);
  const config=loadCloudruConfig();
  const directory=path.join(JOBS_ROOT,jobId);
  let state;
  try{state=InfrastructureStateSchema.parse(await readJson(path.join(directory,'infrastructure.json')));}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    const entry=(await loadJobs()).find(item=>item.job.id===jobId);
    if(!entry||entry.job.deploymentTarget!=='vm'||entry.job.projectId!==config.projectId||entry.job.registry!==config.registry)
      throw new Error('Задание инфраструктуры не найдено в исходном проекте.');
    state=InfrastructureStateSchema.parse({version:1,jobId,projectId:config.projectId,planDigest:'0'.repeat(64),resources:[],stage:'approved',updatedAt:new Date().toISOString()});
  }
  if(state.jobId!==jobId||state.projectId!==config.projectId)throw new Error('Нужны исходные настройки проекта задания.');
  return {config,directory,state};
}
export async function infrastructureStatus(jobId:string){
  const {config,state}=await context(jobId),signal=AbortSignal.timeout(60000);
  const resources=[];
  for(const resource of state.resources){
    if(resource.kind==='vm'){
      const client=new CloudruVirtualMachines(config);
      const vm=resource.id?await client.getOwned(resource.id,jobId,signal):await client.findOwned(jobId,signal);
      resources.push({kind:'vm',id:vm?.id??null,status:vm?.state??'not-found',journalStatus:resource.status});
    }else{
      const client=new CloudruPostgres(config);
      const db=resource.id?await client.getOwned(resource.id,jobId,signal):await client.findOwned(jobId,signal);
      resources.push({kind:'postgres',id:db?.id??null,status:db?.status??'not-found',journalStatus:resource.status});
    }
  }
  return {jobId,stage:state.stage,resources};
}
export async function cleanupInfrastructure(jobId:string){
  const release=await acquireDeployLock();
  try {
    const {config,directory,state}=await context(jobId),signal=AbortSignal.timeout(180000);
    const resource=state.resources.find(r=>r.kind==='vm');
    const client=new CloudruVirtualMachines(config);
    const vm=resource?.id?await client.getOwned(resource.id,jobId,signal):await client.findOwned(jobId,signal);
    if(vm){
      const attachments=z.object({vmId:z.uuid(),diskIds:z.array(z.uuid()),publicIpIds:z.array(z.uuid())}).parse(await readJson(path.join(directory,'infrastructure-attachments.json')));
      if(attachments.vmId!==vm.id)throw new Error('Отчёт дисков относится к другой VM.');
      await client.removeOwned(vm.id,jobId,signal,attachments);
      // Keep registry image until the provider confirms the VM has disappeared.
      if(await client.getOwned(vm.id,jobId,signal))return {jobId,status:'deleting',databasePreserved:true};
    }
    const entry=(await loadJobs()).find(item=>item.job.id===jobId);
    if(entry){
      if(entry.job.publishAttempted){await removeRegistryArtifact(config,jobId);entry.job.publishAttempted=false;}
      entry.job.createAttempted=false;entry.job.deployed=false;entry.job.status='cancelled';delete entry.job.url;
      await saveJob(directory,entry.job);
    }
    return {jobId,status:'vm-removed',databasePreserved:true,postgresId:state.resources.find(r=>r.kind==='postgres')?.id};
  }finally{await release();}
}
