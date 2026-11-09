import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootstrapCloudConfig, loadManagedDatabasePassword } from "../src/cloudru/vm-bootstrap.js";
import { MIGRATION_MARKER_PY, startVmRuntime, vmSshArgs } from "../src/cloudru/vm-runtime.js";
import { deploymentSettings } from "../src/deploy/settings.js";
const id='11111111-1111-4111-8111-111111111111';
const connection={host:'203.0.113.1',identityFile:'C:/keys/client',knownHostsFile:'C:/keys/hosts'};
it('pins SSH identity and passes runtime credentials only over stdin',async()=>{
 const execute=vi.fn().mockResolvedValue('runtime-started');
 await startVmRuntime(connection,{projectId:id,registry:'test.cr.cloud.ru',keyId:'cloud-id',keySecret:'cloud-secret'},
  `test.cr.cloud.ru/agent-${id}@sha256:${'a'.repeat(64)}`,id,deploymentSettings({env:{DATABASE_URL:'postgres://user:secret@db/app'}}),1,1024,AbortSignal.timeout(1000),execute);
 const [command,args,options]=execute.mock.calls[0]!;
 expect(command).toBe('ssh');
 expect(args).toContain('StrictHostKeyChecking=yes');
 expect(JSON.stringify(args)).not.toContain('postgres://');
 expect(JSON.stringify(args)).not.toContain('cloud-secret');
 const payload=JSON.parse(options.stdin);
 expect(payload.env.DATABASE_URL).toContain('user:secret');
 expect(options.stdoutFile).toBeUndefined();expect(options.stderrFile).toBeUndefined();
});
it('rejects SSH host/path injection and bootstraps only validated host identities',()=>{
 expect(()=>vmSshArgs({...connection,host:'host; command'})).toThrow();
 expect(()=>vmSshArgs({...connection,knownHostsFile:'x\nProxyCommand=bad'})).toThrow();
 const cloud=bootstrapCloudConfig('ssh-ed25519 AAAA','ssh-ed25519 BBBB','-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n');
 expect(cloud).toContain('ssh_pwauth: false');expect(cloud).not.toContain('DATABASE_URL');
 expect(cloud).toContain('Before=docker.service');expect(cloud).toContain('DOCKER-USER -d 169.254.0.0/16 -j REJECT');
 expect(()=>bootstrapCloudConfig('ssh-ed25519 AAAA\nruncmd: bad','ssh-ed25519 BBBB','bad')).toThrow();
});

it('persists migration intent before execution and refuses automatic retry after uncertain failure',()=>{
 const script=`import json,os,tempfile\n${MIGRATION_MARKER_PY}\n`+
  `d=tempfile.mkdtemp(); marker=os.path.join(d,'migration.json'); ident='job-image-command-hash'\n`+
  `assert begin_migration(marker,ident) is True\n`+
  `try: begin_migration(marker,ident)\nexcept RuntimeError as e: assert 'uncertain' in str(e)\nelse: raise AssertionError('uncertain migration retried')\n`+
  `complete_migration(marker,ident)\nassert begin_migration(marker,ident) is False\n`+
  `try: begin_migration(marker,'changed')\nexcept RuntimeError as e: assert 'changed' in str(e)\nelse: raise AssertionError('changed migration accepted')\n`;
 const result=spawnSync('python',['-c',script],{encoding:'utf8'});
 if(result.error?.message.includes('ENOENT')) return; // Python is optional on developer machines.
 expect(result.status,`${result.stderr}\n${result.stdout}`).toBe(0);
});

it('reuses a protected generated database credential across retries',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'managed-pg-'));
 try {
  await mkdir(path.join(directory,'vm-ssh'));
  const execute=vi.fn().mockResolvedValue('');
  const first=await loadManagedDatabasePassword(directory,execute);
  const second=await loadManagedDatabasePassword(directory,execute);
  expect(first).toMatch(/^[a-f0-9]{64}$/);expect(second).toBe(first);
  if(process.platform!=='win32') expect((await stat(path.join(directory,'vm-ssh','managed-db-password'))).mode&0o077).toBe(0);
  else expect(execute).toHaveBeenCalled();
 } finally { await rm(directory,{recursive:true,force:true}); }
});
