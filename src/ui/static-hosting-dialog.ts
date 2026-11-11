import { isCancel, select, text } from "@clack/prompts";
import { fetchInfrastructureTariff, INFRASTRUCTURE_PRICE_SOURCES } from "../cloudru/infrastructure-pricing.js";
import { fetchPriceCatalog } from "../cloudru/pricing.js";
import { estimateDeployment } from "../deploy/cost.js";
import { estimateStaticSite } from "../deploy/static-cost.js";
import type { DeploymentSettings } from "../deploy/settings.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { rubles, table } from "./table.js";
import { z } from "zod";
import { budgetPeriod } from "../deploy/user-budget.js";

export async function chooseStaticHosting(settings: DeploymentSettings, signal: AbortSignal): Promise<void> {
  const options = { output: process.stderr, signal };
  let usageCompared = false;
  for (;;) {
    const choice = await select<"s3" | "container" | "compare">({ ...options, message: "Где разместить статический сайт?", initialValue: "s3",
      options: [{ value: "s3", label: "S3 — хранение и раздача файлов, рекомендуем для статики" },
        { value: "container", label: "Container Apps — веб-сервер в контейнере" },
        { value: "compare", label: "Объяснить разницу и сравнить стоимость" }] });
    if (isCancel(choice)) throw new DeploymentCancelledError("Выбор размещения отменён.");
    if (choice === "container" || (choice === "s3" && usageCompared)) { settings.staticHosting = choice; return; }
    if (choice === "compare") console.error("S3 раздаёт HTML, JS, CSS и изображения. Container Apps запускает сервер и подходит также для серверной логики. Стоимость S3 зависит от объёма файлов, запросов и трафика, стоимость контейнера — от времени работы и CPU/RAM.");
    const traffic = await text({ ...options, message: "Ожидаемый исходящий трафик за месяц, ГБ", defaultValue: String(settings.staticTrafficGb),
      validate: value => /^\d+(?:[.,]\d{1,3})?$/.test(value ?? "") && Number(value?.replace(",", ".")) >= 0.001 && Number(value?.replace(",", ".")) <= 100000 ? undefined : "От 0,001 до 100000 ГБ, например 0,1 или 10." });
    if (isCancel(traffic)) throw new DeploymentCancelledError("Сравнение отменено.");
    settings.staticTrafficGb = Number(traffic.replace(",", "."));
    const requests = await text({ ...options, message: "Ожидаемое число запросов файлов за месяц", defaultValue: String(settings.staticRequests),
      validate: value => /^\d+$/.test(value ?? "") && Number(value) >= 1 && Number(value) <= 1000000000 ? undefined : "Целое число от 1 до 1000000000." });
    if (isCancel(requests)) throw new DeploymentCancelledError("Сравнение отменено.");
    settings.staticRequests = Number(requests);
    if (choice === "s3") { settings.staticHosting = "s3"; return; }
    const [storage, containers] = await Promise.all([
      fetchInfrastructureTariff(INFRASTRUCTURE_PRICE_SOURCES.objectStorage, signal), fetchPriceCatalog(signal),
    ]);
    const storageClass = z.enum(["SINGLE", "STANDARD"]).parse(process.env.CLOUDRU_S3_STORAGE_CLASS ?? "SINGLE");
    const s3 = estimateStaticSite(storage, 100 * 1024 * 1024, 100, settings.staticTrafficGb, settings.staticRequests, storageClass, undefined, settings.budget?.periodHours);
    const container = estimateDeployment(settings, containers, 100 * 1024 * 1024);
    console.error(table(["Размещение", `Оценка на ${budgetPeriod(container.periodHours)}`], [
      ["S3", rubles(s3.periodKopecks)], ["Container Apps, круглосуточно", rubles(container.scenarios.continuous.totalKopecks)],
    ]));
    console.error(`Для сравнения приняты сайт 100 МиБ, 100 файлов, ${settings.staticRequests} GET-запросов и ${settings.staticTrafficGb} ГБ трафика. После сборки S3 пересчитается по фактическим файлам. Бонусы не вычитаются, внешние расходы отдельно.`);
    usageCompared = true;
  }
}
