import { randomBytes } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runProcess } from "./process.js";
import type { SandboxJob } from "./types.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";

// Official docker-library/postgres 17.11 bookworm, resolved 2026-11-08.
export const TEST_POSTGRES_IMAGE = "postgres:17-bookworm@sha256:665dc7b37ac52a17e298511414c21d23ffa4e6a6ef6225b3e5d59c7afb35e994";
export async function withTestPostgres<T>(image:string,job:SandboxJob,settings:DeploymentSettings,signal:AbortSignal,
  check:(settings:DeploymentSettings,network:string)=>Promise<T>,execute=runProcess):Promise<T> {
  z.uuid().parse(job.id);
  if(!settings.database)throw new Error('Не выбрана PostgreSQL для проверки.');
  const name=`agent-postgres-${job.id}`,network=`agent-dbnet-${job.id}`,migration=`agent-migration-${job.id}`;
  const envfile=path.join(job.directory,'test-database.env');
  const password=randomBytes(24).toString('hex');
  const testSettings=deploymentSettings({...settings,env:{...settings.env,[settings.database.connectionVariable]:`postgresql://app:${password}@database:5432/app`}});
  const docker=(args:string[])=>execute('docker',args,{signal,timeoutMs:180000,label:'Проверка приложения с временной PostgreSQL'});
  let networkCreated=false,dbAttempted=false,migrationAttempted=false;
  try {
    await docker(['pull',TEST_POSTGRES_IMAGE]);
    await docker(['network','create','--internal','--label','deploy-agent.managed=true','--label',`deploy-agent.expires=${job.expiresAt}`,network]);networkCreated=true;
    dbAttempted=true;
    await docker(['run','-d','--name',name,'--platform','linux/amd64','--network',network,'--network-alias','database',
      '--label','deploy-agent.managed=true','--label',`deploy-agent.expires=${job.expiresAt}`,
      '--user','999:999','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','512m','--cpus','1','--pids-limit','128',
      '--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=512m,uid=999,gid=999,mode=0700',
      '--tmpfs','/var/run/postgresql:rw,nosuid,nodev,size=16m,uid=999,gid=999','--tmpfs','/tmp:rw,nosuid,nodev,size=16m',
      '--env','POSTGRES_USER=app','--env',`POSTGRES_PASSWORD=${password}`,'--env','POSTGRES_DB=app',TEST_POSTGRES_IMAGE]);
    let ready=false;
    for(let attempt=0;attempt<30;attempt++){
      try {await docker(['exec',name,'pg_isready','-U','app','-d','app']);ready=true;break;}
      catch {signal.throwIfAborted();await delay(1000,undefined,{signal});}
    }
    if(!ready)throw new Error('Временная PostgreSQL не запустилась.');
    if(settings.database.migrationCommand){
      await writeFile(envfile,Object.entries(testSettings.env).map(([k,v])=>`${k}=${v}`).join('\n'),{mode:0o600});
      migrationAttempted=true;
      await docker(['run','--rm','--name',migration,'--network',network,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
        '--user','1000:1000','--memory','512m','--cpus','1','--pids-limit','128','--tmpfs','/tmp:rw,nosuid,nodev,size=128m',
        '--env-file',envfile,'--entrypoint','/bin/sh',image,'-c',settings.database.migrationCommand]);
    }
    return await check(testSettings,network);
  } finally {
    // Cleanup uses its own deadline even when the job was cancelled.
    for(const container of [...(migrationAttempted?[migration]:[]),...(dbAttempted?[name]:[])])
      await execute('docker',['rm','-fv',container],{timeoutMs:30000,label:'Очистка временной БД'}).catch(()=>{});
    if(networkCreated)await execute('docker',['network','rm',network],{timeoutMs:30000,label:'Очистка сети временной БД'}).catch(()=>{});
    await rm(envfile,{force:true});
  }
}
