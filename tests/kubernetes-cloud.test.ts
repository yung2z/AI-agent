import { describe, expect, it, vi } from "vitest";
import { ManagedKubernetes, KubernetesConfigSchema } from "../src/cloudru/kubernetes.js";
import { trustedKubeConfig, kubernetesRuntimeDigest } from "../src/deploy/kubernetes-cloud.js";
import { renderKubernetesPlan } from "../src/deploy/kubernetes-plan.js";
import { setTimeout as delay } from "node:timers/promises";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }));

const projectId = "1ab32eaa-e397-41a4-bd24-4a118299a423";
const jobId = "94f65432-1524-4219-ab45-51d73252a127";
const clusterId = "3525876c-d299-42b9-bcf6-6e404042e819";
const config = { projectId, registry: "example.cr.cloud.ru", keyId: "controller-key", keySecret: "controller-secret" };
const owner = KubernetesConfigSchema.parse({ projectId, clusterServiceAccountId: clusterId, subnetId: jobId, zoneId: clusterId,
  controlPlaneFlavorId: jobId, workerFlavorId: jobId, version: "v1.36.3" });
const cluster = { id: clusterId, projectId, name: `agent-${jobId}`, status: "OBJECT_STATUS_RUNNING",
  networkConfiguration: { cpEndpoints: [{ network: "NETWORK_TYPE_PUBLIC", address: "https://203.0.113.20:6443" }] } };

describe("managed Kubernetes boundaries", () => {
  it("compares saved runtime plans independently of object key order", () => {
    const before = { images: { worker: "image-b", api: "image-a" }, plan: { services: { api: { ports: [8080], environment: { B: "2", A: "1" } } } } };
    const restored = { plan: { services: { api: { environment: { A: "1", B: "2" }, ports: [8080] } } }, images: { api: "image-a", worker: "image-b" } };
    expect(kubernetesRuntimeDigest(before)).toBe(kubernetesRuntimeDigest(restored));
    expect(kubernetesRuntimeDigest(before)).not.toBe(kubernetesRuntimeDigest({ ...restored, images: { api: "changed", worker: "image-b" } }));
  });
  it("retries a transient status read and observes readiness at the full hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(delay).mockImplementation(async milliseconds => { vi.setSystemTime(Date.now() + Number(milliseconds)); });
    try {
      let observations = 0;
      const request = vi.fn(async (url: string) => {
        if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "token" });
        observations++;
        if (observations === 2) return Response.json({}, { status: 503 });
        return Response.json({ clusters: [{ ...cluster, status: observations > 60 ? "OBJECT_STATUS_RUNNING" : "OBJECT_STATUS_CREATING" }] });
      });
      const progress = vi.fn();
      const result = await new ManagedKubernetes(config, request as typeof fetch).waitReady(jobId, new AbortController().signal, progress);
      expect(result.id).toBe(clusterId);
      expect(observations).toBe(61);
      expect(progress).toHaveBeenCalledWith(expect.stringContaining("Повторяем через минуту"));
    } finally { vi.mocked(delay).mockReset(); vi.useRealTimers(); }
  });
  it("waits for a cluster that takes forty minutes to become ready", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(delay).mockImplementation(async milliseconds => { vi.setSystemTime(Date.now() + Number(milliseconds)); });
    try {
      let observations = 0;
      const request = vi.fn(async (url: string) => {
        if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "token" });
        observations++;
        return Response.json({ clusters: [{ ...cluster, status: observations > 40 ? "OBJECT_STATUS_RUNNING" : "OBJECT_STATUS_CREATING" }] });
      });
      const progress = vi.fn();
      const result = await new ManagedKubernetes(config, request as typeof fetch)
        .waitReady(jobId, new AbortController().signal, progress);
      expect(result.id).toBe(clusterId);
      expect(progress).toHaveBeenCalledWith(expect.stringContaining("39 мин"));
      expect(observations).toBe(41);
      expect(delay).toHaveBeenCalledWith(60000, undefined, expect.anything());
    } finally { vi.mocked(delay).mockReset(); vi.useRealTimers(); }
  });
  it("uses the owner-selected release channel and CNI without accepting arbitrary plugins", async () => {
    const request = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "token" });
      const payload = JSON.parse(String(options?.body));
      expect(payload).toMatchObject({ releaseChannel: "RELEASE_CHANNEL_REGULAR", networkConfiguration: { networkPlugin: { cilium: { enabled: true } } } });
      return Response.json({ resourceId: clusterId, id: "operation_regular" });
    });
    await new ManagedKubernetes(config, request as typeof fetch).create(jobId,
      { ...owner, version: "v1.36.4", releaseChannel: "RELEASE_CHANNEL_REGULAR", networkPlugin: "cilium" }, AbortSignal.timeout(1000));
    expect(() => KubernetesConfigSchema.parse({ ...owner, networkPlugin: "host" })).toThrow();
  });
  it("creates the approved fixed-size cluster using controller credentials only at IAM", async () => {
    const request = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "short-lived-token" });
      expect(url).toBe("https://mk8s.api.cloud.ru/v3/clusters");
      expect(options?.headers).toMatchObject({ Authorization: "Bearer short-lived-token" });
      const payload = JSON.parse(String(options?.body));
      expect(payload).toMatchObject({ name: `agent-${jobId}`, projectId,
        controlPlaneConfiguration: { sizingConfiguration: { masterCount: 1, flavorId: owner.controlPlaneFlavorId } },
        identityConfiguration: { clusterSaId: owner.clusterServiceAccountId },
        networkConfiguration: { networkPlugin: { calico: { enabled: true } } } });
      expect(JSON.stringify(payload)).not.toContain(config.keySecret);
      return Response.json({ resourceId: clusterId, id: "operation_1" });
    });
    const api = new ManagedKubernetes(config, request as typeof fetch);
    expect(await api.create(jobId, owner, AbortSignal.timeout(1000))).toEqual({ resourceId: clusterId, id: "operation_1" });
    expect(request).toHaveBeenCalledTimes(2);
    await expect(api.create("untrusted-name", owner, AbortSignal.timeout(1000))).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not delete a cluster belonging to a different job or project", async () => {
    const request = vi.fn(async (url: string) => url.includes("iam.api.cloud.ru")
      ? Response.json({ access_token: "token" })
      : Response.json({ clusters: [{ ...cluster, name: "customer-owned-cluster" }, { ...cluster, projectId: jobId }] }));
    await new ManagedKubernetes(config, request as typeof fetch).remove(jobId, AbortSignal.timeout(1000));
    expect(request.mock.calls.every(([, options]: unknown[]) => !(options as RequestInit | undefined)?.method?.includes("DELETE"))).toBe(true);
  });

  it("reconciles a transient create failure and retries the identical unique job name once", async () => {
    const payloads: string[] = [];
    const request = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "token" });
      if (options?.method === "POST") {
        payloads.push(String(options.body));
        return payloads.length === 1 ? Response.json({}, { status: 500 }) : Response.json({ resourceId: clusterId, id: "operation_2" });
      }
      return Response.json({ clusters: [] });
    });
    const result = await new ManagedKubernetes(config, request as typeof fetch).create(jobId, owner, AbortSignal.timeout(5000));
    expect(result.resourceId).toBe(clusterId);
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toBe(payloads[1]);
  });

  it("keeps provider exec commands and embedded credentials out of the rebuilt kubeconfig", () => {
    const raw = JSON.stringify({ clusters: [{ cluster: { server: "https://203.0.113.20:6443", "certificate-authority-data": "Y2E=" } }],
      users: [{ user: { exec: { command: "malicious-project-command" }, token: "provider-embedded-token" } }] });
    const result = JSON.stringify(trustedKubeConfig(raw, cluster, "C:/controller/private/token"));
    expect(result).toContain("tokenFile");
    expect(result).not.toMatch(/malicious-project-command|provider-embedded-token|exec/);
    expect(() => trustedKubeConfig(raw.replace("203.0.113.20", "127.0.0.1"), cluster, "token")).toThrow(/не совпадает/);
    expect(() => trustedKubeConfig(raw.replace('"certificate-authority-data":"Y2E="', '"insecure-skip-tls-verify":true'), cluster, "token")).toThrow();
  });

  it("pins the provider's private endpoint and TLS identity while using an owner-configured local tunnel", () => {
    const privateCluster = { ...cluster, networkConfiguration: { cpEndpoints: [{ network: "NETWORK_TYPE_PRIVATE", address: "https://10.0.0.140:6443" }] } };
    const raw = JSON.stringify({ clusters: [{ cluster: { server: "https://10.0.0.140:6443", "certificate-authority-data": "Y2E=" } }] });
    expect(() => trustedKubeConfig(raw, privateCluster, "token")).toThrow();
    const result = trustedKubeConfig(raw, privateCluster, "token", { apiNetwork: "NETWORK_TYPE_PRIVATE", apiTunnelPort: 16443 });
    expect(result).toMatchObject({ clusters: [{ cluster: { server: "https://127.0.0.1:16443", "tls-server-name": "10.0.0.140", "certificate-authority-data": "Y2E=" } }] });
    expect(() => trustedKubeConfig(raw.replace("10.0.0.140", "169.254.169.254"), privateCluster, "token", { apiNetwork: "NETWORK_TYPE_PRIVATE", apiTunnelPort: 16443 })).toThrow();
  });

  it("reports the failed cloud operation without exposing its response body", async () => {
    const request = vi.fn(async (url: string) => {
      if (url.includes("iam.api.cloud.ru")) return Response.json({ access_token: "token" });
      if (url.includes("/operations/")) return Response.json({ error: { code: 13, message: "private-provider-detail" } });
      return Response.json({ clusters: [{ ...cluster, status: "OBJECT_STATUS_ERROR" }] });
    });
    const result = new ManagedKubernetes(config, request as typeof fetch)
      .waitReady(jobId, AbortSignal.timeout(1000), () => {}, "operation_3");
    await expect(result).rejects.toThrow("Операция operation_3, код 13");
    await expect(result).rejects.not.toThrow("private-provider-detail");
  });

  it("publishes only the entry service and isolates other pods from public ingress", () => {
    const service = { image: "node:22", environment: {}, dependsOn: [], dependencyConditions: {}, ports: [8080], volumes: [] };
    const rendered = renderKubernetesPlan({ services: { frontend: service, backend: service }, volumes: [] },
      { frontend: "registry/app@sha256:abc", backend: "registry/api@sha256:def" }, {}, {}, "owned", "frontend", 8080,
      { publicServiceType: "LoadBalancer", volumeGiB: 10 });
    const resources = rendered.resources as Record<string, any>[];
    const published = resources.filter(resource => resource.kind === "Service" && resource.spec.type === "LoadBalancer");
    expect(published).toHaveLength(1);
    expect(published[0]?.spec).toMatchObject({ selector: { "app.kubernetes.io/name": "frontend" }, ports: [{ port: 80, targetPort: 8080 }] });
    expect(published[0]?.spec.ports[0].nodePort).toBeUndefined();
    const isolation = resources.find(resource => resource.kind === "NetworkPolicy" && resource.metadata.name === "application-isolation");
    expect(JSON.stringify(isolation?.spec.ingress)).not.toContain("0.0.0.0/0");
    const entry = resources.find(resource => resource.kind === "NetworkPolicy" && resource.metadata.name === "public-entry");
    expect(entry?.spec.podSelector.matchLabels).toEqual({ "app.kubernetes.io/name": "frontend" });
  });
});
