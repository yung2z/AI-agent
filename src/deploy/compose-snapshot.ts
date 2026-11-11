import { z } from "zod";
import path from "node:path";
import type { ComposeApplicationPlan } from "./compose-plan.js";
import { readPrivateRecord, writePrivateRecord } from "../security/private-record.js";
import { ComponentProfile } from "./component-resources.js";

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const variables = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192));
const command = z.union([z.string().max(4096), z.array(z.string().max(4096)).max(100)]);
const Service = z.strictObject({
  resourceProfile: ComponentProfile.optional(),
  kind: z.literal("worker").optional(),
  initialization: z.array(z.string().max(4096)).max(32).optional(),
  imageCommand: z.array(z.string().max(4096)).max(64).optional(),
  imageEntrypoint: z.array(z.string().max(4096)).max(64).optional(),
  egressHosts: z.array(z.string().max(253)).max(12).optional(),
  egressDestinations: z.array(z.ipv4()).max(12).optional(),
  image: z.string().max(1000).optional(),
  build: z.strictObject({ context: z.string().max(1000), dockerfile: z.string().max(1000).optional() }).optional(),
  command: command.optional(), entrypoint: command.optional(), workingDir: z.string().max(1000).optional(),
  aliases: z.array(z.string().max(100)).max(20).optional(), environment: variables,
  dependsOn: z.array(name).max(12), ports: z.array(z.number().int().min(1).max(65535)).max(100),
  volumes: z.array(z.strictObject({ name, target: z.string().max(1000), readOnly: z.boolean().optional() })).max(24),
  dependencyConditions: z.record(name, z.enum(["service_started", "service_healthy"])),
  healthcheck: z.strictObject({ test: command, interval: z.string().optional(), timeout: z.string().optional(),
    retries: z.number().int().optional(), start_period: z.string().optional() }).optional(),
});

export const ComposeSnapshotSchema = z.strictObject({
  version: z.literal(1), source: z.string().max(4096), composeFile: z.string().max(1000).optional(),
  cacheVersion: z.literal(2).optional(),
  target: z.enum(["local-compose", "local-kubernetes", "managed-kubernetes"]),
  entryService: name, entryPort: z.number().int().min(1).max(65535), healthPath: z.string().max(200),
  plan: z.strictObject({ services: z.record(name, Service), volumes: z.array(name).max(24) }),
  images: z.record(name, z.string().max(1000)), users: z.record(name, z.string().max(100)),
  environments: z.record(name, variables), overrides: z.record(name, variables),
});
export type ComposeSnapshot = Omit<z.infer<typeof ComposeSnapshotSchema>, "plan"> & { plan: ComposeApplicationPlan };

export async function saveComposeSnapshot(directory: string, snapshot: ComposeSnapshot): Promise<void> {
  const record = ComposeSnapshotSchema.parse(snapshot);
  record.source = record.source.startsWith("https://") ? record.source : path.resolve(record.source);
  await writePrivateRecord(directory, "compose", { ...record, cacheVersion: 2 });
}

export async function loadComposeSnapshot(directory: string): Promise<ComposeSnapshot | undefined> {
  try { return ComposeSnapshotSchema.parse(await readPrivateRecord(directory, "compose")) as ComposeSnapshot; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

