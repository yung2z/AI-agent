import { createHash } from "node:crypto";
import { parse } from "shell-quote";
import type { ComposeApplicationPlan, ComposeServicePlan } from "./compose-plan.js";
import type { RuntimeIdentity } from "../sandbox/runtime-identity.js";
import { componentCommand } from "./component-command.js";
import { isPublicAddress } from "./health.js";
import { COMPONENT_RESOURCES } from "./component-resources.js";

export interface KubernetesRenderOptions {
  publicServiceType?: "NodePort" | "LoadBalancer";
  volumeGiB?: number;
  storageClassName?: string;
  identities?: Record<string, RuntimeIdentity>;
  revisionId?: string;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function fail(message: string): never { throw new Error(`Невозможно построить Kubernetes-план: ${message}`); }
function commandArguments(command: string | string[]): string[] {
  if (Array.isArray(command)) return command;
  const parts = parse(command, {});
  if (!parts.length || parts.some((part) => typeof part !== "string")) fail("команду с операторами оболочки задайте списком аргументов с явным sh -c.");
  return parts as string[];
}
function shortName(value: string): string {
  const normalized = value.toLowerCase().replace(/_/g, "-").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized) fail("пустое имя ресурса.");
  if (normalized.length <= 63 && DNS_LABEL.test(normalized)) return normalized;
  const suffix = createHash("sha256").update(value).digest("hex").slice(0, 8);
  const prefix = normalized.slice(0, 54).replace(/-+$/g, "");
  return `${prefix}-${suffix}`;
}
function seconds(duration: string | undefined, fallback: number, allowZero = false): number {
  if (duration === undefined) return fallback;
  const match = /^(\d+)(ns|us|ms|s|m|h)$/.exec(duration);
  if (!match) fail(`неподдерживаемая длительность проверки ${duration}.`);
  const factors: Record<string, number> = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
  const raw = Number(match[1]) * factors[match[2]!]!;
  const value = Math.ceil(raw);
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > 3600) fail("длительность проверки должна быть от 1 до 3600 секунд.");
  return value;
}
function numericIdentity(user: string | undefined, image: string): { uid: number; gid: number } {
  if (user && /^\d+(?::\d+)?$/.test(user)) {
    const [uidText, gidText] = user.split(":");
    const uid = Number(uidText), gid = Number(gidText ?? uidText);
    if (uid > 0 && uid < 2_147_483_647 && gid > 0 && gid < 2_147_483_647) return { uid, gid };
  }
  if (/^(?:docker\.io\/)?(?:library\/)?(?:postgres|redis)(?::|@)/i.test(image)) return { uid: 999, gid: 999 };
  // Official Node images use UID 1000; unknown named users get the same safe non-root fallback.
  return { uid: 1000, gid: 1000 };
}
function probe(service: ComposeServicePlan): Record<string, unknown> | undefined {
  const health = service.healthcheck;
  if (!health) return undefined;
  let command: string[];
  if (typeof health.test === "string") command = ["sh", "-c", health.test];
  else if (health.test[0] === "CMD") command = health.test.slice(1);
  else if (health.test[0] === "CMD-SHELL") command = ["sh", "-c", health.test.slice(1).join(" ")];
  else fail("healthcheck поддерживает только CMD или CMD-SHELL.");
  if (!command.length) fail("healthcheck не содержит команду.");
  const periodSeconds = seconds(health.interval, 10), initialDelaySeconds = seconds(health.start_period, 0, true);
  const base = { exec: { command }, periodSeconds, timeoutSeconds: seconds(health.timeout, 3), failureThreshold: health.retries ?? 3 };
  return { readinessProbe: { ...base, ...(initialDelaySeconds ? { initialDelaySeconds } : {}) }, startupProbe: { ...base, failureThreshold: Math.max(health.retries ?? 3, Math.ceil(initialDelaySeconds / periodSeconds)) } };
}

/** Produce only namespace-scoped Kubernetes API objects; this function performs no I/O. */
export function renderKubernetesPlan(
  plan: ComposeApplicationPlan,
  images: Record<string, string>,
  envs: Record<string, Record<string, string>>,
  users: Record<string, string>,
  namespace: string,
  entryService: string,
  entryPort: number,
  options: KubernetesRenderOptions = {},
): { resources: unknown[]; secrets: unknown[]; serviceOrder: string[] } {
  if (!DNS_LABEL.test(namespace)) fail("namespace должен быть DNS-именем длиной не более 63 символов.");
  if (options.revisionId && !/^[a-f0-9-]{36}$/.test(options.revisionId)) fail("недопустимый идентификатор версии.");
  const names = Object.keys(plan.services);
  if (!names.length || names.length > 12 || !plan.services[entryService]) fail("план должен содержать HTTP-сервис и не более 12 компонентов.");
  if (!Number.isInteger(entryPort) || entryPort < 1 || entryPort > 65535 || !plan.services[entryService]!.ports.includes(entryPort)) fail("entryPort должен совпадать с внутренним портом HTTP-сервиса.");
  const k8sNameByService = new Map<string, string>();
  const uniqueNames = new Set<string>();
  for (const name of names) {
    if (!/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) fail(`имя сервиса ${name} несовместимо с DNS-именами Kubernetes (разрешены строчные буквы, цифры и дефис).`);
    const resourceName = shortName(name);
    if (uniqueNames.has(resourceName)) fail("имена сервисов конфликтуют после нормализации.");
    uniqueNames.add(resourceName); k8sNameByService.set(name, resourceName);
    if (typeof images[name] !== "string" || !images[name]!.trim() || /[\s\u0000-\u001f]/.test(images[name]!)) fail(`отсутствует корректный образ для ${name}.`);
    if (Object.keys(envs[name] ?? {}).length > 80) fail(`сервис ${name} превышает лимит переменных окружения.`);
  }
  const publicServiceName = shortName(`${k8sNameByService.get(entryService)!}-public`);
  if (uniqueNames.has(publicServiceName)) fail(`имя публичного Service ${publicServiceName} конфликтует с именем компонента.`);
  for (const name of Object.keys(images)) if (!plan.services[name]) fail(`образ относится к неизвестному сервису ${name}.`);
  for (const name of Object.keys(envs)) if (!plan.services[name]) fail(`окружение относится к неизвестному сервису ${name}.`);
  if (names.includes(shortName(`${entryService}-public`))) fail("имя HTTP-сервиса с суффиксом -public зарезервировано для входа.");
  const order: string[] = [], visiting = new Set<string>(), visited = new Set<string>();
  function visit(name: string): void {
    if (visiting.has(name)) fail("зависимости сервисов образуют цикл.");
    if (visited.has(name)) return;
    visiting.add(name);
    for (const dependency of plan.services[name]!.dependsOn) {
      if (!plan.services[dependency]) fail(`неизвестная зависимость ${dependency}.`);
      visit(dependency);
    }
    visiting.delete(name); visited.add(name); order.push(name);
  }
  names.forEach(visit);

  const resources: unknown[] = [{ apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: {
    "pod-security.kubernetes.io/enforce": "restricted", "pod-security.kubernetes.io/enforce-version": "latest",
    "pod-security.kubernetes.io/audit": "restricted", "pod-security.kubernetes.io/warn": "restricted",
  } } }];
  const secrets: unknown[] = [];
  const volumeResourceNames = new Map<string, string>();
  const pvcNames = new Set<string>();
  for (const volume of plan.volumes) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(volume)) fail(`недопустимое имя тома ${volume}.`);
    const pvc = shortName(`${namespace}-${volume}`);
    if (pvcNames.has(pvc)) fail("имена томов конфликтуют после нормализации.");
    pvcNames.add(pvc); volumeResourceNames.set(volume, pvc);
    resources.push({ apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: pvc, namespace, labels: { "app.kubernetes.io/managed-by": "deploy-agent" } },
      spec: { accessModes: ["ReadWriteOnce"], ...(options.storageClassName ? { storageClassName: options.storageClassName } : {}),
        resources: { requests: { storage: `${options.volumeGiB ?? 1}Gi` } } } });
  }
  for (const name of names) {
    const service = plan.services[name]!;
    if (service.egressDestinations?.length) {
      if (name !== "agent-api-egress" || service.egressDestinations.some(address => !/^\d+\.\d+\.\d+\.\d+$/.test(address) || !isPublicAddress(address))) fail("недопустимый адрес API.");
      resources.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "application-api-egress", namespace },
        spec: { podSelector: { matchLabels: { "app.kubernetes.io/name": name } }, policyTypes: ["Egress"],
          egress: [{ to: service.egressDestinations.map(address => ({ ipBlock: { cidr: `${address}/32` } })), ports: [{ protocol: "TCP", port: 443 }] }] } });
    }
    const resourceName = k8sNameByService.get(name)!;
    const image = images[name]!;
    const identity = numericIdentity(users[name], image);
    const account = options.identities?.[name];
    if (account) resources.push({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: `${resourceName}-identity`, namespace },
      data: { passwd: account.passwd, group: account.group } });
    const secretName = shortName(`${resourceName}-environment`);
    const env = { ...envs[name] };
    // PVC roots are owned by the storage provisioner. PostgreSQL must own its
    // data directory to chmod it, so initialize a child directory as its user.
    if (/^(?:docker\.io\/(?:library\/)?)?postgres(?::|@)/.test(service.image ?? "") &&
      service.volumes.some((volume) => volume.target === "/var/lib/postgresql/data") && !env.PGDATA) {
      env.PGDATA = "/var/lib/postgresql/data/pgdata";
    }
    for (const [key, value] of Object.entries(env)) if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail(`недопустимое значение окружения ${name}.${key}.`);
    if (Object.keys(env).length) secrets.push({ apiVersion: "v1", kind: "Secret", metadata: { name: secretName, namespace, labels: { "app.kubernetes.io/managed-by": "deploy-agent" } }, type: "Opaque",
      data: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, Buffer.from(value, "utf8").toString("base64")])) });

    const usedTargets = new Set<string>();
    const mounts = (service.volumes ?? []).map((volume, index) => {
      const claimName = volumeResourceNames.get(volume.name);
      if (!claimName) fail(`volume ${volume.name} не объявлен.`);
      if (usedTargets.has(volume.target)) fail(`сервис ${name} монтирует несколько томов в ${volume.target}.`);
      usedTargets.add(volume.target);
      const volumeName = `data-${index}`;
      return { mount: { name: volumeName, mountPath: volume.target, readOnly: volume.readOnly ?? false }, volume: { name: volumeName, persistentVolumeClaim: { claimName } } };
    });
    const ports = [...new Set(service.ports)];
    for (const port of ports) if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`недопустимый порт сервиса ${name}.`);
    const imageLower = service.image?.toLowerCase() ?? image.toLowerCase();
    const inferredPorts = ports.length ? ports : /(?:^|\/|:)(?:postgres|postgresql)(?::|@|$)/.test(imageLower) ? [5432] : /(?:^|\/|:)(?:redis)(?::|@|$)/.test(imageLower) ? [6379] : [];
    const namedPorts = inferredPorts.map((port) => ({ name: `p${port}`, port, targetPort: port, protocol: "TCP" }));
    resources.push({ apiVersion: "v1", kind: "Service", metadata: { name: resourceName, namespace, labels: { "app.kubernetes.io/name": resourceName, "app.kubernetes.io/managed-by": "deploy-agent" } },
      spec: { ...(namedPorts.length ? { type: "ClusterIP", ports: namedPorts } : { type: "ClusterIP", clusterIP: "None", publishNotReadyAddresses: true }), selector: { "app.kubernetes.io/name": resourceName } } });
    for (const alias of service.aliases ?? []) {
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(alias) || names.includes(alias) || alias.endsWith("-public")) fail("имя контейнера не подходит для DNS-адреса Kubernetes.");
      resources.push({ apiVersion: "v1", kind: "Service", metadata: { name: alias, namespace },
        spec: { type: "ExternalName", externalName: `${resourceName}.${namespace}.svc.cluster.local` } });
    }
    if (name === entryService) resources.push({ apiVersion: "v1", kind: "Service", metadata: { name: shortName(`${resourceName}-public`), namespace,
      ...(options.publicServiceType === "LoadBalancer" ? { annotations: { "networking.cloud.ru/load-balancer-type": "external" } } : {}),
      labels: { "app.kubernetes.io/name": resourceName, "app.kubernetes.io/managed-by": "deploy-agent" } },
      spec: { type: options.publicServiceType ?? "NodePort", ports: [{ name: `p${entryPort}`, port: options.publicServiceType === "LoadBalancer" ? 80 : entryPort,
        targetPort: entryPort, protocol: "TCP", ...(options.publicServiceType === "LoadBalancer" ? {} : { nodePort: 30080 }) }], selector: { "app.kubernetes.io/name": resourceName } } });
    const container: Record<string, unknown> = {
      name: resourceName, image, imagePullPolicy: "IfNotPresent", ports: namedPorts.map(({ name: portName, port, protocol }) => ({ name: portName, containerPort: port, protocol })),
      resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: {
        cpu: `${COMPONENT_RESOURCES[service.resourceProfile ?? "small"].cpu * 1000}m`,
        memory: `${COMPONENT_RESOURCES[service.resourceProfile ?? "small"].memoryMiB}Mi` } },
      securityContext: { runAsNonRoot: true, runAsUser: identity.uid, runAsGroup: identity.gid, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
      volumeMounts: [...mounts.map((entry) => entry.mount), { name: "tmp", mountPath: "/tmp" }, { name: "run", mountPath: "/run" },
        { name: "web-cache", mountPath: "/var/cache/nginx" },
        ...(account ? [{ name: "identity", mountPath: "/etc/passwd", subPath: "passwd", readOnly: true },
          { name: "identity", mountPath: "/etc/group", subPath: "group", readOnly: true }] : [])],
      ...(Object.keys(env).length ? { envFrom: [{ secretRef: { name: secretName } }] } : {}),
      ...(service.entrypoint === undefined ? {} : { command: commandArguments(service.entrypoint) }),
      ...(service.command === undefined ? {} : { args: commandArguments(service.command) }),
      ...(service.workingDir === undefined ? {} : { workingDir: service.workingDir }),
      ...probe(service),
    };
    if (service.initialization?.length) {
      const prepared = componentCommand(service);
      container.command = prepared.entrypoint;
      container.args = prepared.command;
    }
    resources.push({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: resourceName, namespace, labels: { "app.kubernetes.io/name": resourceName, "app.kubernetes.io/managed-by": "deploy-agent" } },
      spec: { replicas: 1, ...(mounts.length ? { strategy: { type: "Recreate" } } : { strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } } }), selector: { matchLabels: { "app.kubernetes.io/name": resourceName } },
        template: { metadata: { labels: { "app.kubernetes.io/name": resourceName },
          ...(options.revisionId ? { annotations: { "deploy-agent/revision": options.revisionId } } : {}) }, spec: { automountServiceAccountToken: false, serviceAccountName: "default", securityContext: { runAsNonRoot: true, runAsUser: identity.uid, runAsGroup: identity.gid, fsGroup: identity.gid, seccompProfile: { type: "RuntimeDefault" } },
          containers: [container], volumes: [...mounts.map((entry) => entry.volume), { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
            { name: "run", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } }, { name: "web-cache", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
            ...(account ? [{ name: "identity", configMap: { name: `${resourceName}-identity`, defaultMode: 0o444 } }] : [])] } } } });
  }
  resources.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "application-isolation", namespace },
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"],
      ingress: [
        { from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } } }] },
      ],
      egress: [
        { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } } }] },
        { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }], ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
      ],
    } });
  resources.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "public-entry", namespace },
    spec: { podSelector: { matchLabels: { "app.kubernetes.io/name": k8sNameByService.get(entryService)! } }, policyTypes: ["Ingress"],
      ingress: [{ from: [{ ipBlock: { cidr: "0.0.0.0/0" } }], ports: [{ protocol: "TCP", port: entryPort }] }] } });
  return { resources, secrets, serviceOrder: order };
}
