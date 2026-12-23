import { readFile } from "node:fs/promises";
import { config } from "dotenv";
import { z } from "zod";
import { budgetPeriod } from "../deploy/user-budget.js";
import { rubles } from "./table.js";

const snapshot = z.object({
  projectId: z.uuid(),
  checkedAt: z.iso.datetime({ offset: true }),
  availableKopecks: z.number().int().nonnegative(),
});
const maxAge = 15 * 60_000;

export function parseAvailableRub(value: string): number | undefined {
  const match = /^(\d{1,12}|\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,3})(?:[.,](\d{1,2}))?\s*₽?$/u.exec(value.trim());
  if (!match) return undefined;
  return Number(match[1]!.replace(/\s/g, "")) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

async function readSnapshot(file: string) {
  const data = await readFile(file, "utf8").then(raw => snapshot.parse(JSON.parse(raw))).catch(() => {
    throw new Error("Не удалось прочитать остаток. Проверьте файл CLOUDRU_FUNDS_FILE.");
  });
  const age = Date.now() - Date.parse(data.checkedAt);
  if (data.projectId !== process.env.CLOUDRU_PROJECT_ID?.trim() || age < 0 || age > maxAge) {
    throw new Error("Нужен остаток для текущего проекта Cloud.ru за последние 15 минут. Обновите CLOUDRU_FUNDS_FILE.");
  }
  return data.availableKopecks;
}

export async function cloudFunds(availableRub?: string) {
  config({ quiet: true });
  const file = availableRub === undefined ? process.env.CLOUDRU_FUNDS_FILE?.trim() : undefined;
  const initial = file ? await readSnapshot(file) : availableRub === undefined ? undefined : parseAvailableRub(availableRub);
  if (availableRub !== undefined && initial === undefined) throw new Error("Укажите сумму в рублях, например --available-rub 250.50.");
  if (initial === 0) throw new Error("Доступно 0 ₽. Пополните баланс Cloud.ru перед запуском.");

  return async (required: number, hours: number) => {
    if (!Number.isSafeInteger(required) || required < 0) throw new Error("Не удалось проверить сумму сметы.");
    const available = file ? await readSnapshot(file) : initial;
    const estimate = `На ${budgetPeriod(hours)} с разовыми расходами потребуется около ${rubles(required)}.`;
    if (available === undefined) {
      console.error(`${estimate} Баланс Cloud.ru неизвестен. При необходимости пополните счёт, чтобы приложение продолжало работать.`);
      return;
    }
    const source = file ? "файла" : "пользователя";
    const summary = `${estimate} По данным ${source} доступно ${rubles(available)}.`;
    if (available === 0) throw new Error(`${summary} Пополните баланс Cloud.ru перед запуском.`);
    console.error(available < required
      ? `${summary} На весь срок не хватает ${rubles(required - available)}. Пополните счёт до исчерпания средств.`
      : `${summary} По оценке средств хватит на выбранный срок.`);
  };
}
