import { describe, expect, it } from "vitest";
import { renderKubernetesPlan } from "../src/deploy/kubernetes-plan.js";
import type { ComposeApplicationPlan } from "../src/deploy/compose-plan.js";
import { startLocalKubernetes } from "../src/deploy/kubernetes-local.js";

const app: ComposeApplicationPlan = {
  services: {
    api: { image: "node:22", command: ["node", "server.js"], environment: { DB_PASSWORD: "${DB_PASSWORD}" }, dependsOn: ["postgres"], dependencyConditions: { postgres: "service_healthy" }, ports: [3000], volumes: [], healthcheck: { test: ["CMD-SHELL", "node health.js"], interval: "5s", timeout: "2s", retries: 4, start_period: "20s" } },
    worker: { image: "worker:1", environment: {}, dependsOn: ["api"], dependencyConditions: {}, ports: [], volumes: [] },
    postgres: { image: "postgres:16", environment: {}, dependsOn: [], dependencyConditions: {}, ports: [], volumes: [{ name: "db_data", target: "/var/lib/postgresql/data" }] },
  }, volumes: ["db_data"],
};
const images = { api: "registry.example/api:latest", worker: "registry.example/worker:latest", postgres: "postgres:16" };
const envs = { api: { DB_PASSWORD: "value with $ literal" }, worker: {}, postgres: {} };
const users = { api: "node", worker: "1000:1000", postgres: "999:999" };
const render = () => renderKubernetesPlan(app, images, envs, users, "demo-space", "api", 3000);
describe("renderKubernetesPlan", () => {
  it("explains the local Kubernetes external API limitation before creating resources", async () => {
    const copy = structuredClone(app);
    copy.services.api!.egressDestinations = ["1.1.1.1"];
    await expect(startLocalKubernetes({ id: "7128fc3b-0264-4579-8dfe-414cbb904ad4", directory: "unused",
      plan: copy, images, environments: envs, users, entryService: "api", entryPort: 3000, progress: () => {} },
    new AbortController().signal)).rejects.toThrow(/внешними HTTPS API/);
  });
  it("renders the selected component resource profile", () => {
    const copy = structuredClone(app); copy.services.api!.resourceProfile = "medium";
    const result = renderKubernetesPlan(copy, images, envs, users, "demo-space", "api", 3000);
    const api = result.resources.find((item: any) => item.kind === "Deployment" && item.metadata.name === "api") as any;
    expect(api.spec.template.spec.containers[0].resources.limits).toEqual({ cpu: "1000m", memory: "1024Mi" });
  });
  it("changes the pod template for an environment-only update without publishing secret values", () => {
    const revisionId = "7128fc3b-0264-4579-8dfe-414cbb904ad4";
    const result = renderKubernetesPlan(app, images, envs, users, "demo-space", "api", 3000, { revisionId });
    const api = result.resources.find((item: any) => item.kind === "Deployment" && item.metadata.name === "api") as any;
    expect(api.spec.template.metadata.annotations).toEqual({ "deploy-agent/revision": revisionId });
    expect(JSON.stringify(result.resources)).not.toContain(envs.api.DB_PASSWORD);
  });
  it("preserves a custom container hostname as a namespace-scoped DNS alias", () => {
    const copy = structuredClone(app); copy.services.postgres!.aliases = ["database"];
    const result = renderKubernetesPlan(copy, images, envs, users, "demo-space", "api", 3000);
    expect(result.resources.find((item) => (item as any).kind === "Service" && (item as any).metadata.name === "database"))
      .toMatchObject({ metadata: { namespace: "demo-space" }, spec: { type: "ExternalName", externalName: "postgres.demo-space.svc.cluster.local" } });
  });
  it("builds namespaced restricted resources, dependency order, and separate secrets", () => {
    const result = render();
    expect(result.serviceOrder).toEqual(["postgres", "api", "worker"]);
    expect((result.resources.find((item) => (item as any).kind === "Namespace") as any).metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
    expect(result.secrets).toHaveLength(2);
    expect(result.secrets[0]).toMatchObject({ kind: "Secret", metadata: { name: "api-environment", namespace: "demo-space" }, data: { DB_PASSWORD: Buffer.from(envs.api.DB_PASSWORD!).toString("base64") } });
    const apiDeployment = result.resources.find((item) => (item as any).kind === "Deployment" && (item as any).metadata.name === "api") as any;
    expect(apiDeployment.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: "api-environment" } }]);
  });

  it("creates internal component DNS services, exposes only the entry service, and infers database ports", () => {
    const result = render();
    const services = result.resources.filter((item) => (item as any).kind === "Service") as any[];
    expect(services.find((item) => item.metadata.name === "api").spec).toMatchObject({ type: "ClusterIP", ports: [{ port: 3000, targetPort: 3000 }] });
    expect(services.find((item) => item.metadata.name === "api-public").spec).toMatchObject({ type: "NodePort", ports: [{ port: 3000, targetPort: 3000, nodePort: 30080 }] });
    expect(services.find((item) => item.metadata.name === "postgres").spec.ports).toEqual([{ name: "p5432", port: 5432, targetPort: 5432, protocol: "TCP" }]);
    expect(services.find((item) => item.metadata.name === "worker").spec).toMatchObject({ type: "ClusterIP", clusterIP: "None", publishNotReadyAddresses: true });
    expect(result.resources.find((item) => (item as any).kind === "NetworkPolicy")).toMatchObject({ spec: { policyTypes: ["Ingress", "Egress"] } });
  });

  it("sets bounded non-root pods, readonly filesystems, resource caps, and probes without liveness", () => {
    const result = render();
    const deployment = result.resources.find((item) => (item as any).kind === "Deployment" && (item as any).metadata.name === "api") as any;
    const pod = deployment.spec.template.spec;
    const container = pod.containers[0];
    expect(pod).toMatchObject({ automountServiceAccountToken: false, securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 } });
    expect(container.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } });
    expect(container.resources).toEqual({ requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "500m", memory: "512Mi" } });
    expect(container.readinessProbe).toMatchObject({ exec: { command: ["sh", "-c", "node health.js"] }, periodSeconds: 5, timeoutSeconds: 2, initialDelaySeconds: 20 });
    expect(container.startupProbe).toBeDefined();
    expect(container.livenessProbe).toBeUndefined();
  });

  it("uses persistent read-only volume mounts and safe tmpfs for temporary paths", () => {
    const result = render();
    const pvc = result.resources.find((item) => (item as any).kind === "PersistentVolumeClaim") as any;
    const deployment = result.resources.find((item) => (item as any).kind === "Deployment" && (item as any).metadata.name === "postgres") as any;
    expect(pvc.spec).toMatchObject({ accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } });
    expect(deployment.spec.strategy.type).toBe("Recreate");
    expect(deployment.spec.template.spec.volumes).toContainEqual({ name: "data-0", persistentVolumeClaim: { claimName: "demo-space-db-data" } });
    expect(deployment.spec.template.spec.containers[0].volumeMounts).toContainEqual({ name: "data-0", mountPath: "/var/lib/postgresql/data", readOnly: false });
    expect(deployment.spec.template.spec.volumes).toContainEqual({ name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } });
  });

  it("rejects invalid namespaces, underscore service names, and absent entry ports", () => {
    expect(() => renderKubernetesPlan(app, images, envs, users, "Not_Valid", "api", 3000)).toThrow();
    const underscore = { ...app, services: { ...app.services, bad_name: app.services.api } };
    expect(() => renderKubernetesPlan(underscore, { ...images, bad_name: "image" }, envs, users, "demo-space", "api", 3000)).toThrow(/DNS-именами/);
    expect(() => renderKubernetesPlan(app, images, envs, users, "demo-space", "api", 3001)).toThrow(/entryPort/);
  });
  it("preserves quoted arguments when a Compose command is a string", () => {
    const copy = structuredClone(app);
    copy.services.worker!.command = "node 'worker file.mjs'";
    const result = renderKubernetesPlan(copy, images, envs, users, "demo-space", "api", 3000);
    const worker = result.resources.find((item) => (item as any).kind === "Deployment" && (item as any).metadata.name === "worker") as any;
    expect(worker.spec.template.spec.containers[0].args).toEqual(["node", "worker file.mjs"]);
    copy.services.worker!.command = "node worker.mjs && echo finished";
    expect(() => renderKubernetesPlan(copy, images, envs, users, "demo-space", "api", 3000)).toThrow(/списком аргументов/);
  });
});
