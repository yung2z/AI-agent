import { isPublicAddress, resolveHealthAddresses } from "./health.js";
import type { ComposeApplicationPlan } from "./compose-plan.js";

/** The application receives a TLS tunnel. The relay gets public destinations and never application credentials. */
export async function addApplicationEgress(plan: ComposeApplicationPlan, signal: AbortSignal): Promise<string[]> {
  const clients = Object.entries(plan.services).filter(([, service]) => service.egressHosts?.length);
  if (!clients.length) return [];
  const name = "agent-api-egress";
  if (plan.services[name] || Object.keys(plan.services).length >= 12) throw new Error("Для шлюза внешних API нужно свободное имя agent-api-egress и место в плане.");
  const allowed: Record<string, string> = {};
  for (const host of [...new Set(clients.flatMap(([, service]) => service.egressHosts!))]) {
    if (!/^[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]$/.test(host)) throw new Error("Недопустимое доменное имя внешнего API.");
    const addresses = await resolveHealthAddresses(host, signal);
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new Error("Внешний API не разрешился в публичный адрес.");
    const address = addresses.find(item => item.family === 4)?.address;
    if (!address) throw new Error("Для шлюза внешнего API требуется IPv4.");
    allowed[host] = address;
  }
  const command = `const http=require('node:http'),net=require('node:net'),allowed=${JSON.stringify(allowed)};let active=0;
const server=http.createServer((q,r)=>{r.writeHead(q.url==='/health'?200:405);r.end()});
server.on('connect',(q,s,head)=>{const m=/^([a-z0-9.-]+):443$/.exec(q.url||'');if(!m||!Object.hasOwn(allowed,m[1])||active>=32){s.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n');return}active++;s.once('close',()=>active--);
const t=net.connect(443,allowed[m[1]],()=>{s.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');if(head.length)t.write(head);s.pipe(t).pipe(s)});
s.setTimeout(90000,()=>s.destroy());t.setTimeout(90000,()=>t.destroy());s.on('error',()=>t.destroy());t.on('error',()=>s.destroy());s.once('close',()=>t.destroy());t.once('close',()=>s.destroy())});server.headersTimeout=10000;server.listen(8080,'0.0.0.0');`;
  plan.services[name] = { image: "node:22-alpine", entrypoint: ["node"], command: ["-e", command],
    environment: {}, dependsOn: [], dependencyConditions: {}, volumes: [], ports: [8080], egressDestinations: [...new Set(Object.values(allowed))],
    healthcheck: { test: ["CMD", "node", "-e", "require('http').get('http://127.0.0.1:8080/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"],
      interval: "2s", timeout: "2s", retries: 15, start_period: "2s" } };
  for (const [, service] of clients) {
    service.environment.HTTPS_PROXY = `http://${name}:8080`;
    service.dependsOn.push(name);
    service.dependencyConditions[name] = "service_healthy";
  }
  return Object.keys(allowed);
}
