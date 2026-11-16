import { readFile } from "node:fs/promises";
import { loadJobs } from "../deploy/jobs.js";
import { table, rubles } from "./table.js";
export async function printHistory(filter?: string, json = false): Promise<void> {
  const label = (job: Awaited<ReturnType<typeof loadJobs>>[number]["job"]) => job.projectName ?? (/^github:([^@]+)@/.exec(job.sourceIdentity ?? "")?.[1]) ?? "Локальный проект";
  const all = (await loadJobs()).filter(({ job }) => !filter || job.projectKey === filter || job.id === filter || label(job) === filter || /^[a-f0-9-]{8,36}$/.test(filter) && job.id.startsWith(filter)).sort((a, b) => b.job.createdAt - a.job.createdAt);
  const jobs = filter || json ? all : all.slice(0, 10);
  const states: Record<string, string> = { completed: "Завершено", built: "Сборка проверена", failed: "Ошибка", cancelled: "Отменено", "cleanup-required": "Нужна очистка" };
  if (json) { console.log(JSON.stringify(jobs.map(({ job }) => job), null, 2)); return; }
  if (!jobs.length) { console.log("Сохранённых деплоев не найдено."); return; }
  console.log(table(["Проект", "Деплой", "Дата", "Результат", "Расчёт / месяц"], jobs.map(({ job }) => [label(job).slice(0, 32), job.id.slice(0, 8), new Date(job.createdAt).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }), job.replacedBy ? "Предыдущая версия" : job.status === "completed" && job.deployed ? "Работает" : states[job.status] ?? "В процессе", job.monthlyInfrastructureKopecks === undefined ? "—" : rubles(job.monthlyInfrastructureKopecks)])));
  if (!filter) { console.log(`\nПоследние ${jobs.length} из ${all.length} деплоев. Подробнее: npm run dev -- history <проект или ID деплоя>`); return; }
  for (const { job, directory } of jobs) {
    console.log(`\n${label(job)} · ${job.id}`);
    if (job.url && job.deployed) console.log(`Сайт: ${job.url}`);
    if (job.error) console.log(`Причина: ${job.error}`);
    console.log(`Журналы и настройки: ${directory}`);
    const intent = await readFile(`${directory}/deployment-intent.json`, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (intent) {
      const saved = JSON.parse(intent) as { conversationId?: string };
      if (saved.conversationId) console.log(`Диалог: npm run dev -- conversation ${saved.conversationId}`);
    }
    if (jobs.length === 1 && ["local-compose", "local-kubernetes"].includes(job.deploymentTarget ?? "")) {
      const contents = await readFile(`${directory}/application.json`, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (contents) {
        const plan = JSON.parse(contents) as {
          components: { name: string; dependencies: string[]; build?: { context: string } | null }[];
        };
        console.log(table(["Сервис", "Зависимости", "Сборка"], plan.components.map((component) => [component.name,
          component.dependencies.join(", ") || "—", component.build?.context ?? "Готовый образ"])));
      }
    }
    if (jobs.length === 1) {
      const artifacts = await readFile(`${directory}/ci-artifacts.json`, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (artifacts) {
        const result = JSON.parse(artifacts) as { artifactDirectory: string; files: { name: string; bytes: number; sha256: string }[] };
        console.log(`\nКаталог готовой сборки — ${result.artifactDirectory}`);
        console.log(table(["Файл", "Байт", "SHA-256"], result.files.slice(0, 30).map(file => [file.name, String(file.bytes), file.sha256])));
      }
      try { const snapshot = JSON.parse(await readFile(`${directory}/project.json`, "utf8"));
        console.log(table(["Параметр", "Значение"], [["Стек", snapshot.analysis.providers.join(", ")], ["Манифесты", snapshot.manifests.map((x: { name: string }) => x.name).join(", ")], ["Заявленные зависимости", String(snapshot.declaredDependencies.length)]]));
      } catch { /* Legacy jobs may not contain a project snapshot. */ }
    }
  }
}
