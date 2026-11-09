import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { InfrastructureJournal } from "../src/deploy/infrastructure-state.js";
const binding = { jobId:'11111111-1111-4111-8111-111111111111',projectId:'22222222-2222-4222-8222-222222222222',planDigest:'a'.repeat(64) };
const id='33333333-3333-4333-8333-333333333333';
const directories:string[]=[];
async function setup(){const dir=await mkdtemp(path.join(tmpdir(),'infra-state-'));directories.push(dir);return dir;}
afterEach(async()=>{for(const dir of directories.splice(0)) await rm(dir,{recursive:true,force:true});});
it('persists attempt before create, then reconciles timeout without repeating write',async()=>{
 const dir=await setup(),journal=await InfrastructureJournal.open(dir,binding);
 const create=vi.fn(async()=>{const persisted=JSON.parse(await readFile(path.join(dir,'infrastructure.json'),'utf8'));expect(persisted.resources[0].status).toBe('attempted');throw new Error('secret-token');});
 await expect(journal.ensure('postgres',{find:async()=>null,verify:async()=>true,create})).rejects.toThrow();
 const resumed=await InfrastructureJournal.open(dir,binding);
 await expect(resumed.ensure('postgres',{find:async()=>null,verify:async()=>true,create})).rejects.toThrow('неопределённый');
 expect(await resumed.ensure('postgres',{find:async()=>({id}),verify:async()=>true,create})).toEqual({id});
 expect(create).toHaveBeenCalledTimes(1);
 expect(await readFile(path.join(dir,'infrastructure.json'),'utf8')).not.toContain('secret-token');
});
it('rejects changed approval and missing previously created resource',async()=>{
 const dir=await setup(),journal=await InfrastructureJournal.open(dir,binding);
 await journal.ensure('vm',{find:async()=>null,verify:async()=>true,create:async()=>({id})});
 await expect(InfrastructureJournal.open(dir,{...binding,planDigest:'b'.repeat(64)})).rejects.toThrow('утверждённому');
 const create=vi.fn(async()=>({id}));
 await expect(journal.ensure('vm',{find:async()=>null,verify:async()=>false,create})).rejects.toThrow('отсутствует');
 expect(create).not.toHaveBeenCalled();
});
