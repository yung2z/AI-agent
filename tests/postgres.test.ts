import { expect, it, vi } from "vitest";
import { CloudruPostgres, postgresPayload } from "../src/cloudru/postgres.js";
const id='11111111-1111-4111-8111-111111111111', job='22222222-2222-4222-8222-222222222222';
const config={projectId:id,registry:'test.cr.cloud.ru',keyId:'id',keySecret:'secret'};
const spec={subnetId:id,specificationId:id,version:'17',dataGiB:20,instances:1,database:'app'};
const cluster={id,project_id:id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,status:'READY',subnet_ids:[id]};
function response(value:unknown){return new Response(JSON.stringify(value));}
it('creates dedicated private cluster and preserves operation identity without passwords',async()=>{
 const request=vi.fn(async(url:string|URL|Request,options?:RequestInit)=>{
  if(String(url).includes('/auth/token'))return response({access_token:'token'});
  if(options?.method==='GET')return response({clusters:[]});
  return response({id:'operation-1',resource_id:id,done:false});
 }) as typeof fetch;
 expect(await new CloudruPostgres(config,request).create(spec,job,AbortSignal.timeout(1000))).toEqual({operationId:'operation-1',clusterId:id});
 const payload=postgresPayload(id,spec,job);
 expect(payload.subnet_ids).toEqual([id]);expect(payload.initial_database).toBe('deploy_bootstrap');
 expect(payload.storage).toEqual({pg_data_gb:20});
 expect(JSON.stringify(payload)).not.toContain('password');
});
it('reports a provider quota failure from the recorded operation',async()=>{
 const request=vi.fn(async(url:string|URL|Request)=>String(url).includes('/auth/token')?response({access_token:'token'}):response({error:{code:13,message:'acquire_quota failed'}})) as typeof fetch;
 await expect(new CloudruPostgres(config,request).operationFailure(id,AbortSignal.timeout(1000))).resolves.toContain('квоту');
});
it('does not create duplicate cluster or accept another project',async()=>{
 const request=vi.fn(async(url:string|URL|Request)=>String(url).includes('/auth/token')?response({access_token:'token'}):response({clusters:[cluster]})) as typeof fetch;
 await expect(new CloudruPostgres(config,request).create(spec,job,AbortSignal.timeout(1000))).rejects.toThrow('существует');
 expect(vi.mocked(request).mock.calls.filter(([url,options])=>String(url).includes('postgresql.api')&&options?.method==='POST')).toHaveLength(0);
 const foreign=vi.fn(async(url:string|URL|Request)=>String(url).includes('/auth/token')?response({access_token:'token'}):response({...cluster,project_id:job})) as typeof fetch;
 await expect(new CloudruPostgres(config,foreign).getOwned(id,job,AbortSignal.timeout(1000))).rejects.toThrow('не принадлежит');
});
it('never exposes provider error bodies containing credentials',async()=>{
 const request=vi.fn(async(url:string|URL|Request)=>String(url).includes('/auth/token')?response({access_token:'token'}):new Response('database-password-private',{status:403})) as typeof fetch;
 await expect(new CloudruPostgres(config,request).getOwned(id,job,AbortSignal.timeout(1000))).rejects.toThrow('HTTP 403');
});
