import { randomBytes } from "node:crypto";
import { isCancel, password, select, text } from "@clack/prompts";
import type { DeploymentSettings } from "../deploy/settings.js";
import { DeploymentCancelledError } from "../domain/errors.js";
import { TelegramBot } from "../cloudru/telegram.js";

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DeploymentCancelledError("Настройка Telegram-бота отменена.");
  return value as Exclude<T, symbol>;
}

export async function configureBot(settings: DeploymentSettings, signal: AbortSignal): Promise<void> {
  if (!settings.bot) return;
  const common = { output: process.stderr, signal };
  const bot = settings.bot;
  bot.mode = answer(await select({ ...common, message: "Как бот получает сообщения?", initialValue: bot.mode,
    options: [{ value: "webhook", label: "Webhook — Telegram обращается к приложению по HTTPS" },
      { value: "polling", label: "Long polling — постоянно работающий процесс" }] }));
  bot.tokenVariable = answer(await text({ ...common, message: "Имя переменной токена в вашем проекте", defaultValue: bot.tokenVariable,
    validate: value => /^[A-Z][A-Z0-9_]{0,63}$/.test(value ?? "") ? undefined : "Например BOT_TOKEN или TELEGRAM_BOT_TOKEN." }));
  if (!settings.env[bot.tokenVariable]) settings.env[bot.tokenVariable] = answer(await password({ ...common,
    message: "Токен Telegram-бота от BotFather (скрыто)", validate: value => /^\d{5,20}:[a-zA-Z0-9_-]{20,100}$/.test(value ?? "") ? undefined : "Введите токен от BotFather." }));
  const identity = await new TelegramBot(settings.env[bot.tokenVariable]!).identity(signal);
  console.error(`Найден бот @${identity.username}`);
  if (bot.mode === "webhook") {
    bot.webhookPath = answer(await text({ ...common, message: "Путь обработчика webhook в вашем приложении", defaultValue: bot.webhookPath,
      validate: value => /^\/[a-zA-Z0-9/_-]+$/.test(value ?? "") ? undefined : "Например /telegram/webhook." }));
    bot.secretVariable = answer(await text({ ...common, message: "Переменная для проверки X-Telegram-Bot-Api-Secret-Token", defaultValue: bot.secretVariable,
      validate: value => /^[A-Z][A-Z0-9_]{0,63}$/.test(value ?? "") ? undefined : "Укажите имя runtime-переменной." }));
    settings.env[bot.secretVariable] ??= randomBytes(32).toString("hex");
    console.error("Приложение должно проверять секретный заголовок Telegram по указанной переменной.");
  }
  settings.keepWarm = true;
}
