import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { deploymentSettings, type DeploymentSettings } from "../deploy/settings.js";
import type { CloudruConfig } from "./config.js";

const Connection = z.strictObject({ host: z.ipv4(), identityFile: z.string().min(1), knownHostsFile: z.string().min(1) });
export type VmConnection = z.infer<typeof Connection>;
export function vmSshArgs(input: VmConnection): string[] {
  const connection = Connection.parse(input);
  for (const file of [connection.identityFile, connection.knownHostsFile]) if (/[\r\n\x00]/.test(file)) throw new Error("Недопустимый путь ключа SSH.");
  return ["-F", process.platform === "win32" ? "NUL" : "/dev/null", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${connection.knownHostsFile}`,
    "-o", "ConnectTimeout=10", "-o", "LogLevel=ERROR", "-i", connection.identityFile, `deployagent@${connection.host}`];
}

export const MIGRATION_MARKER_PY = String.raw`
def begin_migration(marker, identity):
    state=None
    try:
        with open(marker) as f: state=json.load(f)
    except FileNotFoundError: pass
    if state is not None:
        if state.get('identity')!=identity: raise RuntimeError('migration plan changed; manual review required')
        if state.get('status')!='completed': raise RuntimeError('migration outcome is uncertain; manual review required')
        return False
    fd=os.open(marker,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:
        json.dump({'identity':identity,'status':'intent'},f); f.flush(); os.fsync(f.fileno())
    if os.name!='nt':
        dfd=os.open(os.path.dirname(marker),os.O_RDONLY); os.fsync(dfd); os.close(dfd)
    return True
def complete_migration(marker, identity):
    temporary=marker+'.completed'
    with open(temporary,'x') as f:
        json.dump({'identity':identity,'status':'completed'},f); f.flush(); os.fsync(f.fileno())
    os.replace(temporary,marker)
    if os.name!='nt':
        dfd=os.open(os.path.dirname(marker),os.O_RDONLY); os.fsync(dfd); os.close(dfd)
`;

// Fixed trusted program. Repository contents, credentials and commands are only JSON data on stdin.
const INSTALL_RUNTIME = String.raw`
import json,sys,os,subprocess,tempfile,shutil,hashlib
p=json.load(sys.stdin)
directory='/var/lib/deploy-agent'
os.makedirs(directory,mode=0o700,exist_ok=True)
os.chmod(directory,0o700)
${MIGRATION_MARKER_PY}
auth=tempfile.mkdtemp(prefix='registry-',dir=directory)
def command(args):
    return subprocess.run(args,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=300)
try:
    with open(auth+'/config.json','w',opener=lambda path,flags:os.open(path,flags,0o600)) as f: json.dump(p['auth'],f)
    command(['docker','--config',auth,'pull',p['image']])
finally:
    shutil.rmtree(auth)
envpath=directory+'/runtime.env'
with open(envpath,'w',opener=lambda path,flags:os.open(path,flags,0o600)) as f:
    for key,value in p['env'].items(): f.write(key+'='+value+'\n')
os.chmod(envpath,0o600)
if p.get('migration'):
    marker=directory+'/migration.json'
    identity=hashlib.sha256(json.dumps([p['jobId'],p['image'],p['migration']],separators=(',',':')).encode()).hexdigest()
    if begin_migration(marker,identity):
        command(['docker','run','--rm','--cap-drop','ALL','--security-opt','no-new-privileges',
          '--memory',str(p['memoryMiB'])+'m','--cpus',str(p['cpu']),'--pids-limit','256',
          '--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=128m','--env-file',envpath,
          '--entrypoint','/bin/sh',p['image'],'-c',p['migration']])
        complete_migration(marker,identity)
name='deploy-agent-app'
existing=subprocess.run(['docker','inspect','--format','{{index .Config.Labels "deploy-agent.job"}}',name],capture_output=True,text=True)
if existing.returncode==0:
    if existing.stdout.strip()!=p['jobId']: raise RuntimeError('foreign container')
    command(['docker','rm','-f',name])
command(['docker','run','-d','--name',name,'--restart','unless-stopped','--label','deploy-agent.job='+p['jobId'],
 '--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','256','--memory',str(p['memoryMiB'])+'m',
 '--cpus',str(p['cpu']),'--log-driver','local','--log-opt','max-size=1m','--log-opt','max-file=2',
 '--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=128m','--env-file',envpath,
 '-p','127.0.0.1:8080:'+str(p['port']),p['image']])
with open('/etc/caddy/Caddyfile','w') as f:
    f.write(p['domain']+' {\n reverse_proxy 127.0.0.1:8080\n}\n')
command(['systemctl','restart','caddy'])
print('runtime-started')
`;

export function runtimePayload(config: CloudruConfig, image: string, jobId: string, input: DeploymentSettings, cpu: number, memoryMiB: number) {
  z.uuid().parse(jobId);
  if (!image.startsWith(`${config.registry}/agent-${jobId}@sha256:`) || !/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Недопустимый образ VM.");
  if (!Number.isInteger(cpu) || cpu < 1 || cpu > 8 || !Number.isInteger(memoryMiB) || memoryMiB < 512 || memoryMiB > 32768) throw new Error("Недопустимые ресурсы VM.");
  const settings = deploymentSettings(input);
  return { jobId, image, cpu, memoryMiB, port: settings.port, migration: settings.database?.migrationCommand,
    env: { NODE_ENV: "production", PORT: String(settings.port), ...settings.env },
    auth: { auths: { [config.registry]: { auth: Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64") } } } };
}
export async function vmBootstrapReady(connection:VmConnection,signal:AbortSignal):Promise<boolean> {
  try {
    await runProcess('ssh',[...vmSshArgs(connection),'sudo -n cloud-init status --wait'],{signal,timeoutMs:30000,maxBytes:4096,label:'Подготовка VM'});
    return true;
  } catch {signal.throwIfAborted();return false;}
}
export async function startVmRuntime(connection: VmConnection, config: CloudruConfig, image: string, jobId: string,
  settings: DeploymentSettings, cpu: number, memoryMiB: number, signal: AbortSignal, execute = runProcess): Promise<void> {
  const payload = { ...runtimePayload(config, image, jobId, settings, cpu, memoryMiB), domain: `${Connection.parse(connection).host}.sslip.io` };
  const script = Buffer.from(INSTALL_RUNTIME).toString("base64");
  const result = await execute("ssh", [...vmSshArgs(connection), `sudo -n python3 -c "import base64;exec(base64.b64decode('${script}'))"`], {
    stdin: JSON.stringify(payload), signal, timeoutMs: 8 * 60_000, maxBytes: 1024, label: "Запуск приложения на VM",
  });
  if (result !== "runtime-started") throw new Error("Не подтверждён запуск приложения на VM.");
}
