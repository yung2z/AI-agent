import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { acquireDeployLock, loadJobs, saveJob } from './jobs.js';
import { loadCloudruConfig } from '../cloudru/config.js';
import { deploymentSettings, DeploymentSettingsSchema } from './settings.js';
import { deployManagedApplication, type ManagedReview } from './managed-deployment.js';
import { publishDockerImage } from '../cloudru/registry.js';
import { redactDiagnosticLog } from './diagnostics.js';
import { trackProgress } from '../sandbox/progress.js';

async function boundedJson(filename:string){
  const file=await open(filename,'r');
  try{if((await file.stat()).size>32768)throw new Error('Файл восстановления превышает 32 КиБ.');return JSON.parse(await file.readFile('utf8')) as unknown;}
  finally{await file.close();}
}
export async function resumeManagedDeployment(jobId:string,approve:(review:ManagedReview,signal:AbortSignal)=>Promise<boolean>,runtimeFile?:string){
  z.uuid().parse(jobId);
  const release=await acquireDeployLock();
  try{
    const entry=(await loadJobs()).find(item=>item.job.id===jobId);
    if(!entry||entry.job.deploymentTarget!=='vm')throw new Error('Задание VM не найдено.');
    const {job,directory}=entry,config=loadCloudruConfig();
    if(job.projectId!==config.projectId||job.registry!==config.registry)throw new Error('Для восстановления нужны исходный проект и реестр.');
    if(job.deployed&&job.url)return {status:'completed',url:job.url,jobId};
    const publishedImage=Boolean(job.image?.startsWith(`${config.registry}/agent-${jobId}@sha256:`)&&/@sha256:[a-f0-9]{64}$/.test(job.image));
    if(!publishedImage&&job.image!==`deploy-agent-local:${jobId}`)throw new Error('Проверенный образ задания не найден. Начните новый деплой.');
    const resume=z.object({settings:DeploymentSettingsSchema,runtimeVariableNames:z.array(z.string()).max(40),snapshotHash:z.string().regex(/^[a-f0-9]{64}$/)}).parse(
      await boundedJson(path.join(directory,'managed-resume.json')));
    const env=runtimeFile?z.record(z.string(),z.string()).parse(await boundedJson(runtimeFile)):{};
    const settings=deploymentSettings({...resume.settings,env});
    const missing=resume.runtimeVariableNames.filter(name=>!(settings.database?.mode==='managed'&&name===settings.database.connectionVariable)&&!Object.hasOwn(env,name));
    if(missing.length)throw new Error(`Повторно задайте runtime-переменные через --runtime-env-file: ${missing.join(', ')}.`);
    const signal=AbortSignal.timeout(30*60_000);
    try{
      job.status='starting';delete job.error;await saveJob(directory,job);
      const result=await deployManagedApplication({jobId,directory,config,settings,image:job.image!,snapshotHash:resume.snapshotHash,signal,approve,
        onStep:message=>console.error(`[deploy] ${message}`),
        ...(job.monthlyBudgetRub===undefined?{}:{monthlyBudgetRub:job.monthlyBudgetRub}),
        beforeCreate:async()=>{job.createAttempted=true;await saveJob(directory,job);},
        publish:async(target)=>{
          if(publishedImage)return job.image!;
          job.publishAttempted=true;await saveJob(directory,job);
          const digest=await trackProgress('Публикуем проверенный образ',()=>publishDockerImage(job.image!,target,config,directory,signal),
            ({message,elapsedSeconds})=>console.error(`[deploy] ${message} · ${elapsedSeconds} с`));
          job.image=digest;await saveJob(directory,job);return digest;
        }});
      if(result.status==='completed'){
        await writeFile(path.join(directory,'managed-report.json'),JSON.stringify(result,null,2),{mode:0o600});
        job.status='completed';job.deployed=true;job.url=result.url;delete job.error;await saveJob(directory,job);
      }
      return result;
    }catch(error){
      job.status='failed';job.error=redactDiagnosticLog(error instanceof Error?error.message:'Ошибка восстановления.',settings).slice(0,500);
      await saveJob(directory,job);throw new Error(job.error);
    }
  }finally{await release();}
}
