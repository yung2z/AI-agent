import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const directory = path.resolve(".deploy-agent", "benchmarks");
const files = await readdir(directory).catch(error => {
  if (error.code === "ENOENT") return [];
  throw error;
});
const groups = new Map();
for (const filename of files.filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
  const run = JSON.parse(await readFile(path.join(directory, filename), "utf8"));
  if (!["agent", "manual"].includes(run.mode)) continue;
  const key = `${run.scenario} / ${run.cache}`;
  const group = groups.get(key) ?? { agent: [], manual: [] };
  group[run.mode].push(run);
  groups.set(key, group);
}

function average(values) {
  const numbers = values.filter(Number.isFinite);
  return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
}

function display(value) {
  return value === null ? "—" : Math.round(value * 100) / 100;
}

const rows = [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([scenario, group]) => {
  const manual = group.manual.filter(run => run.exitCode === 0);
  const agent = group.agent.filter(run => run.exitCode === 0 && run.usageRuns.length === 1 &&
    run.usageRuns[0].status === "deployed");
  const completeUsage = agent.map(run => run.usageRuns[0]).filter(entry => entry.requests === entry.measuredRequests);
  const agentSeconds = average(agent.map(run => run.elapsedSeconds));
  const manualSeconds = average(manual.map(run => run.elapsedSeconds));
  const saved = manualSeconds === null || agentSeconds === null ? null : manualSeconds - agentSeconds;
  return {
    "Сценарий": scenario,
    "Запуски агент / вручную": `${agent.length}/${group.agent.length} / ${manual.length}/${group.manual.length}`,
    "Агент, с": display(agentSeconds),
    "Вручную, с": display(manualSeconds),
    "Экономия, с": display(saved),
    "Токены агента": display(average(completeUsage.map(entry => entry.totalTokens))),
    "Замеры токенов": completeUsage.length,
    "CPU агента, ядро·с": display(average(agent.map(run => run.host.cpu.busyCoreSeconds))),
    "CPU вручную, ядро·с": display(average(manual.map(run => run.host.cpu.busyCoreSeconds))),
    "Пик RAM агента, МиБ": display(average(agent.map(run => run.host.peakMemoryUsedBytes / 1048576))),
    "Пик RAM вручную, МиБ": display(average(manual.map(run => run.host.peakMemoryUsedBytes / 1048576))),
  };
});
if (rows.length) console.table(rows);
else console.log("Сохранённых замеров пока нет.");
