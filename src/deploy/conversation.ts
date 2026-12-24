import { z } from "zod";
import { assertSafeModelOutput, hasUnsafeControls } from "../security/boundaries.js";

export const NumberAnswerSchema = z.strictObject({
  value: z.number().int().min(0).max(1_000_000).nullable(),
  explanation: z.string().min(1).max(350),
  clarification: z.string().min(1).max(250).nullable(),
});
export const BudgetAnswerSchema = z.strictObject({
  amountRub: z.number().int().min(1).max(1_000_000).nullable(),
  period: z.strictObject({ unit: z.enum(["hour", "day", "week", "month"]), count: z.number().int().min(1).max(8784) }).nullable(),
  explanation: z.string().min(1).max(500), clarification: z.string().min(1).max(300).nullable(),
});
export const PreferencesAnswerSchema = z.strictObject({
  purpose: z.enum(["test", "production"]).nullable(),
  keepWarm: z.boolean().nullable(),
  expectedRps: z.number().int().min(0).max(1_000_000).nullable(),
  explanation: z.string().min(1).max(500),
  clarification: z.string().min(1).max(250).nullable(),
});

export function conversationAnswer(value: string, maximum = 1000): string {
  const text = z.string().trim().min(1).max(maximum).parse(value);
  if (/scsm:\/\//i.test(text)) throw new Error("Ссылку Secret Management задайте отдельно при настройке переменных запуска.");
  if (hasUnsafeControls(text)) throw new Error("Введите ответ обычным текстом.");
  if (/\b(?:[a-z0-9]+[_-])*(?:password|secret|token|credentials?|private[_-]?key|access[_-]?key|api[_-]?key)["']?\s*[:=]|[a-z][a-z0-9+.-]*:\/\/[^\s/]+:[^\s/]+@|\b\d{5,15}:[A-Za-z0-9_-]{25,}|-----BEGIN[^\r\n]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9_.=-]{8,}/i.test(text))
    throw new Error("Секрет передаётся отдельно через скрытое поле переменных приложения. Опишите здесь только требования к запуску.");
  assertSafeModelOutput(text);
  return text;
}
