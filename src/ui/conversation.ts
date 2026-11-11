import { confirm, isCancel, text } from "@clack/prompts";
import { createLlmClient } from "../llm/client.js";
import { loadLlmConfig } from "../config.js";
import { conversationAnswer } from "../deploy/conversation.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { open } from "node:fs/promises";
import path from "node:path";
import { UserBudgetSchema, budgetPeriod, type UserBudget } from "../deploy/user-budget.js";

export async function budgetText(value: string): Promise<string> {
  if (!value.startsWith("@")) return conversationAnswer(value, 8000);
  const filename = value.slice(1).trim().replace(/^"(.*)"$/, "$1");
  if (![".txt", ".md", ".json"].includes(path.extname(filename).toLowerCase())) throw new Error("Смета должна быть текстовым файлом TXT, MD или JSON.");
  const file = await open(filename, "r");
  try {
    if (!(await file.stat()).isFile() || (await file.stat()).size > 16000) throw new Error("Файл сметы должен быть не больше 16 КиБ.");
    return conversationAnswer(await file.readFile("utf8"), 8000);
  } finally { await file.close(); }
}

export async function resolveDeploymentBudget(options: {
  budget?: string; budgetDays?: string; budgetFile?: string; llm?: boolean; buildOnly?: boolean;
}, interactive: boolean, saved?: unknown): Promise<UserBudget | undefined> {
  if (options.budget && options.budgetFile) throw new Error("Укажите бюджет текстом или файл сметы.");
  if (options.budgetDays !== undefined) {
    if (!options.budget || !/^\d+$/.test(options.budget) || !/^\d+$/.test(options.budgetDays)) throw new Error("Для --budget-days задайте сумму и число дней цифрами.");
    return UserBudgetSchema.parse({ amountRub: Number(options.budget), periodHours: Number(options.budgetDays) * 24 });
  }
  if (options.budget === undefined && !options.budgetFile && saved) return UserBudgetSchema.parse(saved);
  if (options.budget !== undefined || options.budgetFile || interactive && !options.buildOnly)
    return askDeploymentBudget({ ...(options.budgetFile ? { initial: `@${options.budgetFile}` } : options.budget ? { initial: options.budget } : {}), llm: options.llm !== false, interactive });
  return undefined;
}

export async function askDeploymentBudget(options: { initial?: string; llm?: boolean; signal?: AbortSignal; interactive?: boolean } = {}): Promise<UserBudget> {
  let pending = options.initial;
  let rememberedAmount: number | undefined;
  let rememberedHours: number | undefined;
  for (;;) {
    const raw = pending ?? answer(await text({ message: "Сколько готовы потратить и на какой срок?",
      placeholder: "Например 1500 ₽ на 17 дней, 2000 в месяц или @путь-к-смете.txt", output: process.stderr,
      ...(options.signal ? { signal: options.signal } : {}),
      validate: value => value?.trim() ? undefined : "Укажите сумму и срок. Например 1500 ₽ на 17 дней." }));
    pending = undefined;
    try {
      const value = await budgetText(raw.trim());
      if (/^-\d+(?:[.,]\d+)?$/.test(value)) throw new Error("Бюджет должен быть положительным. Укажите сумму от 1 ₽.");
      let budget: UserBudget;
      if (/^\d+$/.test(value)) budget = UserBudgetSchema.parse({ amountRub: Number(value), periodHours: rememberedHours ?? 744 });
      else {
        if (options.llm === false) throw new Error("Для текстового бюджета нужна модель. Можно задать сумму цифрами за месяц.");
        console.error("Разбираем сумму и срок…");
        const interpreted = await createLlmClient(loadLlmConfig()).interpretBudget(value, { amountRub: rememberedAmount, periodHours: rememberedHours });
        options.signal?.throwIfAborted();
        const multiplier = { hour: 1, day: 24, week: 168, month: 744 };
        if (interpreted.amountRub !== null) rememberedAmount = interpreted.amountRub;
        if (interpreted.period !== null) rememberedHours = interpreted.period.count * multiplier[interpreted.period.unit];
        if (interpreted.clarification) {
          if (options.interactive === false) throw new Error(interpreted.clarification);
          console.error(interpreted.clarification); continue;
        }
        if (rememberedAmount === undefined || rememberedHours === undefined) {
          const question = rememberedAmount === undefined ? "Какой общий лимит в рублях выделить на этот срок?" : "На какой срок выделена эта сумма?";
          if (options.interactive === false) throw new Error(question);
          console.error(question);
          continue;
        }
        budget = UserBudgetSchema.parse({ amountRub: rememberedAmount, periodHours: rememberedHours });
      }
      if (options.interactive === false) return budget;
      if (answer(await confirm({ message: `Общий бюджет ${budget.amountRub} ₽ на ${budgetPeriod(budget.periodHours)}. Верно?`, initialValue: true,
        output: process.stderr, ...(options.signal ? { signal: options.signal } : {}) }))) return budget;
    } catch (error) {
      if (error instanceof DeploymentCancelledError) throw error;
      options.signal?.throwIfAborted();
      if (options.interactive === false) throw error;
      console.error(error instanceof Error && !error.name.startsWith("Zod") ? error.message : "Укажите сумму от 1 до 1 000 000 ₽ и срок до года.");
    }
  }
}

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DeploymentCancelledError("Ввод отменён.");
  return value as Exclude<T, symbol>;
}

export async function askDeploymentNumber(options: {
  field: "budget" | "rps"; message: string; placeholder: string;
  defaultValue?: string; optional?: boolean; llm?: boolean; signal?: AbortSignal;
}): Promise<number | null> {
  const { field, optional, llm, ...prompt } = options;
  for (;;) {
    const raw = answer(await text({ ...prompt, output: process.stderr,
      validate: value => {
        if (!value?.trim() && optional) return;
        if (!value?.trim() && options.defaultValue) return;
        try { conversationAnswer(value ?? ""); } catch (error) { return error instanceof Error ? error.message : "Уточните ответ."; }
      } }));
    const value = raw.trim() || options.defaultValue || "";
    if (!value && optional) return null;
    const minimum = field === "budget" ? 1 : 0;
    if (/^\d+$/.test(value)) {
      const number = Number(value);
      if (Number.isSafeInteger(number) && number >= minimum && number <= 1_000_000) return number;
      console.error(`Укажите число от ${minimum} до 1 000 000.`);
      continue;
    }
    if (llm === false) { console.error("Введите значение цифрами. Понимание текста доступно при подключённой модели."); continue; }
    try {
      const interpreted = await createLlmClient(loadLlmConfig()).interpretNumberAnswer(field, value);
      options.signal?.throwIfAborted();
      if (interpreted.clarification || interpreted.value === null) { console.error(interpreted.clarification ?? interpreted.explanation); continue; }
      if (interpreted.value < minimum) { console.error(`Нужно значение от ${minimum} до 1 000 000.`); continue; }
      const unit = field === "budget" ? "₽ в месяц" : "запросов в секунду";
      if (answer(await confirm({ message: `Понял как ${interpreted.value} ${unit}. Верно?`, initialValue: true, output: process.stderr,
        ...(options.signal ? { signal: options.signal } : {}) }))) return interpreted.value;
    } catch (error) {
      if (error instanceof DeploymentCancelledError) throw error;
      options.signal?.throwIfAborted();
      console.error("Не удалось разобрать ответ. Уточните его или введите число цифрами.");
    }
  }
}

export async function askDeploymentPreferences(message: string, signal: AbortSignal) {
  for (;;) {
    const raw = answer(await text({ message, placeholder: "Например, демо для двадцати человек, задержка после простоя допустима",
      output: process.stderr, signal,
      validate: value => { try { conversationAnswer(value ?? ""); } catch (error) { return error instanceof Error ? error.message : "Уточните ответ."; } } }));
    try {
      const interpreted = await createLlmClient(loadLlmConfig()).interpretDeploymentPreferences(raw);
      signal.throwIfAborted();
      console.error(interpreted.explanation);
      if (interpreted.clarification) { message = interpreted.clarification; continue; }
      if (interpreted.purpose === null && interpreted.keepWarm === null && interpreted.expectedRps === null) {
        message = "Уточните цель запуска или допустимость задержки после простоя";
        continue;
      }
      return interpreted;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DeploymentCancelledError) throw error;
      console.error("Не удалось разобрать требования. Попробуйте описать цель и допустимость задержки после простоя.");
    }
  }
}
