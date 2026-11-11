import { isPublicAddress, resolveHealthAddresses } from "../deploy/health.js";
import { runProcess } from "./process.js";
import { WORKER_IMAGE } from "./local-docker.js";
import { z } from "zod";

/** A byte relay preserves Telegram TLS and restricts this network to Telegram's resolved endpoint. */
export async function telegramEgress(id: string, signal: AbortSignal) {
  z.uuid().parse(id);
  const network = `agent-telegram-${id}`;
  const proxy = `agent-telegram-proxy-${id}`;
  const existing = await runProcess("docker", ["inspect", "--format", "{{json .}}", proxy], { signal })
    .then(value => JSON.parse(value)).catch(() => undefined);
  if (existing) {
    if (existing.Config?.Labels?.["deploy-agent.telegram-job"] !== id || !existing.State?.Running) throw new Error("Проверьте существующий шлюз Telegram этого приложения.");
    const address = existing.NetworkSettings?.Networks?.[network]?.IPAddress;
    if (typeof address !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(address)) throw new Error("Недопустимая сеть шлюза Telegram.");
    return { network, proxy, address };
  }
  const addresses = (await resolveHealthAddresses("api.telegram.org", signal)).filter(item => item.family === 4);
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new Error("Telegram API разрешился в недопустимый адрес.");
  const address = addresses[0]!.address;
  await runProcess("docker", ["network", "create", "--internal", "--label", `deploy-agent.telegram-job=${id}`, network], { signal });
  const code = `const net=require('node:net');let active=0;net.createServer(s=>{if(active>=32){s.destroy();return}active++;s.once('close',()=>active--);const t=net.connect(443,${JSON.stringify(address)});s.setTimeout(90000,()=>s.destroy());t.setTimeout(90000,()=>t.destroy());s.on('error',()=>t.destroy());t.on('error',()=>s.destroy());s.once('close',()=>t.destroy());t.once('close',()=>s.destroy());s.pipe(t).pipe(s)}).listen(443,'0.0.0.0');`;
  // The proxy receives only a fixed public destination, never credentials or workload code.
  try {
    await runProcess("docker", ["create", "--name", proxy, "--label", `deploy-agent.telegram-job=${id}`,
      "--network", "bridge", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--sysctl", "net.ipv4.ip_unprivileged_port_start=0",
      "--user", "1000:1000", "--memory", "128m", "--pids-limit", "32", "--restart", "unless-stopped",
      "--entrypoint", "node", WORKER_IMAGE, "-e", code], { signal });
    await runProcess("docker", ["network", "connect", network, proxy], { signal });
    await runProcess("docker", ["start", proxy], { signal });
    const result = await runProcess("docker", ["inspect", "--format", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, proxy], { signal });
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(result)) throw new Error("Не удалось настроить доступ к Telegram.");
    return { network, proxy, address: result };
  } catch (error) { await cleanupTelegramEgress(id); throw error; }
}

export async function cleanupTelegramEgress(id: string): Promise<void> {
  z.uuid().parse(id);
  await runProcess("docker", ["rm", "-f", `agent-telegram-proxy-${id}`], { timeoutMs: 15000 }).catch(() => {});
  await runProcess("docker", ["network", "rm", `agent-telegram-${id}`], { timeoutMs: 15000 }).catch(() => {});
}
