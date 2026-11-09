import { expect, it, vi } from "vitest";
import { CloudruVirtualMachines, vmPayload, type VmSpec } from "../src/cloudru/virtual-machine.js";
const id = '11111111-1111-4111-8111-111111111111', job = '22222222-2222-4222-8222-222222222222';
const config = { projectId: id, registry: 'test.cr.cloud.ru', keyId: 'key', keySecret: 'never-print-this' };
const spec: VmSpec = { availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,
  securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\npackages: [docker.io]\n' };
const vm = {id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,state:'running',project:{id},availability_zone:{id},
  disks:[{id,name:`agent-${job}-boot`,primary:true}],interfaces:[]};
function response(value: unknown) { return new Response(JSON.stringify(value),{status:200}); }
it('waits for an already deleting VM without another DELETE',async()=>{
  const request=vi.fn(async(url:string|URL|Request)=>String(url).includes('/auth/token')
    ?response({access_token:'token'}):response({...vm,state:'deleting',disks:[]})) as typeof fetch;
  await new CloudruVirtualMachines(config,request).removeOwned(id,job,AbortSignal.timeout(1000));
  expect(vi.mocked(request).mock.calls.some(([,options])=>options?.method==='DELETE')).toBe(false);
});
it('uses v1.1 array payload and explicit private subnet, disk and security groups', () => {
  const payload=vmPayload(id,spec,job);
  expect(Buffer.from(payload[0]!.cloud_init,'base64').toString('utf8')).toBe(spec.cloudInit);
  expect(payload[0]!.interfaces[0]).toEqual({type:'regular',subnet_id:id,security_groups:[id],new_external_ip:true});
  expect(payload[0]!.disks[0]!.name).toBe(`agent-${job}-boot`);
  expect(payload[0]).not.toHaveProperty('image_metadata');
  expect(()=>vmPayload(id,{...spec,diskGiB:10000},job)).toThrow();
});
it('checks existence before one create and never retries ambiguous POST failure', async () => {
  const calls:string[]=[];
  const request=vi.fn(async(url: string|URL|Request, options?:RequestInit) => {
    calls.push(`${options?.method} ${url}`);
    if(String(url).includes('/auth/token'))return response({access_token:'token'});
    if(options?.method==='GET')return response({items:[],total:0});
    throw new Error('secret response: never-print-this');
  }) as typeof fetch;
  await expect(new CloudruVirtualMachines(config,request).create(spec,job,AbortSignal.timeout(1000))).rejects.toThrow('Проверьте состояние');
  expect(calls.filter(c=>c.startsWith('POST https://compute'))).toEqual(['POST https://compute.api.cloud.ru/api/v1.1/vms']);
});
it('rejects foreign project and refuses cleanup with additional data disks', async () => {
  let current: unknown={...vm,project:{id:job}};
  const request=vi.fn(async(url: string|URL|Request)=>String(url).includes('/auth/token')?response({access_token:'token'}):response(current)) as typeof fetch;
  const client=new CloudruVirtualMachines(config,request);
  await expect(client.getOwned(id,job,AbortSignal.timeout(1000))).rejects.toThrow('не принадлежит');
  current={...vm,disks:[...vm.disks,{id:job,name:'user-data',primary:false}]};
  await expect(client.removeOwned(id,job,AbortSignal.timeout(1000))).rejects.toThrow('диски');
  expect(vi.mocked(request).mock.calls.every(([,options])=>options?.method!=='DELETE')).toBe(true);
});
