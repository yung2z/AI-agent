import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [mode, scenario, cache, ...extra] = process.argv.slice(2);
if (process.platform !== "win32" || !["agent", "manual"].includes(mode) ||
    !/^[a-z0-9-]{1,60}$/.test(scenario ?? "") || !["cold", "warm"].includes(cache) || extra.length) {
  console.error("Usage on Windows: npm run benchmark -- <agent|manual> <scenario-name> <cold|warm>");
  process.exit(2);
}

const id = randomUUID();
const workspace = path.resolve(".deploy-agent");
const directory = path.join(workspace, "benchmarks");
await mkdir(directory, { recursive: true, mode: 0o700 });

function snapshot() {
  const processors = cpus();
  return {
    cpuCount: processors.length,
    busyMs: processors.reduce((sum, { times }) => sum + times.user + times.sys, 0),
    idleMs: processors.reduce((sum, { times }) => sum + times.idle, 0),
    usedBytes: totalmem() - freemem(),
  };
}

function cpuBetween(from, to) {
  const busy = to.busyMs - from.busyMs;
  const idle = to.idleMs - from.idleMs;
  return {
    busyCoreSeconds: busy >= 0 ? busy / 1000 : null,
    busyPercent: busy >= 0 && idle >= 0 && busy + idle > 0 ? 100 * busy / (busy + idle) : null,
  };
}

async function readUsage() {
  const usage = path.join(workspace, "llm-usage");
  const files = await readdir(usage).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const matches = [];
  for (const file of files) {
    if (!/^[0-9a-f-]{36}\.json$/.test(file)) continue;
    const entry = JSON.parse(await readFile(path.join(usage, file), "utf8"));
    if (entry.benchmarkId === id) matches.push({
      ...entry,
      stages: await readStages(entry.jobId, Date.parse(entry.finishedAt)),
    });
  }
  return matches;
}

async function readStages(jobId, finishedAt) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(jobId ?? "")) return [];
  const filename = path.join(workspace, "jobs", jobId, "events.jsonl");
  const journal = await readFile(filename, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const events = [];
  for (const line of journal.split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    const at = Date.parse(entry.at);
    if (/^[a-z-]{1,60}$/.test(entry.stage) && at >= Date.parse(startedAt) && at <= finishedAt) {
      events.push({ stage: entry.stage, at });
    }
  }
  return events.map(({ stage, at }, index) => ({
    stage,
    startedAt: new Date(at).toISOString(),
    secondsUntilNextEvent: index + 1 < events.length ? (events[index + 1].at - at) / 1000 : null,
  }));
}

console.error("Measuring idle host for 5 seconds. Keep other workloads steady.");
const idleStart = snapshot();
await delay(5000);
const miniflux = mode === "agent" && scenario === "miniflux";
const fullstack = mode === "agent" && scenario === "fullstack";
console.error(miniflux || fullstack ? "Complete the interactive deployment." : mode === "agent"
  ? "Deploy one project, then type q immediately after verification."
  : "Run the manual deployment in CMD. Verify the endpoint, then use exit /b 0 (or exit /b 1 on failure).");
const start = snapshot();
const startedAt = new Date().toISOString();
const startTime = performance.now();
let peakUsedBytes = start.usedBytes;
let peakBusyPercent = null;
let previous = start;
function sample() {
  const current = snapshot();
  peakUsedBytes = Math.max(peakUsedBytes, current.usedBytes);
  const percent = cpuBetween(previous, current).busyPercent;
  if (percent !== null) peakBusyPercent = Math.max(peakBusyPercent ?? 0, percent);
  previous = current;
}
const sampler = setInterval(sample, 1000);
const command = process.env.ComSpec || "cmd.exe";
let exitCode = null;
let terminationSignal = null;
let launchError = null;
try {
  const agentCommand = miniflux
    ? "npm run dev -- deploy --compose-file contrib/docker-compose/basic.yml"
    : fullstack ? 'npm run dev -- deploy --start-command "node src/server/index.js"' : "npm run dev";
  const args = mode === "agent" ? ["/d", "/s", "/c", `"${agentCommand}"`] : ["/d"];
  const child = spawn(command, args, {
    stdio: "inherit",
    windowsVerbatimArguments: true,
    env: { ...process.env, DEPLOY_AGENT_EXECUTOR: "local", DEPLOY_AGENT_BENCHMARK_ID: id },
  });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  exitCode = result.code;
  terminationSignal = result.signal;
} catch (error) {
  launchError = error.code ?? "UNKNOWN";
} finally {
  clearInterval(sampler);
}
const elapsedSeconds = (performance.now() - startTime) / 1000;
sample();
const usageRuns = mode === "agent" ? await readUsage() : [];
const report = {
  id, mode, scenario, cache, startedAt, elapsedSeconds, exitCode, terminationSignal, launchError,
  host: {
    logicalProcessors: start.cpuCount, totalMemoryBytes: totalmem(),
    idleCpu: cpuBetween(idleStart, start),
    cpu: cpuBetween(start, previous), peakSampleCpuPercent: peakBusyPercent,
    memoryUsedAtStartBytes: start.usedBytes, peakMemoryUsedBytes: peakUsedBytes,
    peakMemoryIncreaseBytes: peakUsedBytes - start.usedBytes,
  },
  usageRuns,
};
const filename = path.join(directory, `${id}.json`);
await writeFile(filename, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
console.error(`Benchmark saved to ${filename}`);
process.exitCode = exitCode ?? 1;
