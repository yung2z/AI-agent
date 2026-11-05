import { describe, expect, it } from "vitest";
import { preliminaryInfrastructure, summarizeRailpack } from "../src/railpack.js";

describe("Railpack analysis boundary", () => {
  it("extracts known facts without exposing logs, commands, environment values or unknown metadata", () => {
    const result = summarizeRailpack({
      success: true,
      railpackVersion: "0.43.0",
      detectedProviders: ["node", "secret-in-provider"],
      metadata: { nodePackageManager: "npm", nodeRuntime: "node", nodeIsSPA: "true", apiKey: "secret-value" },
      plan: { steps: [{ name: "install", commands: [{ cmd: "echo secret-value" }] }], deploy: { startCommand: "echo secret-value", variables: { API_KEY: "secret-value" } } },
      resolvedPackages: { node: { resolvedVersion: "22.1.0" }, password: { resolvedVersion: "secret-value" } },
      logs: [{ Msg: "secret-value" }],
    });
    expect(result.providers).toEqual(["node"]);
    expect(result.isStaticFrontend).toBe(true);
    expect(result.hasStartCommand).toBe(true);
    expect(result.buildSteps).toEqual(["install"]);
    expect(result.runtimeVersions).toEqual([{ name: "node", version: "22.1.0" }]);
    expect(JSON.stringify(result)).not.toContain("secret");
    const assessment = preliminaryInfrastructure({ ...result, detectedFrameworks: [], databaseHints: [], availableScripts: [] });
    expect(assessment.vm.need).toBe("optional");
    expect(assessment.objectStorage.need).toBe("optional");
    expect(assessment.vm.memoryGiB).toBeNull();
  });

  it("rejects unsuccessful Railpack output even when the process exits successfully", () => {
    expect(() => summarizeRailpack({ success: false, logs: [{ Msg: "secret-value" }] })).toThrow("не смог определить");
  });

  it("does not assume a generic Node app is static", () => {
    const result = summarizeRailpack({ success: true, detectedProviders: ["node"], metadata: {} });
    const assessment = preliminaryInfrastructure({ ...result, detectedFrameworks: [], databaseHints: [], availableScripts: [] });
    expect(assessment.objectStorage.need).toBe("unknown");
  });

  it("recommends a VM as one option for a detected backend dependency", () => {
    const result = summarizeRailpack({ success: true, detectedProviders: ["node"], metadata: {} });
    const assessment = preliminaryInfrastructure({ ...result, detectedFrameworks: ["express"], databaseHints: [], availableScripts: [] });
    expect(assessment.vm.need).toBe("recommended");
    expect(assessment.vm.cpuCores).toBeNull();
    expect(assessment.objectStorage.need).toBe("unknown");
  });
});
