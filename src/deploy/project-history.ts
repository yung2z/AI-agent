import { createHash } from "node:crypto";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProjectAnalysis } from "../railpack.js";
import { runtimeNames, type DeploymentSettings } from "./settings.js";
import type { DeploymentPlan } from "../domain/deployment-plan.js";
import type { DependencyEvidence } from "./application-plan.js";

export function projectIdentity(source: string): { projectKey: string; projectName: string } {
  const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(source);
  const identity = github ? `github:${github[1]!.toLowerCase()}/${github[2]!.replace(/\.git$/, "").toLowerCase()}` : `local:${process.platform === "win32" ? path.resolve(source).toLowerCase() : path.resolve(source)}`;
  return { projectKey: createHash("sha256").update(identity).digest("hex"), projectName: (github ? `${github[1]}/${github[2]}` : path.basename(path.resolve(source))).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 150) };
}
export async function recordEvent(directory: string, stage: string): Promise<void> {
  // Callers supply fixed agent labels, never arbitrary project output.
  if (!/^[a-z-]{1,60}$/.test(stage)) return;
  await appendFile(path.join(directory, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), stage }) + "\n", { mode: 0o600 });
}
export async function saveProjectSnapshot(directory: string, source: string, analysis: ProjectAnalysis, settings: DeploymentSettings, budget?: number, applicationPlan?: DeploymentPlan, dependencyEvidence?: DependencyEvidence): Promise<void> {
  const manifests = [], dependencies: { name: string; version: string; kind: string }[] = [];
  for (const name of ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt", "pyproject.toml", "uv.lock", "poetry.lock", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "composer.json", "composer.lock", "Gemfile", "Gemfile.lock", "pom.xml", "build.gradle"]) {
    try {
      const file = path.join(source, name); if ((await stat(file)).size > 4 * 1024 * 1024) continue;
      const contents = await readFile(file);
      manifests.push({ name, sha256: createHash("sha256").update(contents).digest("hex") });
      if (name === "package.json") {
        const manifest = JSON.parse(contents.toString("utf8"));
        for (const kind of ["dependencies", "devDependencies"]) for (const [key, value] of Object.entries(manifest[kind] ?? {}).slice(0, 500)) {
          if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]{1,150}$/.test(key)) continue;
          dependencies.push({ name: key, version: typeof value === "string" && /^(?:workspace:)?[~^<>=*0-9v.xX| -]{1,100}$/.test(value) ? value : "custom-reference", kind });
        }
      }
    } catch { /* Optional manifests do not determine support or disclose their raw contents. */ }
  }
  await writeFile(path.join(directory, "project.json"), JSON.stringify({ savedAt: new Date().toISOString(), analysis, applicationPlan: applicationPlan ?? null,
    dependencyEvidence: dependencyEvidence ?? null, manifests, declaredDependencies: dependencies,
    configuration: { kind: settings.kind, appDirectory: settings.appDirectory, staticDirectory: settings.staticDirectory,
      staticHosting: settings.staticHosting, port: settings.port, healthPath: settings.healthPath,
      profile: settings.profile, keepWarm: settings.keepWarm, purpose: settings.purpose, customStart: Boolean(settings.startCommand), customTests: Boolean(settings.testCommand),
      runtimeVariableNames: runtimeNames(settings), buildVariableNames: Object.keys(settings.buildEnv),
      runtimeVersionOverrides:settings.runtimeVersions, budget: settings.budget ?? null,
      ...(settings.database?{database:{mode:settings.database.mode,connectionVariable:settings.database.connectionVariable,hasMigrationCommand:Boolean(settings.database.migrationCommand)}}:{}) }, monthlyBudgetRub: budget ?? null,
  }, null, 2), { mode: 0o600 });
}
