import type { DeploymentEstimate } from "./cost.js";
import { z } from "zod";
export const UserBudgetSchema = z.strictObject({ amountRub: z.number().int().min(1).max(1_000_000), periodHours: z.number().int().min(1).max(8784) });
export type UserBudget = z.infer<typeof UserBudgetSchema>;
export function budgetPeriod(hours: number): string {
  const period = hours % 24 === 0 ? { unit: "day", value: hours / 24 } : { unit: "hour", value: hours };
  return new Intl.NumberFormat("ru", { style: "unit", unit: period.unit, unitDisplay: "long" }).format(period.value);
}
export function assertPeriodBudget(totalKopecks: number, budget?: UserBudget): void {
  if (budget && totalKopecks > UserBudgetSchema.parse(budget).amountRub * 100)
    throw new Error(`Смета за ${budgetPeriod(budget.periodHours)} превышает бюджет ${budget.amountRub} ₽. Уточните сумму, срок или конфигурацию.`);
}
export function monthlyBudget(value: unknown): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000) throw new Error("Укажите месячный бюджет от 1 до 1 000 000 рублей.");
  return amount;
}
export function assertUserBudget(estimate: DeploymentEstimate, rub?: number): void {
  assertPeriodBudget(estimate.scenarios.continuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks, estimate.budget);
  if (rub === undefined) return;
  const budget = monthlyBudget(rub);
  if (estimate.monthlyContinuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks > budget * 100) {
    throw new Error("Расчётная стоимость превышает ваш бюджет. Публикация остановлена; увеличьте бюджет или выберите меньшие ресурсы.");
  }
}
