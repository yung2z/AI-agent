import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { userInfo } from "node:os";
import { z } from "zod";
import { runProcess } from "../sandbox/process.js";
import { trackProgress } from "../sandbox/progress.js";
import { JOBS_ROOT, JobSchema, loadJobs, saveJob } from "./jobs.js";
import type { ComposeApplicationPlan } from "./compose-plan.js";
import { renderKubernetesPlan } from "./kubernetes-plan.js";

const KIND_VERSION = "v0.33.0";
const NODE_IMAGE = "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed";
const KIND_CHECKSUMS: Record<string, string> = {
  "windows-amd64": "4b22adaa135368c5a465d56bbd8e520cbea87272a06ca00b6078e7b81515c9fc",
  "linux-amd64": "aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d",
};

async function kindExecutable(signal: AbortSignal): Promise<string> {
  const platform = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;
  const expected = KIND_CHECKSUMS[platform];
  if (!expected) throw new Error("Локальный Kubernetes пока поддерживает Windows/Linux amd64.");
  const directory = path.resolve(".deploy-agent", "tools");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, `kind-${KIND_VERSION}${process.platform === "win32" ? ".exe" : ""}`);
  let bytes = await readFile(filename).catch(() => undefined);
  if (!bytes) {
    const response = await fetch(`https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-${platform}`, { signal });
    if (!response.ok || !response.body) throw new Error("Не удалось загрузить kind с официального GitHub.");
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > 64 * 1024 * 1024) throw new Error("Файл kind превышает лимит."); chunks.push(chunk); }
    bytes = Buffer.concat(chunks);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("Контрольная сумма kind не совпала.");
    await writeFile(filename, bytes, { mode: 0o700 });
    await chmod(filename, 0o700);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("Локальный kind повреждён. Удалите его из .deploy-agent/tools.");
  return filename;
}

export interface LocalKubernetesInput {
  id: string; directory: string; plan: ComposeApplicationPlan;
  images: Record<string, string>; environments: Record<string, Record<string, string>>; users: Record<string, string>;
  entryService: string; entryPort: number; progress: (message: string) => void;
  updating?: boolean;
  resuming?: boolean;
  revisionId?: string;
}

export async function startLocalKubernetes(input: LocalKubernetesInput, signal: AbortSignal): Promise<string> {
  const { id, directory, progress } = input;
  z.uuid().parse(id);
  if (Object.values(input.plan.services).some(service => service.egressDestinations?.length)) {
    throw new Error("Для локальной проверки компонентов с внешними HTTPS API выберите Docker Compose. Локальному Kubernetes требуется отдельная настройка сети для этого сценария.");
  }
  const name = `agent-${id}`, network = `agent-k8s-${id}`;
  const executable = await kindExecutable(signal);
  const kubeconfig = path.join(directory, "kubeconfig");
  const config = path.join(directory, "kind.json");
  const docker = (args: string[]) => runProcess("docker", args, { signal, timeoutMs: 120_000 });
  const kubectl = (args: string[], stdin?: string) => runProcess("kubectl", ["--kubeconfig", kubeconfig, ...args],
    { signal, timeoutMs: 180_000, ...(stdin === undefined ? {} : { stdin }), label: "Локальный Kubernetes" });
  const images: Record<string, string> = {};
  const tagged = new Map<string, string>();
  for (const [service, image] of Object.entries(input.images)) {
    let tag = tagged.get(image);
    if (!tag) {
      const imageId = await docker(["image", "inspect", "--format", "{{.Id}}", image]);
      if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Недопустимый идентификатор Kubernetes-образа.");
      tag = `deploy-agent-k8s:${id}-${tagged.size}-${imageId.slice(7, 19)}`;
      await docker(["tag", image, tag]); tagged.set(image, tag);
    }
    images[service] = tag;
  }
  const plan = renderKubernetesPlan(input.plan, images, input.environments, input.users, name, input.entryService, input.entryPort,
    { revisionId: input.revisionId ?? id });
  await writeFile(path.join(directory, "kubernetes.json"), JSON.stringify({ apiVersion: "v1", kind: "List", items: plan.resources }, null, 2), { mode: 0o600 });
  await writeFile(config, JSON.stringify({ kind: "Cluster", apiVersion: "kind.x-k8s.io/v1alpha4",
    networking: { apiServerAddress: "127.0.0.1" }, nodes: [{ role: "control-plane", image: NODE_IMAGE,
      extraPortMappings: [{ containerPort: 30080, hostPort: 0, listenAddress: "127.0.0.1", protocol: "TCP" }] }] }), { mode: 0o600 });
  try {
    if (!input.updating) {
      await docker(["network", "create", "--label", `deploy-agent.kubernetes-job=${id}`, network]);
      progress("Создаём отдельный Kubernetes внутри Docker");
      let stage = "Загружаем образ узла Kubernetes для первого запуска";
      await trackProgress("Подготавливаем локальный Kubernetes", () => runProcess(executable,
        ["create", "cluster", "--name", name, "--config", config, "--kubeconfig", kubeconfig, "--wait", "180s"],
        { signal, env: { KIND_EXPERIMENTAL_DOCKER_NETWORK: network }, timeoutMs: 10 * 60_000,
          stderrFile: path.join(directory, "kind-create.log"), label: "Создание локального Kubernetes",
          onStderrLine: (line) => {
            if (line.includes("Preparing nodes")) stage = "Создаём узел Kubernetes";
            if (line.includes("Starting control-plane")) stage = "Запускаем управление кластером";
            if (line.includes("Installing CNI")) stage = "Настраиваем сеть контейнеров";
            if (line.includes("Installing StorageClass")) stage = "Настраиваем хранилище данных";
            if (line.includes("Waiting")) stage = "Ожидаем готовности Kubernetes";
          } }), ({ elapsedSeconds }) => progress(`${stage} · ${elapsedSeconds} с`));
      if (process.platform === "win32") await runProcess("icacls", [kubeconfig, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { signal });
      else await chmod(kubeconfig, 0o600);
    } else {
      const label = await docker(["inspect", "--format", '{{index .Config.Labels "io.x-k8s.kind.cluster"}}', `${name}-control-plane`]);
      if (label !== name) throw new Error("Локальный Kubernetes не принадлежит этому приложению.");
    }
    for (const tag of tagged.values()) {
      progress("Передаём образ приложения в локальный Kubernetes");
      await trackProgress("Переносим образ в Kubernetes", () => runProcess(executable,
        ["load", "docker-image", "--name", name, tag], { signal, timeoutMs: 5 * 60_000, label: "Загрузка образа в Kubernetes" }),
        ({ elapsedSeconds }) => progress(`Переносим образ в Kubernetes · ${elapsedSeconds} с`));
    }
    // kind's default CNI does not enforce NetworkPolicy. Apply the local test
    // cluster's egress boundary in its trusted node, before project pods start.
    const node = `${name}-control-plane`;
    if (!input.updating) {
      await docker(["exec", node, "iptables", "-I", "FORWARD", "1", "-s", "10.244.0.0/16", "!", "-d", "10.244.0.0/16", "-j", "REJECT"]);
      await docker(["exec", node, "iptables", "-I", "FORWARD", "1", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"]);
    }
    const shared = plan.resources.filter((resource) => (resource as { kind: string }).kind !== "Deployment");
    await kubectl(["apply", "--server-side", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: shared }));
    await kubectl(["apply", "--server-side", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: plan.secrets }));
    for (const service of plan.serviceOrder) {
      progress(`Запускаем Kubernetes-сервис ${service}`);
      const deployment = plan.resources.find((resource) => {
        const object = resource as { kind: string; metadata: { name: string } };
        return object.kind === "Deployment" && object.metadata.name === service;
      });
      await kubectl(["apply", "--server-side", "-f", "-"], JSON.stringify(deployment));
      await kubectl(["--namespace", name, "rollout", "status", `deployment/${service}`, "--timeout=150s"]);
    }
    const endpoint = await docker(["port", `${name}-control-plane`, "30080/tcp"]);
    const port = /^127\.0\.0\.1:(\d+)$/.exec(endpoint)?.[1];
    if (!port) throw new Error("Не удалось получить локальный URL Kubernetes.");
    return `http://127.0.0.1:${port}`;
  } catch (error) {
    if (!input.updating) await stopLocalKubernetes(id).catch(() => {});
    throw error;
  }
}

export async function stopLocalKubernetes(jobId: string): Promise<void> {
  z.uuid().parse(jobId);
  let directory = path.join(JOBS_ROOT, jobId);
  let job = JobSchema.parse(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")));
  if (job.id !== jobId || job.deploymentTarget !== "local-kubernetes") throw new Error("Задание другого типа.");
  jobId = job.deploymentId ?? jobId;
  directory = path.join(JOBS_ROOT, jobId);
  const name = `agent-${jobId}`;
  const nodes = await runProcess("docker", ["ps", "-aq", "--filter", `label=io.x-k8s.kind.cluster=${name}`]);
  for (const node of nodes.split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(node)) throw new Error("Недопустимый ID узла Kubernetes.");
    await runProcess("docker", ["rm", "-fv", node], { timeoutMs: 90_000 });
  }
  const networks = await runProcess("docker", ["network", "ls", "-q", "--filter", `label=deploy-agent.kubernetes-job=${jobId}`]);
  for (const network of networks.split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(network)) throw new Error("Недопустимый ID сети Kubernetes.");
    await runProcess("docker", ["network", "rm", network]);
  }
  for (const version of await loadJobs()) {
    if ((version.job.deploymentId ?? version.job.id) !== jobId) continue;
    version.job.deployed = false;
    version.job.createAttempted = false;
    delete version.job.url;
    version.job.status = "cancelled";
    await saveJob(version.directory, version.job);
  }
}

export async function localKubernetesStatus(jobId: string) {
  z.uuid().parse(jobId);
  const directory = path.join(JOBS_ROOT, jobId);
  const job = JobSchema.parse(JSON.parse(await readFile(path.join(directory, "job.json"), "utf8")));
  if (job.id !== jobId || job.deploymentTarget !== "local-kubernetes") throw new Error("Задание другого типа.");
  const rootId = job.deploymentId ?? jobId;
  return JSON.parse(await runProcess("kubectl", ["--kubeconfig", path.join(JOBS_ROOT, rootId, "kubeconfig"), "--namespace", `agent-${rootId}`, "get", "pods", "-o", "json"], { timeoutMs: 20_000 }));
}
