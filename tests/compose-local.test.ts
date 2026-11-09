import { describe, expect, it } from "vitest";
import { renderLocalCompose, resolveServiceEnvironment } from "../src/deploy/compose-local.js";
import type { ComposeApplicationPlan } from "../src/deploy/compose-plan.js";

const jobId = "d4dd87cf-0343-4939-8b5d-6b0cbda57b93";
function appPlan(): ComposeApplicationPlan {
  return {
    services: {
      web: { image: "nginx:1", environment: { TOKEN: "${TOKEN}", COST: "price $5", LITERAL: "$(touch /host-marker)" }, dependsOn: ["db"], dependencyConditions: { db: "service_healthy" }, ports: [8080], volumes: [], healthcheck: { test: ["CMD", "nginx", "-t"] } },
      db: { image: "postgres:16", environment: {}, dependsOn: [], dependencyConditions: {}, ports: [], volumes: [{ name: "data", target: "/var/lib/postgresql/data", readOnly: false }], healthcheck: { test: ["CMD", "pg_isready"], retries: 3 } },
      worker: { image: "worker:1", command: ["sh", "-c", "touch /tmp/marker"], entrypoint: ["/bin/sh"], workingDir: "/app", environment: {}, dependsOn: [], dependencyConditions: {}, ports: [], volumes: [], healthcheck: { test: ["CMD", "true"] } },
    }, volumes: ["data"],
  };
}

describe("local Compose environment and rendering", () => {
  it("keeps custom container DNS aliases inside the job-owned network", () => {
    const plan = appPlan(); plan.services.db!.aliases = ["postgres"];
    const rendered = renderLocalCompose(plan, { web: "sha256:web", db: "sha256:db", worker: "sha256:worker" }, {}, jobId, "web", 8080);
    expect((rendered.services as Record<string, Record<string, unknown>>).db?.networks).toEqual({ application: { aliases: ["postgres"] } });
  });
  it("mounts controller-generated account files read-only through file-backed configs", () => {
    const result = renderLocalCompose(appPlan(), { web: "sha256:web", db: "sha256:db", worker: "sha256:worker" },
      { web: {}, db: {}, worker: {} }, jobId, "web", 8080, {}, { web: { passwd: "private account data", group: "groups" } });
    expect(result.configs).toEqual({ "web-passwd": { file: "./identity-web-passwd" }, "web-group": { file: "./identity-web-group" } });
    expect(JSON.stringify(result)).not.toContain("private account data");
    expect((result.services as Record<string, Record<string, unknown>>).web?.configs).toEqual([
      { source: "web-passwd", target: "/etc/passwd" }, { source: "web-group", target: "/etc/group" },
    ]);
  });
  it("resolves values only from explicit service overrides and defaults", () => {
    const plan = appPlan();
    const previous = process.env.TOKEN;
    process.env.TOKEN = "host-value-must-not-leak";
    try { expect(() => resolveServiceEnvironment(plan)).toThrow(/задайте TOKEN/); }
    finally { if (previous === undefined) delete process.env.TOKEN; else process.env.TOKEN = previous; }
    const result = resolveServiceEnvironment(plan, { web: { TOKEN: "explicit-value", COST: "price $5", LITERAL: "$(touch /host-marker)" } });
    expect(result.web?.TOKEN).toBe("explicit-value");
    expect(result.web?.COST).toBe("price $5");
    expect(result.web?.LITERAL).toBe("$(touch /host-marker)");
    plan.services.web!.environment.TOKEN = "${TOKEN:-local-token}";
    expect(resolveServiceEnvironment(plan, { web: { COST: "literal $5", LITERAL: "x" } }).web?.TOKEN).toBe("local-token");
  });

  it("rejects missing references, unsupported substitutions, and unknown service overrides", () => {
    const plan = appPlan();
    expect(() => resolveServiceEnvironment(plan)).toThrow();
    expect(() => resolveServiceEnvironment(plan, { web: { TOKEN: "x" }, ghost: { X: "y" } })).toThrow(/Неизвестный сервис/);
    plan.services.web!.environment.TOKEN = "$TOKEN";
    expect(() => resolveServiceEnvironment(plan, { web: { TOKEN: "x", COST: "literal $5", LITERAL: "x" } })).not.toThrow();
    expect(() => resolveServiceEnvironment(plan)).toThrow(/Неподдерживаемая подстановка/);
  });

  it("keeps commands inside their container service and emits literal dollars for Compose", () => {
    const plan = appPlan();
    const environments = resolveServiceEnvironment(plan, { web: { TOKEN: "explicit", COST: "price $5", LITERAL: "$(touch /host-marker)" } });
    const rendered = renderLocalCompose(plan, { web: "sha256:web", db: "sha256:db", worker: "sha256:worker" }, environments, jobId, "web", 8080);
    const services = rendered.services as Record<string, Record<string, unknown>>;
    expect(services.worker?.command).toEqual(["sh", "-c", "touch /tmp/marker"]);
    expect(services.web?.command).toBeUndefined();
    expect(services.web?.environment).toMatchObject({ COST: "price $$5", LITERAL: "$$(touch /host-marker)" });
    expect((services.db?.environment as Record<string, string>)?.LITERAL).toBeUndefined();
  });

  it("publishes only one loopback port and uses a labeled internal network", () => {
    const rendered = renderLocalCompose(appPlan(), { web: "sha256:web", db: "sha256:db", worker: "sha256:worker" }, { web: {}, db: {}, worker: {} }, jobId, "web", 8080);
    const services = rendered.services as Record<string, Record<string, unknown>>;
    expect(services.web?.ports).toBeUndefined();
    expect(services.db?.ports).toBeUndefined();
    expect(services.worker?.ports).toBeUndefined();
    expect(services["agent-gateway"]?.ports).toEqual([{ target: 8080, published: "0", host_ip: "127.0.0.1", protocol: "tcp" }]);
    expect(services["agent-gateway"]?.environment).toBeUndefined();
    expect(services["agent-gateway"]?.networks).toEqual(["application", "ingress"]);
    expect(rendered.networks).toMatchObject({ application: { internal: true, labels: { "deploy-agent.compose-job": jobId } }, ingress: { labels: { "deploy-agent.compose-job": jobId } } });
  });

  it("applies resource limits, drops capabilities, retains volume mode and health dependencies", () => {
    const rendered = renderLocalCompose(appPlan(), { web: "sha256:web", db: "sha256:db", worker: "sha256:worker" }, { web: {}, db: {}, worker: {} }, jobId, "web", 8080);
    const services = rendered.services as Record<string, Record<string, unknown>>;
    for (const service of [services.web!, services.db!, services.worker!]) {
      expect(service).toMatchObject({ read_only: true, cap_drop: ["ALL"], cpus: 0.5, mem_limit: "512m", memswap_limit: "512m", pids_limit: 128 });
      expect(service.tmpfs).toContain("/var/cache/nginx:rw,nosuid,nodev,size=67108864,mode=1777");
    }
    expect(services["agent-gateway"]).toMatchObject({ cap_drop: ["ALL"], cpus: 0.2, mem_limit: "128m" });
    expect(services.web?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(services.web?.healthcheck).toMatchObject({ test: ["CMD", "nginx", "-t"] });
    expect(services.db?.volumes).toEqual([{ type: "volume", source: "data", target: "/var/lib/postgresql/data", read_only: false }]);
  });
});
