import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { planningInput } from "./fixtures/planning-input.js";
import { DeploymentPolicySchema } from "../src/security/deployment-policy.js";

const { managedDeploy } = vi.hoisted(() => ({ managedDeploy: vi.fn() }));
vi.mock("../src/deploy/managed-deployment.js", () => ({ deployManagedApplication: managedDeploy }));

import { deployProject } from "../src/deploy/orchestrator.js";

let root:string,source:string,jobsRoot:string;
const config={keyId:"id",keySecret:"cloud-secret-value",projectId:"770d47c3-e8d2-4569-8980-b1c1183210f7",registry:"test.cr.cloud.ru"};
const analysis={...JSON.parse(planningInput).analysis,limitations:[]};
const policy=DeploymentPolicySchema.parse({allowedProjectIds:[config.projectId],allowedRegistries:[config.registry]});
const dbSecret="postgres://private-user:private-password@db.example/app";

beforeEach(async()=>{
 root=await realpath(await mkdtemp(path.join(tmpdir(),"managed-entry-test-")));
 source=path.join(root,"project");jobsRoot=path.join(root,"jobs");await mkdir(source);
 await writeFile(path.join(source,"package.json"),JSON.stringify({scripts:{start:"node app.js"}}));
 await writeFile(path.join(source,"app.js"),"server started");
 managedDeploy.mockReset();
});
afterEach(async()=>{
 if(path.dirname(root)!==await realpath(tmpdir())||!path.basename(root).startsWith("managed-entry-test-"))throw new Error("Unsafe test cleanup");
 await rm(root,{recursive:true,force:true});vi.restoreAllMocks();
});

function deps(){
 const publisher={create:vi.fn(),publicUrl:vi.fn(),removeOwned:vi.fn()};
 const publishImage=vi.fn(async(_image:string,target:string)=>`${target.slice(0,target.lastIndexOf(":"))}@sha256:${"a".repeat(64)}`);
 return {jobsRoot,config,policy,cleanupLocal:async()=>{},removeImage:vi.fn(),publisher,publishImage,
  runner:{create:vi.fn().mockResolvedValue(undefined),execute:vi.fn().mockResolvedValue(undefined),analysis:vi.fn().mockResolvedValue(analysis),
   cleanup:vi.fn().mockResolvedValue(undefined),collect:vi.fn().mockResolvedValue({analysis,context:"unused",image:"local:image",tests:"passed"})},
  localHealth:vi.fn().mockResolvedValue(undefined)};
}
const options={settings:{database:{mode:"managed" as const},env:{DATABASE_URL:dbSecret,SESSION_SECRET:"runtime-only-secret"}},approveManaged:vi.fn(async()=>true)};

it("cancels a managed deployment before publishing",async()=>{
 const d=deps();options.approveManaged.mockResolvedValueOnce(false);
 managedDeploy.mockImplementation(async(input:any)=>await input.approve({monthlyKopecks:100,oneTimeKopecks:2,lines:[],assumptions:[],planDigest:"digest",jobId:"job",projectId:config.projectId,subnetId:"subnet",databaseMode:"managed"})?{status:"unexpected"}:{status:"cancelled"});
 const result=await deployProject(source,{...options,approveManaged:options.approveManaged},d);
 expect(result).toMatchObject({status:"cancelled"});expect(d.publishImage).not.toHaveBeenCalled();
 expect(d.publisher.create).not.toHaveBeenCalled();expect(d.publisher.removeOwned).not.toHaveBeenCalled();
});

it("preserves the published image and VM attempt for reconciliation when VM startup fails",async()=>{
 const d=deps();
 managedDeploy.mockImplementation(async(input:any)=>{await input.approve({});await input.publish("test.cr.cloud.ru/agent:review");await input.beforeCreate();throw new Error("VM startup failed");});
 await expect(deployProject(source,options,d)).rejects.toThrow("VM startup failed");
 expect(d.publishImage).toHaveBeenCalledOnce();expect(d.removeImage).not.toHaveBeenCalled();expect(d.publisher.removeOwned).not.toHaveBeenCalled();
 const job=(await (await import("../src/deploy/jobs.js")).loadJobs(jobsRoot))[0]!.job;
 expect(job).toMatchObject({deploymentTarget:"vm",publishAttempted:true,createAttempted:true,image:expect.stringContaining("@sha256:")});
});

it("routes successful managed deployment through the approved engine and stores a sanitized report",async()=>{
 const d=deps();
 managedDeploy.mockImplementation(async(input:any)=>{
  const approved=await input.approve({monthlyKopecks:100,oneTimeKopecks:2,lines:[],assumptions:[],planDigest:"safe-digest",jobId:"job",projectId:config.projectId,subnetId:"subnet",databaseMode:"managed"});
  if(!approved)return {status:"cancelled"};
  const image=await input.publish("test.cr.cloud.ru/agent:review");
  return {status:"completed",url:"https://203.0.113.1.sslip.io",image,review:{planDigest:"safe-digest"},vmId:"vm-id",clusterId:"pg-id",vmAttachmentIds:{diskIds:["disk-id"],publicIpIds:["ip-id"]}};
 });
 const result=await deployProject(source,options,d);
 expect(result).toMatchObject({status:"completed",managedReport:{vmAttachmentIds:{diskIds:["disk-id"],publicIpIds:["ip-id"]}}});
 expect(managedDeploy).toHaveBeenCalledOnce();expect(d.publishImage).toHaveBeenCalledOnce();expect(d.publisher.create).not.toHaveBeenCalled();
 const jobs=await import("../src/deploy/jobs.js");const job= (await jobs.loadJobs(jobsRoot))[0]!;
 const resume=await readFile(path.join(job.directory,"managed-resume.json"),"utf8");
 expect(resume).not.toContain(dbSecret);expect(resume).not.toContain("runtime-only-secret");expect(resume).toContain("DATABASE_URL");
 const report=await readFile(path.join(job.directory,"managed-report.json"),"utf8");
 expect(report).not.toContain(dbSecret);expect(report).toContain("vm-id");
});

it("keeps inspect-only plans read-only even when managed database is selected",async()=>{
 const d=deps();
 const result=await deployProject(source,{...options,analyzeOnly:true},d);
 expect(result.mode).toBe("inspect");expect(managedDeploy).not.toHaveBeenCalled();expect(d.publishImage).not.toHaveBeenCalled();
 expect(d.publisher.create).not.toHaveBeenCalled();
});

it("routes an explicit VM placement without inventing a database", async () => {
 const d = deps();
 managedDeploy.mockResolvedValue({ status: "completed", url: "https://203.0.113.1.sslip.io", image: "local:image", vmId: "vm-id" });
 const result = await deployProject(source, { settings: { compute: "vm" }, approveManaged: async () => true }, d);
 expect(result).toMatchObject({ status: "completed", url: "https://203.0.113.1.sslip.io" });
 expect(managedDeploy.mock.calls[0]![0].settings.database).toBeUndefined();
 expect(managedDeploy.mock.calls[0]![0].settings.compute).toBe("vm");
 expect(d.publisher.create).not.toHaveBeenCalled();
});

it("rejects changed source before starting the builder or publishing cloud resources", async () => {
 const d = deps();
 await expect(deployProject(source, { expectedSnapshotHash: "old-snapshot" }, d)).rejects.toThrow("Репозиторий изменился");
 expect(d.runner.create).not.toHaveBeenCalled();
 expect(d.publishImage).not.toHaveBeenCalled();
 expect(managedDeploy).not.toHaveBeenCalled();
});
