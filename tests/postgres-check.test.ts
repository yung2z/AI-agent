import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withTestPostgres } from "../src/sandbox/postgres-check.js";
import { runProcess } from "../src/sandbox/process.js";
import { deploymentSettings } from "../src/deploy/settings.js";
import type { SandboxJob } from "../src/sandbox/types.js";
const id='11111111-1111-4111-8111-111111111111';
it('replaces production DB credentials for local checks and cleans up after failure',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'pg-check-'));
 const execute=vi.fn().mockResolvedValue('ok');
 const job={id,directory,expiresAt:Date.now()+60000} as SandboxJob;
 const settings=deploymentSettings({database:{mode:'existing'},env:{DATABASE_URL:'postgres://prod-user:prod-password@production.example/db'}});
 try {
  await expect(withTestPostgres('app-image',job,settings,AbortSignal.timeout(1000),async(testSettings,network)=>{
   expect(testSettings.env.DATABASE_URL).toMatch(/^postgresql:\/\/app:[a-f0-9]+@database:5432\/app$/);
   expect(network).toBe(`agent-dbnet-${id}`);
   throw new Error('application failed');
  },execute)).rejects.toThrow('application failed');
  expect(JSON.stringify(execute.mock.calls)).not.toContain('prod-password');
  expect(execute.mock.calls.some(([,args])=>args[0]==='network'&&args[1]==='rm')).toBe(true);
  expect(execute.mock.calls.some(([,args])=>args[0]==='rm'&&args.includes(`agent-postgres-${id}`))).toBe(true);
 } finally {await rm(directory,{recursive:true,force:true});}
});
it.runIf(process.env.RUN_POSTGRES_CHECK_TESTS==='1')('starts actual isolated PostgreSQL and executes SELECT 1',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'pg-live-'));
 const job={id,directory,expiresAt:Date.now()+180000} as SandboxJob;
 try {
  await withTestPostgres('unused',job,deploymentSettings({database:{mode:'managed'}}),AbortSignal.timeout(180000),async()=>{
   const result=await runProcess('docker',['exec',`agent-postgres-${id}`,'psql','-U','app','-d','app','-tAc','SELECT 1']);
   expect(result).toBe('1');
  });
  const remaining=await runProcess('docker',['ps','-aq','--filter',`name=^/agent-postgres-${id}$`]);
  expect(remaining).toBe('');
 } finally {await rm(directory,{recursive:true,force:true});}
},200000);
