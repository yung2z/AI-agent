import type { DeploymentEstimate } from "./cost.js";
export function monthlyBudget(value: unknown): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000) throw new Error("Укажите месячный бюджет от 1 до 1 000 000 рублей.");
  return amount;
}
export function assertUserBudget(estimate: DeploymentEstimate, rub?: number): void {
  if (rub === undefined) return;
  const budget = monthlyBudget(rub);
  if (estimate.scenarios.continuous.totalKopecks + estimate.oneTime.registryInitialPullKopecks > budget * 100) {
    throw new Error("Расчётная стоимость превышает ваш бюджет. Публикация остановлена; увеличьте бюджет или выберите меньшие ресурсы.");
  }
}
