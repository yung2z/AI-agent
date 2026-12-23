import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { provisionInfrastructure, type ProvisionRequest } from "../src/deploy/infrastructure-provision.js";
const id='11111111-1111-4111-8111-111111111111',job='22222222-2222-4222-8222-222222222222',ip='33333333-3333-4333-8333-333333333333';
it('provisions DB before VM, resumes the same resources, and rechecks approval before writes',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'provision-'));
 const order:string[]=[];let hasPg=false,hasVm=false;
 const cluster={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project_id:id,status:'READY',subnet_ids:[id]};
 const vm={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project:{id},availability_zone:{id},state:'running',disks:[{id:job,name:`agent-${job}-boot`,primary:true}],
  interfaces:[{id,type:'regular',state:'created',ip_address:'10.0.0.2',subnet:{id},floating_ip:{id:ip,ip_address:'203.0.113.8',state:'in_use'}}]};
 const pgClient={findOwned:async()=>hasPg?cluster:null,getOwned:vi.fn(async()=>hasPg?cluster:null)
   .mockRejectedValueOnce(new Error('Cloud.ru postgresql: HTTP 503.')).mockResolvedValueOnce(null),
  create:vi.fn(async()=>{order.push('postgres');hasPg=true;return {clusterId:id,operationId:'operation'};})};
 const vmClient={findOwned:async()=>hasVm?vm:null,getOwned:async()=>hasVm?vm:null,
  create:vi.fn(async()=>{order.push('vm');hasVm=true;return vm;})};
 const authorize=vi.fn(async()=>'a'.repeat(64));
 const request:ProvisionRequest={directory,jobId:job,approvedDigest:'a'.repeat(64),config:{projectId:id,registry:'test.cr.cloud.ru',keyId:'key',keySecret:'secret'},
  vm:{availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\n'},
  postgres:{subnetId:id,specificationId:id,version:'17',dataGiB:20,instances:1,database:'app'},authorize,signal:AbortSignal.timeout(5000)};
 try {
  const result=await provisionInfrastructure(request,{vm:vmClient,postgres:pgClient,wait:async()=>{}});
  expect(order).toEqual(['postgres','vm']);expect(authorize).toHaveBeenCalledTimes(3);
  expect(result.journal.snapshot().resources.every(r=>r.status==='ready')).toBe(true);
  await provisionInfrastructure(request,{vm:vmClient,postgres:pgClient});
  expect(pgClient.create).toHaveBeenCalledTimes(1);expect(vmClient.create).toHaveBeenCalledTimes(1);
  await expect(provisionInfrastructure({...request,authorize:async()=>'b'.repeat(64)},{vm:vmClient,postgres:pgClient})).rejects.toThrow('изменился');
 } finally {await rm(directory,{recursive:true,force:true});}
});

it('persists VM attachment ownership immediately after accepted create and retries transient GET only',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'provision-inventory-'));
 const vm={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project:{id},availability_zone:{id},state:'creating',
  disks:[{id:job,name:`agent-${job}-boot`,primary:true}],interfaces:[{id,type:'regular',state:'creating',ip_address:'10.0.0.2',subnet:{id}}]};
 const vmClient={findOwned:async()=>null,getOwned:vi.fn(async()=>{throw new Error('Cloud.ru compute: соединение прервано или ответ недопустим. Проверьте состояние перед повтором создания.');}),
  create:vi.fn(async()=>vm)};
 const req:ProvisionRequest={directory,jobId:job,approvedDigest:'a'.repeat(64),config:{projectId:id,registry:'test.cr.cloud.ru',keyId:'key',keySecret:'secret'},
  vm:{availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\n'},
  authorize:async()=>'a'.repeat(64),signal:AbortSignal.timeout(5000)};
 try{
  await expect(provisionInfrastructure(req,{vm:vmClient,wait:async()=>{}})).rejects.toThrow('соединение прервано');
  expect(vmClient.create).toHaveBeenCalledOnce();expect(vmClient.getOwned).toHaveBeenCalledTimes(3);
  expect(JSON.parse(await readFile(path.join(directory,'infrastructure-attachments.json'),'utf8'))).toEqual({vmId:id,diskIds:[job],publicIpIds:[]});
 }finally{await rm(directory,{recursive:true,force:true});}
});

it('waits for the interface and FIP after VM reaches running',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'provision-ip-'));
 const base={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project:{id},availability_zone:{id},disks:[{id:job,name:`agent-${job}-boot`,primary:true}],
  interfaces:[{id,type:'regular',state:'creating',ip_address:'10.0.0.2',subnet:{id}}]};
 let reads=0;
 const vmClient={findOwned:async()=>null,getOwned:async()=>{
  reads++;
  if(reads===1)return {...base,state:'creating'};
  if(reads===2)return {...base,state:'running',interfaces:[{...base.interfaces[0],state:'created',floating_ip:{id:ip,ip_address:'203.0.113.8',state:'creating'}}]};
  return {...base,state:'running',interfaces:[{...base.interfaces[0],state:'created',floating_ip:{id:ip,ip_address:'203.0.113.8',state:'in_use'}}]};
 },create:async()=>({...base,state:'creating'})};
 const req:ProvisionRequest={directory,jobId:job,approvedDigest:'a'.repeat(64),config:{projectId:id,registry:'test.cr.cloud.ru',keyId:'key',keySecret:'secret'},
  vm:{availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\n'},
  authorize:async()=>'a'.repeat(64),signal:AbortSignal.timeout(5000)};
 try{
  const result=await provisionInfrastructure(req,{vm:vmClient,wait:async()=>{}});
  expect(result.vm.state).toBe('running');expect(reads).toBe(3);
  expect(JSON.parse(await readFile(path.join(directory,'infrastructure-attachments.json'),'utf8'))).toEqual({vmId:id,diskIds:[job],publicIpIds:[ip]});
 }finally{await rm(directory,{recursive:true,force:true});}
});

it('stops if a captured public IP changes or disappears',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'provision-ip-change-'));
 const otherIp='44444444-4444-4444-8444-444444444444';let reads=0;
 const base={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project:{id},availability_zone:{id},disks:[{id:job,name:`agent-${job}-boot`,primary:true}],
  interfaces:[{id,type:'regular',state:'created',ip_address:'10.0.0.2',subnet:{id},floating_ip:{id:ip,ip_address:'203.0.113.8',state:'in_use'}}]};
 const vmClient={findOwned:async()=>null,getOwned:async()=>{reads++;return reads===1?{...base,state:'creating'}:{...base,state:'running',interfaces:[{...base.interfaces[0],floating_ip:{id:otherIp,ip_address:'203.0.113.9',state:'in_use'}}]};},create:async()=>({...base,state:'creating'})};
 const req:ProvisionRequest={directory,jobId:job,approvedDigest:'a'.repeat(64),config:{projectId:id,registry:'test.cr.cloud.ru',keyId:'key',keySecret:'secret'},
  vm:{availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\n'},
  authorize:async()=>'a'.repeat(64),signal:AbortSignal.timeout(5000)};
 try{
  await expect(provisionInfrastructure(req,{vm:vmClient,wait:async()=>{}})).rejects.toThrow('Публичный IP изменился или исчез');
  expect(JSON.parse(await readFile(path.join(directory,'infrastructure-attachments.json'),'utf8')).publicIpIds).toEqual([ip]);
 }finally{await rm(directory,{recursive:true,force:true});}
});

it('records but refuses VM responses containing an additional unapproved disk',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'provision-extra-disk-'));
 const extra='55555555-5555-4555-8555-555555555555';
 const vm={id,name:`agent-${job}`,description:`deploy-agent-job:${job}`,project:{id},availability_zone:{id},state:'creating',
  disks:[{id:job,name:`agent-${job}-boot`,primary:true},{id:extra,name:'unexpected-data',primary:false}],
  interfaces:[{id,type:'regular',state:'created',ip_address:'10.0.0.2',subnet:{id},floating_ip:{id:ip,ip_address:'203.0.113.8',state:'in_use'}}]};
 const vmClient={findOwned:async()=>null,getOwned:async()=>vm,create:async()=>vm};
 const req:ProvisionRequest={directory,jobId:job,approvedDigest:'a'.repeat(64),config:{projectId:id,registry:'test.cr.cloud.ru',keyId:'key',keySecret:'secret'},
  vm:{availabilityZoneId:id,subnetId:id,flavorId:id,imageId:id,diskTypeId:id,diskGiB:20,securityGroupIds:[id],sshPublicKey:'ssh-ed25519 AAAA',cloudInit:'#cloud-config\n'},
  authorize:async()=>'a'.repeat(64),signal:AbortSignal.timeout(5000)};
 try{
  await expect(provisionInfrastructure(req,{vm:vmClient})).rejects.toThrow('дополнительные или неподтверждённые диски');
  expect(JSON.parse(await readFile(path.join(directory,'infrastructure-attachments.json'),'utf8')).diskIds).toEqual([extra,job].sort());
 }finally{await rm(directory,{recursive:true,force:true});}
});
